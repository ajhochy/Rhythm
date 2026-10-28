// The Rhythm primary (canonical Coordinator journal) driven through its real composer, with the root pinned to the
// in-worker loopback transport: no model call. Covers the two primary-journal clauses no other spec reaches:
// a retryable provider failure on the main chat, and a full app restart with a populated journal.
import type { Page, Request } from '@playwright/test';
import { API, ENGINE, assertResponse, expect, localRows, responseFor, test, waitForApiEngineReadiness,
  type ObservedApi, type OwnedRecords } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { ensurePrimaryForPrivateActor, openExistingPrimary } from './primary-read';
import { providerState } from './helpers/session-transport-provider';
import { requireDisposableFixture, type EngineMessage } from './helpers/w2-sessions-fixture';
import { W3ScriptedTransport, type W3Step } from './helpers/w3-sessions-transport';

type Root = { id: string; project_id?: unknown };
type History = { kind: string; messages: Array<{ role: string; rawText: string }> };

const textOf = (message: EngineMessage) => message.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('').trim();

/** Owned primary harness: pinned root, scripted transport, renderer command capture, exact restore. */
class Primary {
  root!: Root;
  api!: ObservedApi;
  transport!: W3ScriptedTransport;
  cwd = '';
  readonly commands: string[] = [];
  readonly turns: Array<[string, string]> = [];
  private rootModel?: Record<string, unknown>;
  private readonly onRequest = (request: Request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/coordinator-conversations/message')
      this.commands.push(String((request.postDataJSON() as { commandKey?: unknown }).commandKey));
  };

  constructor(public page: Page, readonly sessions: OwnedRecords) {}

  async open() {
    requireDisposableFixture();
    await this.sessions.open();
    await ensurePrimaryForPrivateActor(this.page, this.sessions.api!);
    this.transport = new W3ScriptedTransport(this.sessions.api!);
    await this.transport.start('[smoke] w3-sessions primary');
    await this.reopen();
    this.cwd = String(localRows('SELECT cwd FROM agent_sessions WHERE id=?', this.root.id)[0].cwd);
    // Pin the root to the scripted model so no foreground turn can reach a real model.
    this.rootModel = localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id)[0];
    // An earlier spec that restored the root to an empty model leaves it to GET /agent-sessions/:id's model backfill,
    // which re-stamps the root with that spec's last served (now deregistered) smoke-transport-* provider. PATCH
    // refuses an unauthenticated provider, so the restorable baseline is the empty model the backfill filled.
    if (/^smoke-transport-/.test(String(this.rootModel.provider_id ?? '')))
      this.rootModel = { ...this.rootModel, provider_id: null, model_id: null };
    const pinned = await this.api.fetch(`/agent-sessions/${encodeURIComponent(this.root.id)}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: this.transport.providerId, modelId: this.transport.modelId }) });
    expect(pinned.status, 'the primary root must pin the scripted model').toBe(200);
    expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id))
      .toEqual([{ model_mode: 'fixed', provider_id: this.transport.providerId, model_id: this.transport.modelId }]);
  }

  /** Open the existing primary on the live page (and capture its composer commands). */
  async reopen() {
    const opened = await openExistingPrimary(this.page);
    if (this.root) expect(opened.root.id, 'the same durable primary root must reopen').toBe(this.root.id);
    this.root = opened.root as Root;
    this.api = opened.api;
    this.page.off('request', this.onRequest);
    this.page.on('request', this.onRequest);
  }

  /** This test's nonce rows of the canonical history, as [role, text]. */
  async history(): Promise<Array<[string, string]>> {
    const response = await this.api.fetch('/coordinator-conversations/history', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: this.root.id, projectId: this.root.project_id, limit: 50 }) });
    expect(response.status).toBe(200);
    const body = await response.json() as History;
    expect(body.kind).toBe('history');
    return body.messages.map(message => [message.role, message.rawText.trim()] as [string, string])
      .filter(([, text]) => text.includes(this.transport.nonce));
  }

  /** The root's full engine transcript (no limit: every message, full fidelity). */
  async engine(): Promise<EngineMessage[]> {
    const sdk = localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', this.root.id)[0]?.s;
    expect(sdk, 'the primary root must be bound to a real engine session').toEqual(expect.stringMatching(/^ses_/));
    const response = await fetch(`${ENGINE}/session/${encodeURIComponent(String(sdk))}/message?directory=${encodeURIComponent(this.cwd)}`,
      { signal: AbortSignal.timeout(20_000) });
    expect(response.status, 'engine transcript readback').toBe(200);
    return await response.json() as EngineMessage[];
  }

  /** One real composer send; waits until the canonical history holds its exact reply. */
  async send(step: W3Step) {
    const accepted = responseFor(this.page, 'POST', '/coordinator-conversations/message');
    await expect(this.page.getByTestId('composer-input')).toBeEnabled();
    await this.page.getByTestId('composer-input').fill(step.prompt);
    await this.page.getByTestId('composer-send').click();
    const response = await accepted;
    await assertResponse(response, 'POST', '/coordinator-conversations/message', 200);
    expect(await response.json()).toMatchObject({ kind: 'foreground_accepted' });
    this.turns.push(['input', step.prompt], ['output', step.text]);
    await expect.poll(() => this.history(), { timeout: 60_000,
      message: `the primary must answer ${step.prompt} (${this.transport.diagnostics()})` }).toEqual(this.turns);
  }

  async expectTranscript() {
    const transcript = this.page.getByTestId('transcript');
    const texts = this.turns.map(([, text]) => text);
    for (const text of texts) await expect(transcript.getByText(text, { exact: true })).toHaveCount(1, { timeout: 20_000 });
    const rendered = await transcript.innerText();
    const positions = texts.map(text => rendered.indexOf(text));
    expect(positions, 'primary transcript order').toEqual([...positions].sort((left, right) => left - right));
  }

  journal() {
    return localRows(`SELECT command_key,kind,json_extract(replay_json,'$.state') AS state,journal_ordinal FROM coordinator_conversation_commands
      WHERE root_session_id=? ORDER BY journal_ordinal`, this.root.id);
  }

  async cleanup() {
    const errors: unknown[] = [];
    const attempt = async (work: () => unknown) => { try { await work(); } catch (error) { errors.push(error); } };
    this.page.off('request', this.onRequest);
    await attempt(() => this.page.goto('rhythm://app/index.html#/tasks'));
    if (this.rootModel) await attempt(async () => {
      const restored = await this.api.fetch(`/agent-sessions/${encodeURIComponent(this.root.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMode: this.rootModel!.model_mode, providerId: this.rootModel!.provider_id, modelId: this.rootModel!.model_id }) });
      expect(restored.status, 'the primary root model must be restored').toBe(200);
      expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id)).toEqual([this.rootModel]);
    });
    if (this.transport) await attempt(() => this.transport.cleanup());
    if (errors.length) throw new AggregateError(errors, 'owned primary journal qualification cleanup failed');
  }
}

