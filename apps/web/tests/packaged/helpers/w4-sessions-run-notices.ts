// Owned harness for Coordinator-run notice qualification (no model). Reuses the w2 tool-calling loopback
// transport and the shared CoordinatorRunFixture; adds three observation seams that change no product code:
//  - a document-start probe that records exactly what the renderer forwards to the native notification host
//    (`rhythm:agent-notifications`), can re-deliver a real server frame once (duplicate delivery) and can hand
//    the renderer's own /ws/agents socket a hostile frame (malformed delivery);
//  - a held tool-result continuation, so an answered child visibly resumes and stays mid-turn (no completion,
//    hence no Coordinator wake/model turn) until the test stops it;
//  - the bell popover read as the user sees it.
import { Readable } from 'node:stream';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Page } from '@playwright/test';
import { API, ENGINE, expect, expectOwnedApiErrorLine, localRows, responseFor, assertResponse, type ObservedApi, type OwnedRecords } from '../feature-test';
import { ensurePrimaryForPrivateActor, openExistingPrimary, openRuns } from '../primary-read';
import { CoordinatorRunFixture } from './coordinator-run-fixture';
import { openFixtureDb, requireDisposableFixture } from './w2-sessions-fixture';
import { ToolScriptedTransport, within, type ScriptStep } from './w2-questions-transport';

export type NativeNoticeEvent = { v: 1; type: string; family?: string; sessionId?: string | null; requestId?: string; id?: number; title?: string; body?: string };
type ProbeState = { events: NativeNoticeEvent[]; sockets: WebSocket[]; duplicateMarker: string | null; duplicated: number; native: typeof WebSocket };
type ProbeWindow = Window & { __w4NoticeProbe?: ProbeState };
type Root = { id: string; project_id?: unknown };
type DispatchWindow = Window & { __w4RunSocket?: WebSocket; __w4RunErrors?: string[] };

/**
 * Install before the document that is observed loads (it runs at document start of every later load).
 * ponytail: the same inert WebSocket Proxy idiom as the w2 reconnect spec; product code still owns the socket.
 */
export async function installNoticeProbe(page: Page) {
  return page.addInitScript(() => {
    const state: ProbeState = { events: [], sockets: [], duplicateMarker: null, duplicated: 0, native: window.WebSocket };
    (window as ProbeWindow).__w4NoticeProbe = state;
    window.addEventListener('rhythm:agent-notifications', event => {
      state.events.push(JSON.parse(JSON.stringify((event as CustomEvent).detail)) as NativeNoticeEvent);
    });
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, {
      construct(target, args: ConstructorParameters<typeof WebSocket>) {
        const socket = Reflect.construct(target, args) as WebSocket;
        if (new URL(String(args[0]), location.href).pathname !== '/ws/agents') return socket;
        state.sockets.push(socket);
        // Re-deliver one real server notification.push frame whose body carries the armed marker.
        const replayed = new WeakSet<Event>();
        socket.addEventListener('message', event => {
          if (replayed.has(event) || !state.duplicateMarker || typeof event.data !== 'string') return;
          if (!event.data.includes('"notification.push"') || !event.data.includes(state.duplicateMarker)) return;
          state.duplicateMarker = null;
          state.duplicated += 1;
          const copy = new MessageEvent('message', { data: event.data });
          replayed.add(copy);
          setTimeout(() => socket.dispatchEvent(copy), 0);
        });
        return socket;
      },
    });
  });
}

export const noticeEvents = (page: Page) => page.evaluate(() => (window as ProbeWindow).__w4NoticeProbe?.events ?? null);

export async function armDuplicate(page: Page, marker: string) {
  await page.evaluate(value => { (window as ProbeWindow).__w4NoticeProbe!.duplicateMarker = value; }, marker);
}
export const duplicatesDelivered = (page: Page) => page.evaluate(() => (window as ProbeWindow).__w4NoticeProbe!.duplicated);

/** Hand the renderer's live /ws/agents socket a frame the server never sent. */
export async function injectFrame(page: Page, frame: string) {
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__w4NoticeProbe!.sockets.filter(socket => socket.readyState === WebSocket.OPEN).length),
    { timeout: 20_000, message: 'the renderer must hold an open /ws/agents socket' }).toBeGreaterThan(0);
  const delivered = await page.evaluate(data => {
    const live = (window as ProbeWindow).__w4NoticeProbe!.sockets.filter(socket => socket.readyState === WebSocket.OPEN);
    for (const socket of live) socket.dispatchEvent(new MessageEvent('message', { data }));
    return live.length;
  }, frame);
  expect(delivered, 'the renderer must hold an open /ws/agents socket').toBeGreaterThan(0);
}

