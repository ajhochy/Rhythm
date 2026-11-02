import { ENGINE_PORT } from '../packaged-app';
// Deterministic loopback OpenAI-compatible LLM wire for packaged no-model session tests.
// Only the model transport is scripted; the API, engine, WebSocket gateway and renderer are
// the real packaged ones. It is registered through the real Settings custom-provider route.
// ponytail: an in-worker http server, no fixture process; the provider entry cannot be deleted
// through the engine's deep-merge config PATCH, so cleanup disables it and removes its key.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { API, ENGINE, expect, expectOwnedEngineRestart, waitForApiEngineReadiness, type ObservedApi } from '../feature-test';
import { listeningPid } from '../packaged-app';
import { appLogSince } from './w4-companions-colony-state';

type ChatMessage = { role?: unknown; content?: unknown };
type EngineProviders = { providers?: Array<{ id: string; models?: Record<string, unknown> }> };

export type ScriptedTurn = {
  readonly prompt: string;
  readonly reply: string;
  /** Resolves once the first chunk has been written and the turn is held open. */
  readonly started: Promise<void>;
  release(): void;
};

type TurnState = ScriptedTurn & { first: string; rest: string; released: Promise<void>; claimed: boolean; markStarted(): void };

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part
    : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '').join('');
}

async function engineProviders(): Promise<NonNullable<EngineProviders['providers']>> {
  const response = await fetch(`${ENGINE}/config/providers`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, 'engine provider catalog readback').toBe(200);
  return (await response.json() as EngineProviders).providers ?? [];
}

/** Provider presence, or 'restarting' while the engine is down: a bounce must not end the poll early. */
export async function providerState(id: string, model?: string): Promise<boolean | 'restarting'> {
  try {
    return (await engineProviders()).some(provider => provider.id === id && (model === undefined || model in (provider.models ?? {})));
  } catch { return 'restarting'; }
}

/**
 * The API arms its auth.json watcher (#856) only at the END of its post-ready boot pass, after engine readiness. A
 * provider key saved before then (the scripted transport's registration, in the first test of a freshly relaunched
 * app) becomes the watcher's baseline, so the auth bounce the transport waits for never comes. The app log is
 * truncated at each launch, so the line is this launch's.
 */
export async function credentialWatcherArmed() {
  await expect.poll(() => {
    const log = appLogSince(0);
    return log.includes('auth credential watcher failed to start') ? 'failed' : log.includes('[server] auth credential watcher started (#856)');
  }, { timeout: 120_000, intervals: [250, 500, 1_000], message: 'the API must arm its auth.json watcher before a provider key is written' }).toBe(true);
}

// Writing or removing a provider key changes auth.json; the API's AuthCredentialWatcher then bounces the
// engine process ("auth.json changed — bouncing engine to reload credentials"). Packaged engine
// restarts took 16-58s+, so wait for the new process and its bridge before any further engine call.
export async function waitForAuthBounce(previousPid: string, step: string) {
  await expect.poll(() => { const pid = listeningPid(ENGINE_PORT); return pid !== '' && pid !== previousPid; },
    { timeout: 120_000, intervals: [250, 500, 1_000], message: `${step}: the auth-watcher engine bounce must finish` }).toBe(true);
  await waitForApiEngineReadiness(API, { timeoutMs: 120_000, requireBridge: true });
  // A key write can restart the engine twice (direct reload, then the credential watcher). Return only once the
  // process has held past the bridge's 10s health poll, so a late second bounce never lands in the next test.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const pid = listeningPid(ENGINE_PORT);
    await new Promise(resolve => setTimeout(resolve, 15_000));
    if (pid !== '' && listeningPid(ENGINE_PORT) === pid) return;
    await waitForApiEngineReadiness(API, { timeoutMs: 120_000, requireBridge: true });
  }
  throw new Error(`${step}: the packaged engine kept restarting after the auth-watcher bounce`);
}