test('[AI GAP:rhythm-primary-entry-and-journal] a retryable provider failure on the main chat is retried by the engine and serves exactly one reply for one journal command @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: a transient upstream 503/429 on the primary turn surfacing as a failed or empty turn; the
  // bridge settling the foreground command on the engine's interim `retry` status (it maps to idle); the API or
  // renderer re-sending the command (a second user message, journal row or provider request); or the reply being
  // lost or duplicated in the engine, the Rhythm store, the canonical history or the transcript after reload.
  test.setTimeout(300_000);
  const primary = new Primary(page, sessions);
  try {
    await primary.open();
    const nonce = primary.transport.nonce;
    const step = primary.transport.script(`[smoke] w3 primary retry ${nonce}`, `retry reply ${nonce}`, { failures: [503, 429], retryAfterMs: 400 });
    const journalBefore = primary.journal();
    await primary.send(step);

    // Exactly the scripted attempts: two refused by the provider, the third served, none afterwards.
    await page.waitForTimeout(3_000);
    expect(step.failedWith, `the engine must retry both transient failures (${primary.transport.diagnostics()})`).toEqual([503, 429]);
    expect(step.served).toBe(1);
    expect(step.requests, 'two refused attempts and one served attempt, never a re-dispatch').toBe(3);
    expect(primary.transport.unexpected).toEqual([]);

    // One durable foreground command for one send.
    expect(primary.commands).toHaveLength(1);
    const journal = primary.journal();
    expect(journal.slice(0, journalBefore.length), 'earlier journal rows are untouched').toEqual(journalBefore);
    expect(journal.slice(journalBefore.length).map(row => [row.command_key, row.kind, row.state]))
      .toEqual([[primary.commands[0], 'foreground', 'accepted']]);

    // The engine holds one user message and one completed, error-free assistant answer for it.
    const engine = await primary.engine();
    const users = engine.filter(message => message.info.role === 'user' && textOf(message).includes(step.prompt));
    expect(users, 'one SDK user message').toHaveLength(1);
    const answers = engine.filter(message => message.info.role === 'assistant' && textOf(message) === step.text);
    expect(answers, 'one SDK assistant answer').toHaveLength(1);
    expect(answers[0].info).toMatchObject({ providerID: primary.transport.providerId, modelID: primary.transport.modelId });
    expect(answers[0].info.time?.completed, 'the retried answer completes').toBeTruthy();
    expect(answers[0].info.error, 'a retried answer carries no error').toBeUndefined();
    const after = engine.slice(engine.findIndex(message => message === users[0]) + 1);
    expect(after.map(message => [message.info.role, Boolean(message.info.error)]), 'no failed assistant turn is left beside the answer')
      .toEqual([['assistant', false]]);

    // The Rhythm store and the UI agree, before and after reload.
    expect(localRows(`SELECT role FROM agent_session_messages WHERE session_id=? AND (raw_text LIKE ? OR raw_text LIKE ?) ORDER BY id`,
      primary.root.id, `%${step.prompt}%`, `%${step.text}%`)).toEqual([{ role: 'input' }, { role: 'output' }]);
    await primary.expectTranscript();
    await page.reload();
    await primary.reopen();
    await primary.expectTranscript();
    expect(await primary.history(), 'reload keeps the retried turn exact').toEqual(primary.turns);
    expect(step.requests, 'reload never re-dispatches').toBe(3);
  } finally {
    await primary.cleanup();
  }
});

