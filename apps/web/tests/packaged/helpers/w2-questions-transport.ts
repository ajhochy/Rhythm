// Tool-calling variant of the shared loopback ScriptedSessionTransport, for packaged no-model
// cases that need a REAL engine `question.asked` / `permission.asked`. Only the model wire is
// scripted: a step answers a nonce prompt with one OpenAI-compatible tool call, and the engine
// itself runs the tool (question → Question service, read → permission ask), emits the event,
// blocks, and sends the tool result back here as a continuation request.
// ponytail: the shared helper's request handler is private and text-only, so this subclass
// replaces it on the instance (createServer calls `this.handle` at request time) and reuses
// its registration and ownership-checked cleanup unchanged. The orchestrator diff in the run
// report turns this into a supported hook; until then the override is the only coupling.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ENGINE, expect, type ObservedApi } from '../feature-test';
import { ScriptedSessionTransport } from './session-transport-provider';

type ChatMessage = { role?: unknown; content?: unknown; tool_call_id?: unknown };

export type ScriptStep = {
  readonly prompt: string;
  /** The tool call id the engine echoes back as callID / tool_call_id; null for a text step. */
  readonly callId: string | null;
  /** Resolves when the first matching request arrives (before anything is streamed for a held tool step). */
  readonly started: Promise<void>;
  /** Resolves with the first tool-result text the engine sent back for callId. */
  readonly answered: Promise<string>;
  /** Every request whose newest user text carried this prompt (a re-dispatch makes it > 1). */
  readonly requests: number;
  /** Every tool-result continuation for callId (a duplicate reply makes it > 1). */
  readonly results: readonly string[];
  release(): void;
};

type StepState = {
  prompt: string; callId: string | null; tool?: { name: string; args: Record<string, unknown> };
  text: string; reply: string; hold: boolean; requests: number; results: string[];
  started: Promise<void>; markStarted(): void; released: Promise<void>; release(): void;
  answered: Promise<string>; markAnswered(text: string): void;
};

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part
    : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '').join('');
}

export class ToolScriptedTransport extends ScriptedSessionTransport {
  private readonly steps: StepState[] = [];
  private counter = 0;

  constructor(private readonly observed: ObservedApi) {
    super(observed);
    Object.defineProperty(this, 'handle', { value: (request: IncomingMessage, response: ServerResponse) => this.respond(request, response) });
  }

  /**
   * Script one turn. With `tool`, the matching request is answered by one call of that tool and the
   * engine's tool-result continuation by `reply`. Without it, `text` streams and the turn stays open
   * until release(). `hold` on a tool step delays the tool call itself until release().
   */
  script(prompt: string, options: { tool?: { name: string; args: Record<string, unknown> }; text?: string; reply?: string; hold?: boolean }): ScriptStep {
    let markStarted!: () => void; let release!: () => void; let markAnswered!: (text: string) => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const answered = new Promise<string>(resolve => { markAnswered = resolve; });
    const state: StepState = {
      prompt, callId: options.tool ? `call_${this.nonce}_${++this.counter}` : null, tool: options.tool,
      text: options.text ?? '', reply: options.reply ?? '', hold: options.hold ?? !options.tool,
      requests: 0, results: [], started, markStarted, released, release, answered, markAnswered,
    };
    if (!state.hold) release();
    this.steps.push(state);
    return state;
  }

