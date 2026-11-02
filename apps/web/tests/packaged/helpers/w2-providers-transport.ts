import { ENGINE_PORT } from '../packaged-app';
// Loopback OpenAI-compatible provider for no-model provider/settings qualification.
// Same registration path as helpers/session-transport-provider.ts (real PUT /opencode/providers,
// real engine, API, gateway and renderer), extended with what that helper cannot script:
// streamed `reasoning_content`, a final `usage` chunk, and chat-time credential rejection.
// ponytail: a second small server instead of widening the shared helper this agent does not own.
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { API, ENGINE, expect, expectOwnedEngineRestart, waitForApiEngineReadiness, type ObservedApi } from '../feature-test';
import { listeningPid } from '../packaged-app';
import { credentialWatcherArmed, providerState, waitForAuthBounce } from './session-transport-provider';

type ChatMessage = { role?: unknown; content?: unknown };
type EngineProviders = { providers?: Array<{ id: string; models?: Record<string, { cost?: unknown; limit?: { context?: number } }> }> };

export type ProviderTurnScript = {
  /** Streamed as `reasoning_content` deltas before any content. */
  reasoning?: string;
  /** Content streamed before the hold point. */
  first?: string;
  /** Content streamed after release(). */
  rest?: string;
  /** Emitted as the OpenAI-compatible final usage chunk. */
  usage?: { prompt_tokens: number; completion_tokens: number };
};

export type ProviderTurn = ProviderTurnScript & {
  readonly prompt: string;
  /** Resolves once everything before the hold point has been written. */
  readonly started: Promise<void>;
  release(): void;
};

type TurnState = ProviderTurn & { released: Promise<void>; claimed: boolean; markStarted(): void };

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part
    : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '').join('');
}

export async function engineProviders(): Promise<NonNullable<EngineProviders['providers']>> {
  const response = await fetch(`${ENGINE}/config/providers`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, 'engine provider catalog readback').toBe(200);
  return (await response.json() as EngineProviders).providers ?? [];
}

export class ScriptedProviderTransport {
  readonly nonce = randomUUID().slice(0, 8);
  readonly providerId = `smoke-transport-${this.nonce}`;
  readonly modelId = 'provider-scripted';
  readonly marker = `SMOKE-PROVIDER-TRANSPORT-${this.nonce}`;
  readonly profileId = `smoke-transport-${this.nonce}`;
  /** The only bearer the chat endpoint accepts. */
  readonly goodKey = `smoke-provider-good-${randomUUID()}`;
  private server?: Server;
  private providerRegistered = false;
  private profileLabel?: string;
  private readonly turns: TurnState[] = [];
  readonly turnLog: string[] = [];
  readonly unexpected: string[] = [];
  /** Bearer of every rejected chat request, in arrival order. */
  readonly rejected: string[] = [];
  auxiliaryRequests = 0;
  /** Chat requests that carried the accepted bearer. */
  accepted = 0;

  constructor(private readonly api: ObservedApi) {}