test('[AI GAP:rhythm-primary-entry-and-journal] a full app restart keeps a populated primary journal exact and replays nothing, and the next message appends once @tier:no-model', async ({ page, sessions, packaged }) => {
  // Regression caught: restart recovery re-dispatching an accepted foreground command (a new SDK user message or a
  // provider request for an old prompt), losing, reordering or duplicating the canonical history, rewriting the
  // command journal, or leaving the reopened primary unable to accept and answer the next message.
  test.setTimeout(480_000);
  const primary = new Primary(page, sessions);
  try {
    await primary.open();
    const nonce = primary.transport.nonce;
    const early = [primary.transport.script(`[smoke] w3 journal first ${nonce}`, `first reply ${nonce}`),
      primary.transport.script(`[smoke] w3 journal second ${nonce}`, `second reply ${nonce}`)];
    for (const step of early) await primary.send(step);
    await primary.expectTranscript();

    const before = { history: await primary.history(), journal: primary.journal(),
      engine: (await primary.engine()).map(message => [message.info.id, message.info.role]),
      local: localRows('SELECT id,role,raw_text FROM agent_session_messages WHERE session_id=? ORDER BY id', primary.root.id),
      provider: primary.transport.turnLog.length };
    expect(before.history).toEqual(primary.turns);

    const live = await packaged.restart();
    primary.page = live;
    await waitForSignedIn(live);
    // The API's post-ready recovery (bridge reattach, command/wake replay) has run once the bridge is live.
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await live.goto('rhythm://app/index.html#/agents');
    await live.reload();
    await waitForSignedIn(live);
    await primary.reopen();
    // A negative check: give any restart replay time to reach the engine or the provider.
    await live.waitForTimeout(5_000);
    expect(await primary.history(), 'restart keeps the canonical history exact').toEqual(before.history);
    expect(primary.journal(), 'restart never rewrites or extends the command journal').toEqual(before.journal);
    expect((await primary.engine()).map(message => [message.info.id, message.info.role]), 'restart adds no SDK message').toEqual(before.engine);
    expect(localRows('SELECT id,role,raw_text FROM agent_session_messages WHERE session_id=? ORDER BY id', primary.root.id),
      'restart adds or rewrites no Rhythm message').toEqual(before.local);
    expect(primary.transport.turnLog.length, `restart sends no provider request (${primary.transport.diagnostics()})`).toBe(before.provider);
    for (const step of early) expect(step.requests, `${step.prompt} dispatched once`).toBe(1);
    await primary.expectTranscript();

    // The reopened primary still accepts and answers; the next message appends exactly once.
    await expect.poll(() => providerState(primary.transport.providerId, primary.transport.modelId),
      { timeout: 150_000, intervals: [500, 1_000], message: 'the restarted engine must load the scripted provider' }).toBe(true);
    const next = primary.transport.script(`[smoke] w3 journal after restart ${nonce}`, `after restart reply ${nonce}`);
    await primary.send(next);
    await primary.expectTranscript();
    expect(primary.commands, 'one command per send across the restart').toHaveLength(3);
    expect(new Set(primary.commands).size).toBe(3);
    const journal = primary.journal();
    expect(journal.slice(0, before.journal.length)).toEqual(before.journal);
    expect(journal.slice(before.journal.length).map(row => [row.command_key, row.kind, row.state]))
      .toEqual([[primary.commands[2], 'foreground', 'accepted']]);
    for (const step of [...early, next]) expect(step.requests, `${step.prompt} dispatched once`).toBe(1);
    expect(primary.transport.unexpected).toEqual([]);
  } finally {
    await primary.cleanup();
  }
});
