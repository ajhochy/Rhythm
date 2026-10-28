// Text-turn variant of the shared loopback ScriptedSessionTransport for the packaged-w3-sessions-* specs.
// Adds the two things the shared helper cannot script: a turn whose first provider attempts fail with an
// HTTP status (so the REAL engine retry path runs), and an OpenAI-compatible final `usage` chunk (so the
// engine reports real per-message tokens). Only the model wire is scripted; the API, engine, gateway and
// renderer are the real packaged ones. Registration and ownership-checked cleanup are the base class's.
// ponytail: same instance override of the base's private `handle` as helpers/w2-questions-transport.ts.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ObservedApi } from '../feature-test';
import { ScriptedSessionTransport } from './session-transport-provider';

type ChatMessage = { role?: unknown; content?: unknown };
export type Usage = { prompt_tokens: number; completion_tokens: number };

export type W3Step = {
  readonly prompt: string;
  readonly text: string;
  /** Statuses returned (in order) by the failed attempts. */
  readonly failedWith: readonly number[];
  /** Every real request whose newest user text carried this prompt (failed, served and re-dispatched). */
  readonly requests: number;
  /** 1 once the scripted reply has been streamed. */
  readonly served: number;
  /** Resolves once the reply's text has been written (before the hold point). */
  readonly started: Promise<void>;
  release(): void;
};

type StepState = {
  prompt: string; text: string; failures: number[]; retryAfterMs: number; usage?: Usage; failedWith: number[];
  requests: number; served: number; started: Promise<void>; markStarted(): void; released: Promise<void>; release(): void;
};

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part
    : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '').join('');
}

export class W3ScriptedTransport extends ScriptedSessionTransport {
  private readonly steps: StepState[] = [];

  constructor(observed: ObservedApi) {
    super(observed);
    Object.defineProperty(this, 'handle', { value: (request: IncomingMessage, response: ServerResponse) => this.respond(request, response) });
  }

  /**
   * Script one real turn answered with `text`. `failures` are HTTP statuses returned to the first attempts
   * (with a short `retry-after-ms`), `usage` is reported in the final chunk, `hold` keeps the turn open
   * after its text until release().
   */
  script(prompt: string, text: string, options: { failures?: number[]; retryAfterMs?: number; usage?: Usage; hold?: boolean } = {}): W3Step {
    let markStarted!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const state: StepState = { prompt, text, failures: options.failures ?? [], retryAfterMs: options.retryAfterMs ?? 500,
      usage: options.usage, failedWith: [], requests: 0, served: 0, started, markStarted, released, release };
    if (!options.hold) release();
    this.steps.push(state);
    return state;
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
    // Real turns carry this profile's marker or an agent tool list (a pinned primary root has its own profile
    // prompt); engine title/summary calls carry neither, and a title call is also excluded by its own user text.
    const marked = messages.some(message => (message.role === 'system' || message.role === 'developer') && textContent(message.content).includes(this.marker));
    const auxiliary = messages.some(message => message.role === 'user' && textContent(message.content).startsWith('Generate a title for this conversation'))
      || !(marked || (Array.isArray(body.tools) && body.tools.length > 0));
    const user = textContent([...messages].reverse().find(message => message.role === 'user')?.content);
    const matching = auxiliary ? [] : this.steps.filter(candidate => user.includes(candidate.prompt));
    for (const candidate of matching) candidate.requests += 1;
    const failing = matching.find(candidate => candidate.served === 0 && candidate.failedWith.length < candidate.failures.length);
    if (failing) {
      const status = failing.failures[failing.failedWith.length];
      failing.failedWith.push(status);
      this.turnLog.push(user);
      response.writeHead(status, { 'content-type': 'application/json', 'retry-after-ms': String(failing.retryAfterMs) });
      response.end(JSON.stringify({ error: { message: `smoke scripted upstream failure ${status} ${this.nonce}`, type: 'server_error', code: null } }));
      return;
    }
    const send = (payload: Record<string, unknown>) => {
      if (!response.destroyed) response.write(`data: ${JSON.stringify({ id: `chatcmpl-${this.nonce}`, object: 'chat.completion.chunk', created: 1, model: this.modelId, ...payload })}\n\n`);
    };
    const delta = (value: Record<string, unknown>, finish: string | null = null) => send({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
    const finish = (usage?: Usage) => {
      delta({}, 'stop');
      if (usage) send({ choices: [], usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } });
      if (!response.destroyed) response.end('data: [DONE]\n\n');
    };
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    delta({ role: 'assistant' });
    const step = matching.find(candidate => candidate.served === 0);
    if (!step) {
      // Titles, summaries and any re-dispatch of an already served prompt never claim a scripted reply.
      this.auxiliaryRequests += 1;
      if (matching.length || !auxiliary) this.unexpected.push(user.slice(0, 240));
      delta({ content: 'Scripted transport' });
      finish();
      return;
    }
    step.served = 1;
    this.turnLog.push(user);
    this.activeTurns += 1;
    this.maxActiveTurns = Math.max(this.maxActiveTurns, this.activeTurns);
    try {
      delta({ content: step.text });
      step.markStarted();
      await step.released;
      finish(step.usage);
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