/** The bell popover rows that carry `text`, read as the user opens it. */
export async function bellRows(page: Page, text: string): Promise<number> {
  await page.getByTestId('notifications-button').click();
  try {
    await expect(page.locator('.notifications-menu')).toBeVisible();
    await expect(page.getByRole('menuitem', { name: /Mark all read/ })).toBeVisible();
    return await page.locator('.notifications-menu').getByRole('menuitem').filter({ hasText: text }).count();
  } finally {
    await page.keyboard.press('Escape');
    await expect(page.locator('.notifications-menu')).toHaveCount(0);
  }
}

/** Register an expected handled 4xx from a route that may run unauthenticated under AGENT_LOCAL. */
export function expectHandledError(code: string, method: string, route: string, message: string, ownerUserId: number) {
  // ponytail: allowances are consumed once and unused ones never fail, so allow both actor attributions.
  for (const actor of [String(ownerUserId), 'null'])
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled ${code} ${method} ${route} — ${message} { authUserId: ${actor} }`);
}

type HeldReply = { text: string; answers: string[]; streamed: Promise<void>; markStreamed(): void; released: Promise<void>; release(): void };

function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part
    : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '').join('');
}

/**
 * Hold the engine's tool-result continuation for chosen tool calls open after one streamed chunk.
 * ponytail: wraps the transport's own loopback request listener (the helper's handler is not overridable);
 * every other request is replayed to it byte-for-byte.
 */
export function holdContinuations(transport: ToolScriptedTransport) {
  const server = (transport as unknown as { server?: Server }).server;
  expect(server, 'the scripted transport must be started').toBeDefined();
  const listeners = server!.listeners('request') as Array<(request: IncomingMessage, response: ServerResponse) => void>;
  expect(listeners).toHaveLength(1);
  const original = listeners[0];
  const apiKey = (transport as unknown as { apiKey: string }).apiKey;
  const held = new Map<string, HeldReply>();
  server!.removeAllListeners('request');
  server!.on('request', (request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      let entry: HeldReply | undefined; let answer = '';
      if (request.method === 'POST' && request.url === '/v1/chat/completions' && request.headers.authorization === `Bearer ${apiKey}`) {
        try {
          const messages = (JSON.parse(raw.toString('utf8')) as { messages?: Array<{ role?: unknown; content?: unknown; tool_call_id?: unknown }> }).messages ?? [];
          const tail = messages.slice(messages.map(message => message.role).lastIndexOf('assistant') + 1);
          const result = tail.find(message => message.role === 'tool' && held.has(String(message.tool_call_id)));
          if (result) { entry = held.get(String(result.tool_call_id)); answer = textContent(result.content); }
        } catch { /* not JSON: the original handler answers 400 */ }
      }
      if (!entry) {
        original(Object.assign(Readable.from([raw]), { headers: request.headers, method: request.method, url: request.url, socket: request.socket }) as unknown as IncomingMessage, response);
        return;
      }
      entry.answers.push(answer);
      const send = (delta: Record<string, unknown>, finish: string | null = null) => {
        if (!response.destroyed) response.write(`data: ${JSON.stringify({ id: `chatcmpl-${transport.nonce}`, object: 'chat.completion.chunk', created: 1, model: transport.modelId, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      send({ role: 'assistant' });
      send({ content: entry.text });
      entry.markStreamed();
      await entry.released;
      send({}, 'stop');
      if (!response.destroyed) response.end('data: [DONE]\n\n');
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  return {
    hold(step: ScriptStep, text: string): HeldReply {
      expect(step.callId, 'only a tool step has a continuation').toEqual(expect.any(String));
      let markStreamed!: () => void; let release!: () => void;
      const reply: HeldReply = { text, answers: [], markStreamed: () => markStreamed(), release: () => release(),
        streamed: new Promise<void>(resolve => { markStreamed = resolve; }), released: new Promise<void>(resolve => { release = resolve; }) };
      held.set(step.callId!, reply);
      return reply;
    },
    releaseAll() { for (const reply of held.values()) reply.release(); },
  };
}

/** Primary root + seeded runs + scripted transport + page dispatch socket, with exact owned cleanup. */
export class RunNoticeHarness {
  root!: Root;
  api!: ObservedApi;
  fixture!: CoordinatorRunFixture;
  transport!: ToolScriptedTransport;
  held!: ReturnType<typeof holdContinuations>;
  cwd = '';
  readonly steps: ScriptStep[] = [];
  readonly dispatched = new Set<string>();
  private rootModel?: Record<string, unknown>;

  constructor(public page: Page, readonly sessions: OwnedRecords) {}

  async open(label: string) {
    requireDisposableFixture();
    await this.sessions.open();
    await ensurePrimaryForPrivateActor(this.page, this.sessions.api!);
    this.transport = new ToolScriptedTransport(this.sessions.api!);
    await this.transport.start(`[smoke] ${label}`);
    await this.transport.permit({ '*': 'deny', question: 'allow' });
    this.held = holdContinuations(this.transport);
    const opened = await openExistingPrimary(this.page);
    this.root = opened.root as Root;
    this.api = opened.api;
    this.cwd = String(localRows('SELECT cwd FROM agent_sessions WHERE id=?', this.root.id)[0].cwd);
    this.fixture = new CoordinatorRunFixture(this.root, this.api);
  }

  /** Seed dispatched runs, then reopen so the conversation revision includes their goals. */
  async seed(specs: Parameters<CoordinatorRunFixture['seed']>[0]) {
    const runs = await this.fixture.seed(specs);
    await this.page.reload();
    expect((await openExistingPrimary(this.page)).root.id).toBe(this.root.id);
    await openRuns(this.page);
    return runs;
  }

  /**
   * Pin the primary root to the scripted model. Nothing here may wake it; if a regression does, the wake
   * reaches only the loopback (the test then fails on its report), never a real model.
   */
  async pinRoot() {
    this.rootModel = localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id)[0];
    // An earlier spec that restored the root to an empty model leaves it to GET /agent-sessions/:id's model backfill,
    // which re-stamps the root with that spec's last served (since deregistered) smoke-transport-* provider. PATCH
    // rightly refuses to pin an unauthenticated provider, so the restorable baseline is the empty model the backfill
    // filled (same rule as packaged-w3-sessions-primary-journal.spec.ts).
    if (/^smoke-transport-/.test(String(this.rootModel.provider_id ?? '')))
      this.rootModel = { ...this.rootModel, provider_id: null, model_id: null };
    const pinned = await this.api.fetch(`/agent-sessions/${encodeURIComponent(this.root.id)}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: this.transport.providerId, modelId: this.transport.modelId }) });
    expect(pinned.status, 'the primary root must pin the scripted model').toBe(200);
  }

  async refreshRuns() {
    const pending = responseFor(this.page, 'POST', '/coordinator-conversations/runs');
    await this.page.getByTestId('coordinator-refresh').click();
    await assertResponse(await pending, 'POST', '/coordinator-conversations/runs', 200);
  }

  async backToRuns() {
    expect((await openExistingPrimary(this.page)).root.id).toBe(this.root.id);
    await openRuns(this.page);
  }

  runItem(objective: string) {
    return this.page.getByTestId('coordinator-runs').locator('li').filter({ hasText: objective });
  }

  async openSocket() {
    await this.page.evaluate(apiBase => new Promise<void>((resolve, reject) => {
      const holder = window as DispatchWindow;
      // The test's own dispatch socket bypasses the probe, so only the renderer's sockets are observed.
      const Native = (window as ProbeWindow).__w4NoticeProbe?.native ?? WebSocket;
      const socket = new Native(`${apiBase.replace(/^http/, 'ws')}/ws/agents`);
      holder.__w4RunErrors = [];
      socket.addEventListener('message', event => {
        try { const frame = JSON.parse(String(event.data)) as { type?: string }; if (frame.type === 'error') holder.__w4RunErrors!.push(String(event.data)); } catch { /* not JSON */ }
      });
      socket.addEventListener('open', () => { holder.__w4RunSocket = socket; resolve(); }, { once: true });
      socket.addEventListener('error', () => reject(new Error('the packaged WebSocket could not connect to the real API')), { once: true });
    }), API);
  }

  /** A real session.input frame for an owned run session, bound to the scripted profile and model. */
  async prompt(sessionId: string, step: ScriptStep) {
    this.dispatched.add(sessionId);
    const { profileId, providerId, modelId } = this.transport;
    await this.page.evaluate(frame => {
      const socket = (window as DispatchWindow).__w4RunSocket;
      if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('the owned dispatch socket is not open');
      socket.send(JSON.stringify(frame));
    }, { v: 1, type: 'session.input', id: sessionId, data: step.prompt, agent: profileId, profileId, modelOverride: { providerId, modelId } });
    await within(step.started, this.transport, `${step.prompt} reaching the receiver`);
  }

  socketErrors(): Promise<string[]> {
    return this.page.evaluate(() => (window as DispatchWindow).__w4RunErrors ?? []);
  }

  script(prompt: string, options: Parameters<ToolScriptedTransport['script']>[1]) {
    const step = this.transport.script(`${this.fixture.marker} ${prompt} ${this.transport.nonce}`, options);
    this.steps.push(step);
    return step;
  }

  sdk(sessionId: string): string {
    const value = localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', sessionId)[0]?.s;
    expect(value, `${sessionId} must be bound to a real engine session`).toEqual(expect.stringMatching(/^ses_/));
    return String(value);
  }

  /** Durable waiting notices raised for this nonce's run sessions. */
  waitingNotices() {
    return localRows(`SELECT id,body FROM agent_notifications WHERE title='Rhythm needs you' AND body LIKE ? ORDER BY id`, `${this.fixture.marker} %`)
      .map(row => ({ id: Number(row.id), body: String(row.body) }));
  }

  async cleanup() {
    const errors: unknown[] = [];
    const attempt = async (work: () => unknown) => { try { await work(); } catch (error) { errors.push(error); } };
    await attempt(() => this.page.goto('rhythm://app/index.html#/tasks'));
    await attempt(() => this.page.evaluate(() => {
      const holder = window as DispatchWindow;
      holder.__w4RunSocket?.close();
      delete holder.__w4RunSocket;
      delete holder.__w4RunErrors;
    }));
    if (this.fixture) {
      // Stop claims a still-dispatched row before it aborts the child, so cleanup can never cause a completion wake.
      for (const run of this.fixture.runs) await attempt(async () => {
        if (this.fixture.delegation(run.delegationId)?.status !== 'dispatched') return;
        const stopped = await this.api.fetch('/coordinator-conversations/runs/cancel', { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: this.root.id, projectId: this.root.project_id, goalId: run.goalId }) });
        expect(stopped.status, 'cleanup Stop of an owned run').toBe(200);
      });
      this.held?.releaseAll();
      for (const step of this.steps) step.release();
      for (const id of this.dispatched) await attempt(async () => {
        const sdk = localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', id)[0]?.s;
        if (typeof sdk !== 'string' || !sdk) return;
        const removed = await fetch(`${ENGINE}/session/${encodeURIComponent(sdk)}?directory=${encodeURIComponent(this.cwd)}`,
          { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
        expect(removed.status, `owned engine run session ${sdk} removal`).toBe(200);
      });
      await attempt(() => {
        const marker = this.fixture.marker;
        expect(marker).toMatch(/^\[smoke\] coordinator runs [a-f0-9]{8}$/);
        const db = openFixtureDb(requireDisposableFixture().dbPath);
        try {
          db.prepare(`DELETE FROM agent_notifications WHERE title='Rhythm needs you' AND body LIKE ?`).run(`${marker} %`);
        } finally { db.close(); }
        expect(this.waitingNotices()).toEqual([]);
      });
      // Stop marks the run child Aborted; the renderer may reread a run session while fixture.cleanup deletes it.
      const ownerUserId = requireDisposableFixture().ownerUserId;
      for (const run of this.fixture.runs) for (const id of [run.childSessionId, run.specialistId]) {
        // ponytail: up to the renderer's four parallel detail reads per deleted owned session.
        if (id) for (let read = 0; read < 4; read += 1)
          expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${id}?transcriptLimit=50 — AgentSession not found { authUserId: ${ownerUserId} }`);
      }
      await attempt(() => this.fixture.cleanup());
    }
    if (this.rootModel) await attempt(async () => {
      const restored = await this.api.fetch(`/agent-sessions/${encodeURIComponent(this.root.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMode: this.rootModel!.model_mode, providerId: this.rootModel!.provider_id, modelId: this.rootModel!.model_id }) });
      expect(restored.status, 'the primary root model must be restored').toBe(200);
      expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id)).toEqual([this.rootModel]);
    });
    if (this.transport) await attempt(() => this.transport.cleanup());
    if (errors.length) throw new AggregateError(errors, 'owned run-notice qualification cleanup failed');
  }
}