  /** Replace the scripted profile's engine permissions (the shared helper creates it with `*: deny`). */
  async permit(permissions: Record<string, string>) {
    const patched = await this.observed.fetch(`/agent-configs/${encodeURIComponent(this.profileId)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ corePermissionsJson: JSON.stringify(permissions) }),
    });
    expect(patched.status, 'the scripted profile permissions must be saved').toBe(200);
    const saved = await patched.json() as { id: string; corePermissionsJson: string };
    expect(saved.id).toBe(this.profileId);
    expect(JSON.parse(saved.corePermissionsJson)).toEqual(permissions);
    expect((await this.observed.fetch('/system/refresh', { method: 'POST' })).status, 'the engine must reload the profile').toBe(200);
  }

  private async respond(request: IncomingMessage, response: ServerResponse) {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') { response.writeHead(403).end(); return; }
    // The base keeps its synthetic key private; read it rather than weaken the bearer check.
    if (request.headers.authorization !== `Bearer ${(this as unknown as { apiKey: string }).apiKey}`) {
      this.unauthorized += 1; response.writeHead(401).end(); return;
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: this.modelId, object: 'model', owned_by: 'smoke' }] }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
    let body: { messages?: ChatMessage[]; tools?: unknown };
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

    // Real turns carry this profile's marker or an agent tool list; engine title/summary calls carry neither
    // (a title call may reuse the marked system text, so it is also excluded by its own user text).
    const marked = messages.some(message => (message.role === 'system' || message.role === 'developer') && textContent(message.content).includes(this.marker));
    const auxiliary = messages.some(message => message.role === 'user' && textContent(message.content).startsWith('Generate a title for this conversation'))
      || !(marked || (Array.isArray(body.tools) && body.tools.length > 0));
    const lastAssistant = messages.map(message => message.role).lastIndexOf('assistant');
    const tail = messages.slice(lastAssistant + 1);
    // A continuation carries the engine's tool result for one of our calls after the last assistant turn.
    const result = auxiliary ? undefined : tail.find(message => message.role === 'tool' && this.steps.some(step => step.callId === message.tool_call_id));
    if (result) {
      const step = this.steps.find(candidate => candidate.callId === result.tool_call_id)!;
      const text = textContent(result.content);
      step.results.push(text);
      step.markAnswered(text);
      send({ content: step.reply });
      finish();
      return;
    }
    const user = textContent([...tail].reverse().find(message => message.role === 'user')?.content);
    const matching = auxiliary ? [] : this.steps.filter(candidate => user.includes(candidate.prompt));
    for (const candidate of matching) candidate.requests += 1;
    const step = matching.find(candidate => candidate.requests === 1);
    if (!step) {
      // Titles, summaries and any re-dispatch of an already claimed prompt never claim a scripted reply.
      this.auxiliaryRequests += 1;
      if (matching.length) this.unexpected.push(user.slice(0, 240));
      send({ content: 'Scripted transport' });
      finish();
      return;
    }
    this.turnLog.push(user);
    this.activeTurns += 1;
    this.maxActiveTurns = Math.max(this.maxActiveTurns, this.activeTurns);
    try {
      if (step.tool) {
        step.markStarted();
        await step.released;
        send({ tool_calls: [{ index: 0, id: step.callId, type: 'function', function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } }] });
        finish('tool_calls');
      } else {
        send({ content: step.text });
        step.markStarted();
        await step.released;
        finish();
      }
    } finally {
      this.activeTurns -= 1;
    }
  }

  override async cleanup() {
    for (const step of this.steps) step.release();
    await super.cleanup();
  }
}

/** Bound a scripted wait with the receiver's state in the failure message. */
export function within<T>(promise: Promise<T>, transport: ScriptedSessionTransport, label: string, ms = 45_000): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(
    `${label} did not happen within ${ms}ms (${transport.diagnostics()})`)), ms))]);
}

export type EnginePendingRequest = { id: string; sessionID: string; tool?: { callID?: string }; permission?: string; patterns?: string[] };

/** The engine's own directory-scoped pending list: the ground truth that a tool is still blocked. */
export async function enginePending(kind: 'question' | 'permission', directory: string): Promise<EnginePendingRequest[]> {
  const response = await fetch(`${ENGINE}/${kind}?directory=${encodeURIComponent(directory)}`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, `engine GET /${kind}`).toBe(200);
  return await response.json() as EnginePendingRequest[];
}

export async function engineBusy(sdkSessionId: string, directory: string): Promise<boolean> {
  const response = await fetch(`${ENGINE}/session/status?directory=${encodeURIComponent(directory)}`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, 'engine GET /session/status').toBe(200);
  const status = await response.json() as Record<string, { type?: string } | undefined>;
  return status[sdkSessionId]?.type === 'busy';
}

/** A question tool call the engine validates against its own Question.Prompt schema. */
export function questionArgs(question: string, labels: [string, string]) {
  return { questions: [{ header: 'Pick one', question, options: labels.map(label => ({ label, description: `${label} option` })) }] };
}
