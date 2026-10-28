// Tool-calling loopback for the Dayflow receiving-context case. Same pattern as helpers/w2-questions-transport.ts
// (the shared ScriptedSessionTransport registers the provider and profile and owns cleanup; this instance replaces
// only its private request handler), but it also records the FULL text of the provider input that continues a
// tool call, because the Dayflow provider-admission guard may project that history instead of replaying the raw
// tool message. No model call: every reply is scripted here.
import { chmod, mkdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, type ObservedApi } from '../feature-test';
import { ScriptedSessionTransport } from './session-transport-provider';

/**
 * The one Dayflow journal every journal-binding spec in a qualification fixture must share. Product contract
 * (DayflowIntegrationService.assertSelectionMayBeApplied, unit test "rejects a journal switch after an owned record
 * exists"): once the fixture's ledger holds any card, a forgotten one included (it stays as a tombstone), binding a
 * journal with another path, dev:inode or column set is refused with SOURCE_CHANGED ("The selected Dayflow source
 * changed."). So a spec must never bind a journal of its own. Each spec adds and removes only its own nonce cards;
 * AUTOINCREMENT keeps a removed card's id, which is a tombstoned source id, from being handed to a later card.
 */
export async function fixtureDayflowJournal(fixtureRoot: string): Promise<string> {
  const directory = path.join(fixtureRoot, 'dayflow-shared-journal');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const journal = path.join(directory, 'chunks.sqlite');
  const db = new DatabaseSync(journal);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS timeline_cards (id INTEGER PRIMARY KEY AUTOINCREMENT, start_ts INTEGER, end_ts INTEGER,
      title TEXT, summary TEXT, detailed_summary TEXT, category TEXT, subcategory TEXT, metadata TEXT, is_deleted INTEGER DEFAULT 0)`);
  } finally { db.close(); }
  await chmod(journal, 0o600);
  return journal;
}

export type DayflowCard = { start: number; title: string; summary: string; deleted?: boolean };

/** Adds 30-minute Work cards and returns their ids, in order. */
export function addDayflowCards(journal: string, cards: DayflowCard[]): number[] {
  const db = new DatabaseSync(journal);
  try {
    const insert = db.prepare('INSERT INTO timeline_cards (start_ts, end_ts, title, summary, category, is_deleted) VALUES (?, ?, ?, ?, ?, ?)');
    return cards.map(card => Number(insert.run(card.start, card.start + 1_800, card.title, card.summary, 'Work', card.deleted ? 1 : 0).lastInsertRowid));
  } finally { db.close(); }
}

/** Removes exactly the given card ids (a spec's own), leaving the journal's identity bound for the next spec. */
export function removeDayflowCards(journal: string, ids: number[]) {
  if (!ids.length) return;
  const db = new DatabaseSync(journal);
  try {
    const remove = db.prepare('DELETE FROM timeline_cards WHERE id = ?');
    for (const id of ids) remove.run(id);
  } finally { db.close(); }
}

type ChatMessage = { role?: unknown; content?: unknown; tool_call_id?: unknown; tool_calls?: unknown };

/** The engine composes MCP keys as <server>_<tool>; the profile policy uses the uncomposed tool name. The model reaches
 * the composed key only through mcp_dispatch (MCP definitions are lazy by default). */
export const DAYFLOW_SEARCH_TOOL = 'rhythm_search_dayflow_activity';
export const DAYFLOW_SEARCH_ENGINE_TOOL = `rhythm_${DAYFLOW_SEARCH_TOOL}`;

export type DayflowToolStep = {
  readonly prompt: string;
  readonly callId: string;
  /** Resolves with the full text (every message, tool results included) of the provider input after the call. */
  readonly continued: Promise<string>;
  /** Tool names the engine offered on the request that claimed this step. */
  readonly offeredTools: readonly string[];
  /** The mcp_dispatch description (its deferred MCP catalog) offered on that request; '' when not offered. */
  readonly dispatcherCatalog: string;
};

type StepState = { prompt: string; callId: string; args: Record<string, unknown>; reply: string; called: boolean; done: boolean;
  offeredTools: string[]; dispatcherCatalog: string; continued: Promise<string>; markContinued(text: string): void };

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part
    : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '').join('');
}

export class DayflowToolTransport extends ScriptedSessionTransport {
  private readonly steps: StepState[] = [];
  private counter = 0;

  constructor(private readonly observed: ObservedApi) {
    super(observed);
    Object.defineProperty(this, 'handle', { value: (request: IncomingMessage, response: ServerResponse) => this.respond(request, response) });
  }

  /** The matching prompt is answered by one Dayflow search call; the engine's continuation by `reply`. */
  searchStep(prompt: string, q: string, reply: string): DayflowToolStep {
    let markContinued!: (text: string) => void;
    const continued = new Promise<string>(resolve => { markContinued = resolve; });
    const state: StepState = { prompt, callId: `call_${this.nonce}_${++this.counter}`, args: { q, limit: 5 }, reply,
      called: false, done: false, offeredTools: [], dispatcherCatalog: '', continued, markContinued };
    this.steps.push(state);
    return state;
  }

  /**
   * Allow exactly the Dayflow search tool (profile MCP policy and engine permission), everything else denied.
   * The engine defers every MCP tool behind its one eager control tool, mcp_dispatch (fork session/prompt.ts,
   * lazy_loading_default.test.ts), and a bare `*: deny` profile also denies the dispatcher, leaving only `task`
   * (product contract: opencode_agent_writer_projection.test.ts never adds mcp_dispatch to a profile). The dispatched
   * call is still asked under its own key, so the per-key allow below remains the real grant.
   */
  async allowDayflowSearch() {
    const permissions = { '*': 'deny', mcp_dispatch: 'allow', [DAYFLOW_SEARCH_TOOL]: 'allow', [DAYFLOW_SEARCH_ENGINE_TOOL]: 'allow' };
    const patched = await this.observed.fetch(`/agent-configs/${encodeURIComponent(this.profileId)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ corePermissionsJson: JSON.stringify(permissions), allowedMcpsJson: JSON.stringify({ rhythm: [DAYFLOW_SEARCH_TOOL] }) }),
    });
    expect(patched.status, 'the scripted profile tool policy must be saved').toBe(200);
    const saved = await patched.json() as { id: string; corePermissionsJson: string; allowedMcpsJson: string };
    expect(saved.id).toBe(this.profileId);
    expect(JSON.parse(saved.corePermissionsJson)).toEqual(permissions);
    expect(JSON.parse(saved.allowedMcpsJson)).toEqual({ rhythm: [DAYFLOW_SEARCH_TOOL] });
    expect((await this.observed.fetch('/system/refresh', { method: 'POST' })).status, 'the engine must reload the profile').toBe(200);
  }

  private async respond(request: IncomingMessage, response: ServerResponse) {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') { response.writeHead(403).end(); return; }
    if (request.headers.authorization !== `Bearer ${(this as unknown as { apiKey: string }).apiKey}`) {
      this.unauthorized += 1; response.writeHead(401).end(); return;
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: this.modelId, object: 'model', owned_by: 'smoke' }] }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
    let body: { messages?: ChatMessage[]; tools?: Array<{ function?: { name?: unknown; description?: unknown } }> };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { response.writeHead(400).end(); return; }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const send = (delta: Record<string, unknown>, finish: string | null = null) => {
      if (!response.destroyed) response.write(`data: ${JSON.stringify({ id: `chatcmpl-${this.nonce}`, object: 'chat.completion.chunk', created: 1, model: this.modelId, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    };
    const finish = (reason = 'stop') => { send({}, reason); if (!response.destroyed) response.end('data: [DONE]\n\n'); };
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    send({ role: 'assistant' });

    const marked = messages.some(message => (message.role === 'system' || message.role === 'developer') && textContent(message.content).includes(this.marker));
    const auxiliary = !marked || messages.some(message => message.role === 'user' && textContent(message.content).startsWith('Generate a title for this conversation'));
    if (auxiliary) { this.auxiliaryRequests += 1; send({ content: 'Scripted transport' }); finish(); return; }
    const full = messages.map(message => `${String(message.role)}: ${textContent(message.content)}`).join('\n');
    // The continuation of a call: the step already emitted its call and this input carries its id
    // (raw tool result) or, if the guard projected history, is the next request naming the step's prompt.
    const pending = this.steps.find(step => step.called && !step.done && (full.includes(step.prompt) || JSON.stringify(messages).includes(step.callId)));
    if (pending) {
      pending.done = true;
      this.turnLog.push(`continuation ${pending.callId}`);
      pending.markContinued(full);
      send({ content: pending.reply });
      finish();
      return;
    }
    const lastUser = textContent([...messages].reverse().find(message => message.role === 'user')?.content);
    const step = this.steps.find(candidate => !candidate.called && lastUser.includes(candidate.prompt));
    if (!step) { this.unexpected.push(lastUser.slice(0, 240)); send({ content: 'UNEXPECTED_SCENARIO' }); finish(); return; }
    step.called = true;
    step.offeredTools = (body.tools ?? []).map(tool => String(tool?.function?.name ?? ''));
    step.dispatcherCatalog = String((body.tools ?? []).find(tool => tool?.function?.name === 'mcp_dispatch')?.function?.description ?? '');
    this.turnLog.push(lastUser);
    const dispatch = { action: 'execute', family: 'mcp', name: DAYFLOW_SEARCH_ENGINE_TOOL, arguments: step.args };
    send({ tool_calls: [{ index: 0, id: step.callId, type: 'function', function: { name: 'mcp_dispatch', arguments: JSON.stringify(dispatch) } }] });
    finish('tool_calls');
  }
}