export class ScriptedSessionTransport {
  readonly nonce = randomUUID().slice(0, 8);
  readonly providerId = `smoke-transport-${this.nonce}`;
  readonly modelId = 'session-transport-scripted';
  /** Present only in the scripted profile's system prompt: separates real turns from title/summary calls. */
  readonly marker = `SMOKE-SESSION-TRANSPORT-${this.nonce}`;
  readonly profileId = `smoke-transport-${this.nonce}`;
  private readonly apiKey = `smoke-transport-synthetic-${randomUUID()}`;
  private server?: Server;
  private providerRegistered = false;
  private profileLabel?: string;
  private readonly turns: TurnState[] = [];
  /** Latest user text of every marked (real-turn) request, in arrival order. */
  readonly turnLog: string[] = [];
  /** Marked requests that matched no unclaimed scripted turn: duplicates or unscripted prompts. */
  readonly unexpected: string[] = [];
  auxiliaryRequests = 0;
  unauthorized = 0;
  activeTurns = 0;
  maxActiveTurns = 0;

  constructor(private readonly api: ObservedApi) {}

  /** Script one real turn: `first` streams immediately, `rest` only after release() (held when `hold`). */
  turn(prompt: string, first: string, rest = '', { hold = true }: { hold?: boolean } = {}): ScriptedTurn {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const state: TurnState = { prompt, reply: first + rest, first, rest, started, released, release, markStarted, claimed: false };
    if (!hold) release();
    this.turns.push(state);
    return state;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') { response.writeHead(403).end(); return; }
    if (request.headers.authorization !== `Bearer ${this.apiKey}`) { this.unauthorized += 1; response.writeHead(401).end(); return; }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: this.modelId, object: 'model', owned_by: 'smoke' }] }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
    let body: { messages?: ChatMessage[] };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { response.writeHead(400).end(); return; }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const send = (delta: Record<string, unknown>, finish: string | null = null) => {
      if (!response.destroyed) response.write(`data: ${JSON.stringify({ id: `chatcmpl-${this.nonce}`, object: 'chat.completion.chunk', created: 1, model: this.modelId, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    };
    const finish = () => { send({}, 'stop'); if (!response.destroyed) response.end('data: [DONE]\n\n'); };
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    send({ role: 'assistant' });
    const marked = messages.some(message => (message.role === 'system' || message.role === 'developer') && textContent(message.content).includes(this.marker));
    // The engine's title call reuses the first user's stored system text, so the marker alone is not enough.
    const title = messages.some(message => message.role === 'user' && textContent(message.content).startsWith('Generate a title for this conversation'));
    if (!marked || title) {
      // Engine-side title/summary calls are not turns and never claim a scripted reply.
      this.auxiliaryRequests += 1;
      send({ content: 'Scripted transport' });
      finish();
      return;
    }
    const user = textContent([...messages].reverse().find(message => message.role === 'user')?.content);
    this.turnLog.push(user);
    const turn = this.turns.find(candidate => !candidate.claimed && user.includes(candidate.prompt));
    if (!turn) {
      this.unexpected.push(user.slice(0, 240));
      send({ content: 'UNEXPECTED_SCENARIO' });
      finish();
      return;
    }
    turn.claimed = true;
    this.activeTurns += 1;
    this.maxActiveTurns = Math.max(this.maxActiveTurns, this.activeTurns);
    try {
      send({ content: turn.first });
      turn.markStarted();
      await turn.released;
      if (turn.rest) send({ content: turn.rest });
      finish();
    } finally {
      this.activeTurns -= 1;
    }
  }

  /** One-line receiver state for failure messages. */
  diagnostics() {
    return `turns=${JSON.stringify(this.turnLog)} auxiliary=${this.auxiliaryRequests} unauthorized=${this.unauthorized} unexpected=${JSON.stringify(this.unexpected)}`;
  }

  /** Bind loopback, register through PUT /opencode/providers, then create the scripted session profile. */
  async start(prefix: string) {
    // Registering a provider writes its key (an auth-watcher engine bounce) and the engine global config.
    expectOwnedEngineRestart();
    this.server = createServer((request, response) => {
      this.handle(request, response).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = this.server.address() as AddressInfo;
    await credentialWatcherArmed();
    const enginePid = listeningPid(ENGINE_PORT);
    expect(enginePid, 'the packaged engine must be listening before the provider is registered').not.toBe('');
    const saved = await this.api.fetch('/opencode/providers', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: this.providerId, name: `${prefix} scripted transport`, baseURL: `http://127.0.0.1:${port}/v1`, apiKey: this.apiKey }),
    });
    const savedBody = await saved.json() as Record<string, unknown>;
    expect([200, 202], `custom provider save: ${JSON.stringify(savedBody)}`).toContain(saved.status);
    this.providerRegistered = true;
    expect(savedBody).toMatchObject({ ok: true, providerId: this.providerId, modelCount: 1 });
    await waitForAuthBounce(enginePid, 'provider registration');
    // A key write can bounce the engine twice (direct reload, then the credential watcher); each cold start can take ~60s.
    await expect.poll(() => providerState(this.providerId, this.modelId),
      { timeout: 150_000, intervals: [500, 1_000], message: 'the restarted engine must load the loopback provider from the saved global config' }).toBe(true);

    this.profileLabel = `${prefix} scripted transport`;
    const created = await this.api.fetch('/agent-configs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: this.profileId, label: this.profileLabel, isAgent: true, enabled: true, sessionSelectable: true,
        ocAgent: this.profileId, modelProvider: this.providerId, modelId: this.modelId,
        corePermissionsJson: JSON.stringify({ '*': 'deny' }),
        systemPrompt: `${this.marker}. Use only the disposable scripted session transport.`,
      }),
    });
    expect(created.status, 'the disposable scripted profile must be created').toBe(201);
    expect(await created.json()).toMatchObject({ id: this.profileId, label: this.profileLabel, enabled: true });
    const refreshed = await this.api.fetch('/system/refresh', { method: 'POST' });
    expect(refreshed.status, 'the packaged engine must reload the disposable scripted profile').toBe(200);
  }

  /** Run after owned sessions are deleted. Every step checks ownership before it removes anything. */
  async cleanup() {
    for (const turn of this.turns) turn.release();
    const errors: unknown[] = [];
    if (this.profileLabel) {
      try {
        const profile = await this.api.fetch(`/agent-configs/${encodeURIComponent(this.profileId)}`);
        if (profile.status === 200) {
          expect(await profile.json()).toMatchObject({ id: this.profileId, label: this.profileLabel });
          const removed = await this.api.fetch(`/agent-configs/${encodeURIComponent(this.profileId)}`, { method: 'DELETE' });
          expect(removed.status, 'owned scripted profile cleanup must succeed').toBe(204);
        } else expect(profile.status, 'owned scripted profile is absent only after a successful delete').toBe(404);
        expect((await this.api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
      } catch (error) { errors.push(error); }
    }
    if (this.providerRegistered) {
      try {
        expect(this.providerId).toMatch(/^smoke-transport-[a-f0-9]{8}$/);
        // Disable first, while the engine is stable; removing the key then bounces the engine once.
        await waitForApiEngineReadiness(API, { timeoutMs: 120_000, requireBridge: true });
        const current = await (await fetch(`${ENGINE}/global/config`, { signal: AbortSignal.timeout(10_000) })).json() as { disabled_providers?: unknown };
        const disabled = Array.isArray(current.disabled_providers) ? current.disabled_providers as string[] : [];
        // Deep-merge PATCH cannot delete the provider map entry; disable exactly this nonce id.
        const patched = await fetch(`${ENGINE}/global/config`, {
          method: 'PATCH', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000),
          body: JSON.stringify({ disabled_providers: [...new Set([...disabled, this.providerId])] }),
        });
        expect(patched.status, 'the loopback provider must be disabled').toBe(200);
        await expect.poll(() => providerState(this.providerId), { timeout: 60_000, message: 'the disabled provider must leave the engine catalog' }).toBe(false);
        const enginePid = listeningPid(ENGINE_PORT);
        const unauthed = await fetch(`${ENGINE}/auth/${encodeURIComponent(this.providerId)}`, { method: 'DELETE', signal: AbortSignal.timeout(10_000) });
        expect(unauthed.status, 'the loopback provider key must be removed from the engine').toBe(200);
        await waitForAuthBounce(enginePid, 'provider key removal');
        await expect.poll(() => providerState(this.providerId), { timeout: 150_000, intervals: [500, 1_000], message: 'the provider stays disabled after the bounce' }).toBe(false);
        await waitForApiEngineReadiness(API, { timeoutMs: 120_000, requireBridge: true });
      } catch (error) { errors.push(error); }
    }
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
    }
    if (errors.length) throw new AggregateError(errors, 'scripted session transport cleanup failed');
  }
}