  turn(prompt: string, script: ProviderTurnScript, { hold = true }: { hold?: boolean } = {}): ProviderTurn {
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const state: TurnState = { ...script, prompt, started, released, release, markStarted, claimed: false };
    if (!hold) release();
    this.turns.push(state);
    return state;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') { response.writeHead(403).end(); return; }
    const bearer = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
    if (request.method === 'GET' && request.url === '/v1/models') {
      // The catalog probe must keep listing the model even while the chat credential is wrong.
      if (!bearer.startsWith('smoke-provider-')) { response.writeHead(401).end(); return; }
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
    if (bearer !== this.goodKey) {
      this.rejected.push(bearer);
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `smoke credential rejected ${this.nonce}`, type: 'invalid_request_error', code: 'invalid_api_key' } }));
      return;
    }
    this.accepted += 1;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const chunk = (payload: Record<string, unknown>) => {
      if (!response.destroyed) response.write(`data: ${JSON.stringify({ id: `chatcmpl-${this.nonce}`, object: 'chat.completion.chunk', created: 1, model: this.modelId, ...payload })}\n\n`);
    };
    const delta = (value: Record<string, unknown>, finish: string | null = null) => chunk({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
    const finish = (usage?: ProviderTurnScript['usage']) => {
      delta({}, 'stop');
      if (usage) chunk({ choices: [], usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } });
      if (!response.destroyed) response.end('data: [DONE]\n\n');
    };
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    delta({ role: 'assistant' });
    const marked = messages.some(message => (message.role === 'system' || message.role === 'developer') && textContent(message.content).includes(this.marker));
    const title = messages.some(message => message.role === 'user' && textContent(message.content).startsWith('Generate a title for this conversation'));
    if (!marked || title) {
      this.auxiliaryRequests += 1;
      delta({ content: 'Scripted provider' });
      finish();
      return;
    }
    const user = textContent([...messages].reverse().find(message => message.role === 'user')?.content);
    this.turnLog.push(user);
    const turn = this.turns.find(candidate => !candidate.claimed && user.includes(candidate.prompt));
    if (!turn) {
      this.unexpected.push(user.slice(0, 240));
      delta({ content: 'UNEXPECTED_SCENARIO' });
      finish();
      return;
    }
    turn.claimed = true;
    if (turn.reasoning) delta({ reasoning_content: turn.reasoning });
    if (turn.first) delta({ content: turn.first });
    turn.markStarted();
    await turn.released;
    if (turn.rest) delta({ content: turn.rest });
    finish(turn.usage);
  }

  diagnostics() {
    return `turns=${JSON.stringify(this.turnLog)} accepted=${this.accepted} rejected=${this.rejected.length} auxiliary=${this.auxiliaryRequests} unexpected=${JSON.stringify(this.unexpected)}`;
  }

  /**
   * Register through PUT /opencode/providers with `registeredKey` (default: the accepted key),
   * optionally price/limit the model through the engine config, then create the scripted profile.
   */
  async start(prefix: string, { registeredKey = this.goodKey, model }: {
    registeredKey?: string;
    model?: { cost: { input: number; output: number }; limit: { context: number; output: number } };
  } = {}) {
    expect(registeredKey).toMatch(/^smoke-provider-/);
    // The provider save, its auth.json write and the price/limit PATCH all bounce the owned engine.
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
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: this.providerId, name: `${prefix} scripted provider`, baseURL: `http://127.0.0.1:${port}/v1`, apiKey: registeredKey }),
    });
    const savedBody = await saved.json() as Record<string, unknown>;
    expect([200, 202], `custom provider save: ${JSON.stringify(savedBody)}`).toContain(saved.status);
    this.providerRegistered = true;
    expect(savedBody).toMatchObject({ ok: true, providerId: this.providerId, modelCount: 1 });
    // The key write bounces the engine; config written to the old process before it exits can be lost.
    await waitForAuthBounce(enginePid, 'provider registration');
    await expect.poll(() => providerState(this.providerId, this.modelId),
      { timeout: 150_000, intervals: [500, 1_000], message: 'the restarted engine must load the loopback provider' }).toBe(true);
    if (model) {
      // Deep-merge onto the saved provider entry: real pricing and context limit for usage readback.
      const patched = await fetch(`${ENGINE}/global/config`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ provider: { [this.providerId]: { models: { [this.modelId]: model } } } }),
      });
      expect(patched.status, 'the scripted model price/limit must save').toBe(200);
    }
    await expect.poll(async () => (await engineProviders().catch(() => [])).some(provider => {
      const entry = provider.id === this.providerId ? provider.models?.[this.modelId] : undefined;
      return Boolean(entry) && (!model || entry!.limit?.context === model.limit.context);
    }), { timeout: 60_000, message: 'the engine must load the loopback provider from the saved global config' }).toBe(true);
    await waitForApiEngineReadiness(API, { timeoutMs: 60_000, requireBridge: true });

    this.profileLabel = `${prefix} scripted provider`;
    const created = await this.api.fetch('/agent-configs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: this.profileId, label: this.profileLabel, isAgent: true, enabled: true, sessionSelectable: true,
        ocAgent: this.profileId, modelProvider: this.providerId, modelId: this.modelId,
        corePermissionsJson: JSON.stringify({ '*': 'deny' }),
        systemPrompt: `${this.marker}. Use only the disposable scripted provider.`,
      }),
    });
    expect(created.status, 'the disposable scripted profile must be created').toBe(201);
    expect((await this.api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
  }

  /** Create an owned session on the scripted profile and pin the scripted model onto it. */
  async session(name: string, cwd: string) {
    const created = await this.api.fetch('/agent-sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: this.profileId, cwd, name, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }),
    });
    const row = await created.json() as Record<string, unknown> & { id: string; name: string; sdkSessionId?: string };
    expect(created.status, 'the scripted session must start').toBe(201);
    const pinned = await this.api.fetch(`/agent-sessions/${encodeURIComponent(row.id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: this.providerId, modelId: this.modelId }),
    });
    expect(pinned.status, 'the scripted model must pin onto the session').toBe(200);
    return row;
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
          expect((await this.api.fetch(`/agent-configs/${encodeURIComponent(this.profileId)}`, { method: 'DELETE' })).status).toBe(204);
        } else expect(profile.status).toBe(404);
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
    if (errors.length) throw new AggregateError(errors, 'scripted provider transport cleanup failed');
  }
}
