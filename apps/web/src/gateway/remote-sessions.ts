// #1374 slice 2 — web-remote-sessions-gateway.
//
// Talks only to window.rhythmShell.remoteEnvironments (apps/electron/src/remote-environments.mjs),
// which is the sole holder of the relay Device token. This module never sees that token: it sends
// opaque {method,path,body} requests and gets back {state,status,body} — the same shape the desktop
// custody layer already enforces server-side allowlisting for.
//
// Reuses the existing transcript reducer (./transcript-reducer.ts) for message/part de-duplication:
// folding the same wire event twice through applyTranscriptEvent is already idempotent (upsert by
// id), which is exactly what "re-subscribe after reconnect without duplicating" needs — no separate
// de-dupe cache required here.
import type { GatewayMode } from '.';
import { mapMessage, type RichTranscriptMessage, type SessionWireEvent } from './sessions';
import { applyTranscriptEvent, emptyTranscript, mergeTranscriptPage, type TranscriptState } from './transcript-reducer';

export interface RemoteEnvironmentSummary {
  id: string;
  name: string;
  status: 'online' | 'offline';
  historyAvailable: boolean;
}

// The engine's own session/message shapes are intentionally NOT re-typed here; they pass through
// as opaque records the same way apps/web/src/gateway/sessions.ts's raw SDK types do.
export type RemoteSessionSummary = Record<string, unknown> & { id: string };

export type RemoteConnectResult =
  | { state: 'connected'; environmentId: string; deviceId: string }
  | { state: 'offline' | 'signed_out' | 'error' | 'disabled' | 'not_connected' };

export type RemotePageResult = { messages: RichTranscriptMessage[]; pageInfo: { nextCursor: string | null; hasMore: boolean } };

export type RemoteSessionSocket = { close(): void };
export type RemoteSessionConnection = { state: 'connecting' | 'reconnecting' | 'live' | 'stopped' | 'held'; error?: RemoteSessionsGatewayError };
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const MAX_RECOVERY_PAGES = 8;

const UNSUPPORTED_OPS = ['create', 'hardDelete', 'createWorktree', 'updateProfile', 'browseFiles'] as const;
export type RemoteUnsupportedOp = (typeof UNSUPPORTED_OPS)[number];

export class RemoteSessionsGatewayError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) { super(message); }
}

/** The exact surface apps/electron/src/preload.cjs exposes as window.rhythmShell.remoteEnvironments. */
export interface RemoteEnvironmentsBridge {
  readonly enabled: boolean;
  list(): Promise<{ state: string; environments?: RemoteEnvironmentSummary[] }>;
  connect(environmentId: string): Promise<{ state: string; environmentId?: string; deviceId?: string }>;
  disconnect(): Promise<void>;
  request(request: { method: string; path: string; body?: unknown; headers?: Record<string, string> }):
    Promise<{ state: string; status?: number; body?: string; headers?: Record<string, string> }>;
  subscribe(sessionId: string, onChunk: (chunk: string) => void, onEnd?: () => void, headers?: Record<string, string>):
    Promise<{ state: string; status?: number; unsubscribe?: () => Promise<void> }>;
}

export interface RemoteSessionsGateway {
  readonly mode: GatewayMode;
  readonly enabled: boolean;
  listEnvironments(): Promise<RemoteEnvironmentSummary[]>;
  connect(environmentId: string): Promise<RemoteConnectResult>;
  disconnect(): Promise<void>;
  list(): Promise<RemoteSessionSummary[]>;
  detail(sessionId: string): Promise<RemotePageResult>;
  pageOlder(sessionId: string, cursor: string): Promise<RemotePageResult>;
  connectSession(sessionId: string, onUpdate: (messages: RichTranscriptMessage[], event: SessionWireEvent) => void, onConnection?: (connection: RemoteSessionConnection) => void): RemoteSessionSocket;
  prompt(sessionId: string, text: string, clientMessageId?: string): Promise<{ clientMessageId: string }>;
  cancel(sessionId: string): Promise<void>;
  replyPermission(permissionId: string, reply: 'once' | 'always' | 'reject'): Promise<void>;
  replyQuestion(questionId: string, answers: string[][]): Promise<void>;
  create(): Promise<never>;
  hardDelete(): Promise<never>;
  createWorktree(): Promise<never>;
  updateProfile(): Promise<never>;
  browseFiles(): Promise<never>;
}

function unsupported(op: RemoteUnsupportedOp): Promise<never> {
  return Promise.reject(new RemoteSessionsGatewayError('remote_unsupported', `Remote sessions do not support ${op}`));
}

/** Mobile SSE preserves the engine envelope; local WS already uses SessionWireEvent.
 * Normalize the existing engine schema here, without inventing a replay/sequence protocol. */
function remoteWireEvent(value: SessionWireEvent): SessionWireEvent | undefined {
  const object = (row: unknown): Record<string, unknown> => row && typeof row === 'object' ? row as Record<string, unknown> : {};
  const envelope = object(value), payload = object(envelope.payload ?? envelope);
  if (typeof payload.type !== 'string') return;
  if (!payload.properties || typeof payload.properties !== 'object') return payload as SessionWireEvent;
  const p = object(payload.properties), type = payload.type;
  if (type === 'message.updated') return { type, info: p.info };
  if (type === 'message.part.updated') return { type, part: p.part };
  if (type === 'message.part.delta') return { type, messageId: typeof p.messageID === 'string' ? p.messageID : undefined, partId: typeof p.partID === 'string' ? p.partID : undefined, field: typeof p.field === 'string' ? p.field : undefined, delta: typeof p.delta === 'string' ? p.delta : undefined };
  if (type === 'message.removed' || type === 'message.part.removed') return { type, messageId: typeof p.messageID === 'string' ? p.messageID : undefined, partId: typeof p.partID === 'string' ? p.partID : undefined };
  if (type === 'permission.asked') return { type, permissionID: typeof p.id === 'string' ? p.id : undefined, tool: p.permission, patterns: p.patterns } as SessionWireEvent;
  if (type === 'permission.replied') return { type, permissionID: typeof p.requestID === 'string' ? p.requestID : undefined };
  if (type === 'question.asked') return { type, requestId: p.id, questions: p.questions } as SessionWireEvent;
  if (type === 'question.replied' || type === 'question.rejected') return { type: 'question.resolved', requestId: p.requestID } as SessionWireEvent;
  if (type === 'session.status') return { type, working: object(p.status).type !== 'idle' };
  if (type === 'gateway.error') return { type, data: p };
  return { type };
}

/** Minimal SSE framer: buffers across chunk boundaries and yields one JSON payload per `data:` frame. */
function createSseFramer(onEvent: (event: SessionWireEvent) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk: string) => {
    if (buffer.length + chunk.length > MAX_HISTORY_BYTES) throw new RemoteSessionsGatewayError('remote_history_limit', 'A remote event is too large to recover safely.');
    buffer += chunk;
    let boundary: number;
    // eslint-disable-next-line no-cond-assign
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
      const dataLines = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart());
      if (!dataLines.length) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(dataLines.join('\n')); }
      catch { continue; /* malformed JSON: skip only this frame */ }
      // Consumer failures (including recovery bounds) must reach the attempt's hold path.
      if (parsed && typeof parsed === 'object') onEvent(parsed as SessionWireEvent);
    }
  };
}

function parsePage(body: string | undefined, headers: Record<string, string> | undefined): { rows: unknown[]; nextCursor: string | null } {
  if (new TextEncoder().encode(body ?? '').byteLength > MAX_HISTORY_BYTES) throw new RemoteSessionsGatewayError('remote_history_limit', 'Remote history is too large to recover in one read.');
  let rows: unknown;
  try { rows = JSON.parse(body ?? ''); } catch { throw new RemoteSessionsGatewayError('remote_history_invalid', 'Remote history could not be read.'); }
  if (!Array.isArray(rows) || rows.length > 4096 || rows.some(row => !mapMessage(row).id)) throw new RemoteSessionsGatewayError('remote_history_invalid', 'Remote history could not be read.');
  const nextCursor = headers?.['x-next-cursor'] ?? null;
  if (nextCursor !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(nextCursor)) throw new RemoteSessionsGatewayError('remote_history_invalid', 'Remote history has an invalid continuation.');
  return { rows, nextCursor };
}

export function createFixtureRemoteSessionsGateway(): RemoteSessionsGateway {
  const fixtureUnsupported = async (): Promise<never> => {
    throw new RemoteSessionsGatewayError('remote_unsupported', 'Fixture remote sessions gateway is unsupported');
  };
  return {
    mode: 'fixture',
    enabled: false,
    listEnvironments: async () => [],
    connect: async () => ({ state: 'disabled' }),
    disconnect: async () => {},
    list: async () => [],
    detail: async () => ({ messages: [], pageInfo: { nextCursor: null, hasMore: false } }),
    pageOlder: async () => ({ messages: [], pageInfo: { nextCursor: null, hasMore: false } }),
    connectSession: () => ({ close() {} }),
    prompt: fixtureUnsupported,
    cancel: fixtureUnsupported,
    replyPermission: fixtureUnsupported,
    replyQuestion: fixtureUnsupported,
    create: () => unsupported('create'),
    hardDelete: () => unsupported('hardDelete'),
    createWorktree: () => unsupported('createWorktree'),
    updateProfile: () => unsupported('updateProfile'),
    browseFiles: () => unsupported('browseFiles'),
  };
}

export function createLiveRemoteSessionsGateway(bridge: RemoteEnvironmentsBridge | undefined): RemoteSessionsGateway {
  const enabled = bridge?.enabled === true;
  const transcripts = new Map<string, TranscriptState>();
  const clientMessageIds = new Map<string, string>();
  // Best-effort project scoping. The relay's requireMobileProjectScope (apps/api_server/src/
  // services/mobile_project_scope.ts) falls back to the server's default/no-project session scope
  // when X-Rhythm-Project-ID is absent, rather than 400ing — correct for this v1 (there is no
  // project picker in the remote-attach UI yet). Once a session's project id IS known (from a row
  // returned by list()), thread it through so a multi-project primary Mac still resolves that
  // session's real scope instead of silently falling back.
  const sessionProjectIds = new Map<string, string>();
  let activeSessionId: string | undefined;
  let generation = 0;
  const sockets = new Set<RemoteSessionSocket>();
  const retire = () => {
    generation++;
    for (const socket of [...sockets]) socket.close();
    transcripts.clear(); clientMessageIds.clear(); sessionProjectIds.clear(); activeSessionId = undefined;
  };
  const assertCurrent = (expected: number) => {
    if (expected !== generation) throw new RemoteSessionsGatewayError('remote_cancelled', 'The remote connection changed.');
  };
  const responseError = (result: { state: string; status?: number }): RemoteSessionsGatewayError | undefined => {
    if (result.state === 'history_limit') return new RemoteSessionsGatewayError('remote_history_limit', 'More remote history needs an explicit reload.');
    if (['revoked', 'signed_out', 'not_connected', 'disabled'].includes(result.state)) return new RemoteSessionsGatewayError(`remote_${result.state}`, 'Remote access is no longer available.', result.status);
    if ([401, 403, 404].includes(result.status ?? 0)) return new RemoteSessionsGatewayError('remote_access_ended', 'This remote session is no longer available.', result.status);
    if (result.status === 409) return new RemoteSessionsGatewayError('remote_busy', 'This session is busy on another device', 409);
    if (result.state !== 'ok' || (result.status ?? 200) >= 300) return new RemoteSessionsGatewayError('remote_request_failed', 'The remote computer could not be reached.', result.status);
  };
  const projectHeaders = (sessionId: string | undefined): Record<string, string> | undefined => {
    const projectId = sessionId ? sessionProjectIds.get(sessionId) : undefined;
    return projectId ? { 'X-Rhythm-Project-ID': projectId } : undefined;
  };

  const call = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    if (!bridge || !enabled) throw new RemoteSessionsGatewayError('remote_disabled', 'Remote attach is disabled');
    const expected = generation;
    const result = await bridge.request({ method, path, body, headers });
    assertCurrent(expected);
    const error = responseError(result);
    if (error) throw error;
    return result;
  };

  const stateFor = (sessionId: string): TranscriptState => transcripts.get(sessionId) ?? emptyTranscript();

  const fetchPage = async (sessionId: string, cursor: string | undefined, older: boolean): Promise<RemotePageResult> => {
    const expected = generation;
    activeSessionId = sessionId;
    // `before` (not `cursor`) is the real relay/OpenCode pagination param for this route — see
    // apps/electron/src/remote-environments.mjs's ALLOWED_REQUESTS comment for the server-side
    // trace. The allowlist there rejects any other query key, so this name must stay in sync.
    const query = cursor ? `?before=${encodeURIComponent(cursor)}` : '';
    const result = await call('GET', `/mobile-gateway/opencode/session/${encodeURIComponent(sessionId)}/message${query}`, undefined, projectHeaders(sessionId));
    assertCurrent(expected);
    const { rows, nextCursor } = parsePage(result.body, result.headers);
    const page = rows.map((row) => mapMessage(row));
    const next = mergeTranscriptPage(stateFor(sessionId), page, { mode: older ? 'merge' : 'replace', older, hasMore: nextCursor !== null, nextCursor });
    transcripts.set(sessionId, next);
    return { messages: next.messages, pageInfo: { nextCursor: next.cursor ?? null, hasMore: next.hasMore ?? false } };
  };

  return {
    mode: 'live',
    enabled,

    async listEnvironments() {
      if (!bridge || !enabled) return [];
      const expected = generation;
      const result = await bridge.list();
      assertCurrent(expected);
      return result.state === 'ok' ? result.environments ?? [] : [];
    },

    async connect(environmentId) {
      if (!bridge || !enabled) return { state: 'disabled' };
      retire();
      const expected = generation;
      const result = await bridge.connect(environmentId);
      assertCurrent(expected);
      if (result.state === 'connected' && result.environmentId && result.deviceId) {
        return { state: 'connected', environmentId: result.environmentId, deviceId: result.deviceId };
      }
      return { state: (['offline', 'signed_out', 'error', 'disabled', 'not_connected'] as const).includes(result.state as never) ? (result.state as 'offline' | 'signed_out' | 'error' | 'disabled' | 'not_connected') : 'error' };
    },

    async disconnect() {
      retire();
      await bridge?.disconnect();
    },

    async list() {
      const expected = generation;
      const result = await call('GET', '/mobile-gateway/opencode/experimental/session');
      assertCurrent(expected);
      try {
        const parsed = JSON.parse(result.body ?? '[]');
        const rows: RemoteSessionSummary[] = Array.isArray(parsed) ? parsed.filter((row): row is RemoteSessionSummary => row && typeof row.id === 'string') : [];
        for (const row of rows) {
          const projectId = (row as Record<string, unknown>).projectId;
          if (typeof projectId === 'string' && projectId) sessionProjectIds.set(row.id, projectId);
        }
        return rows;
      } catch { return []; }
    },

    detail: (sessionId) => fetchPage(sessionId, undefined, false),
    pageOlder: (sessionId, cursor) => fetchPage(sessionId, cursor, true),

    connectSession(sessionId, onUpdate, onConnection) {
      activeSessionId = sessionId;
      const expected = generation;
      let closed = false, attempt = 0, failures = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => Promise<void>) | undefined;
      const current = (id: number) => !closed && generation === expected && attempt === id;
      const stopAttempt = () => {
        const stop = unsubscribe; unsubscribe = undefined;
        if (stop) void stop().catch(() => {});
      };
      const socket: RemoteSessionSocket = { close() {
        if (closed) return;
        closed = true; attempt++; clearTimeout(timer); stopAttempt(); sockets.delete(socket);
      } };
      sockets.add(socket);
      const fail = (id: number, cause: unknown) => {
        if (!current(id)) return;
        attempt++; stopAttempt();
        const error = cause instanceof RemoteSessionsGatewayError ? cause : new RemoteSessionsGatewayError('remote_request_failed', 'The connection was interrupted.');
        const terminal = ['remote_revoked', 'remote_signed_out', 'remote_not_connected', 'remote_disabled', 'remote_access_ended'].includes(error.code);
        const held = ['remote_history_limit', 'remote_history_invalid'].includes(error.code);
        if (terminal) {
          retire();
          onUpdate([], { type: 'remote.history' });
        }
        if (terminal || held) { socket.close(); onConnection?.({ state: terminal ? 'stopped' : 'held', error }); return; }
        onConnection?.({ state: 'reconnecting', error });
        const delay = Math.min(30000, 250 * 2 ** Math.min(failures++, 7));
        timer = setTimeout(() => { void attach(); }, delay);
      };
      const attach = async () => {
        if (closed || generation !== expected || !bridge || !enabled) return;
        const id = ++attempt;
        onConnection?.({ state: failures ? 'reconnecting' : 'connecting' });
        // A recovery generation clears stale WS part custody. While canonical history is
        // in flight, buffer transcript frames: a concurrent unsequenced delta must never make
        // the reducer reject the missing canonical middle, or be appended twice to that read.
        const prior = stateFor(sessionId);
        const known = new Set(prior.messages.map(message => message.id));
        let recovering = true, liveRevision = 0, bufferedBytes = 0;
        const buffered: SessionWireEvent[] = [];
        const publish = (event: SessionWireEvent) => {
          const next = applyTranscriptEvent(stateFor(sessionId), event);
          transcripts.set(sessionId, next); onUpdate(next.messages, event);
        };
        const feed = createSseFramer(raw => {
          if (!current(id)) return;
          const event = remoteWireEvent(raw); if (!event) return;
          if (event.type === 'gateway.error') {
            const code = String((event.data as Record<string, unknown> | undefined)?.code ?? '').toUpperCase();
            const status = ({ UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404 } as Record<string, number>)[code];
            fail(id, new RemoteSessionsGatewayError(status ? 'remote_access_ended' : 'remote_request_failed', 'The remote stream ended.', status)); return;
          }
          if (!recovering) { publish(event); return; }
          bufferedBytes += new TextEncoder().encode(JSON.stringify(event)).byteLength;
          if (bufferedBytes > MAX_HISTORY_BYTES || buffered.length >= 4096) throw new RemoteSessionsGatewayError('remote_history_limit', 'More remote history needs an explicit reload.');
          buffered.push(event);
          if (event.type.startsWith('message.')) liveRevision++;
        });
        try {
          const result = await bridge.subscribe(sessionId, chunk => {
            if (!current(id)) return;
            try { feed(chunk); } catch (error) { fail(id, error); }
          }, () => fail(id, new Error('stream ended')), projectHeaders(sessionId));
          if (!current(id)) { void result.unsubscribe?.().catch(() => {}); return; }
          unsubscribe = result.unsubscribe;
          const error = responseError(result); if (error) throw error;
          let pages: RichTranscriptMessage[][] = [], bytes = 0, reads = 0;
          while (true) {
            // Start a fresh canonical read after every transcript frame seen by the preceding
            // read. There is no suffix guessing and no replay of ambiguous buffered deltas.
            const revision = liveRevision;
            pages = [];
            const cursors = new Set<string>();
            let cursor: string | undefined;
            while (true) {
              if (++reads > MAX_RECOVERY_PAGES) throw new RemoteSessionsGatewayError('remote_history_limit', 'More remote history needs an explicit reload.');
              const query = cursor ? `?before=${encodeURIComponent(cursor)}` : '';
              const response = await call('GET', `/mobile-gateway/opencode/session/${encodeURIComponent(sessionId)}/message${query}`, undefined, projectHeaders(sessionId));
              if (!current(id)) return;
              bytes += new TextEncoder().encode(response.body ?? '').byteLength;
              if (bytes > MAX_HISTORY_BYTES) throw new RemoteSessionsGatewayError('remote_history_limit', 'More remote history needs an explicit reload.');
              const parsed = parsePage(response.body, response.headers);
              const messages = parsed.rows.map(row => mapMessage(row)); pages.push(messages);
              const overlap = messages.some(message => known.has(message.id));
              if (!parsed.nextCursor || overlap || known.size === 0) break;
              if (cursors.has(parsed.nextCursor)) throw new RemoteSessionsGatewayError('remote_history_limit', 'More remote history needs an explicit reload.');
              cursors.add(parsed.nextCursor); cursor = parsed.nextCursor;
            }
            if (revision === liveRevision) break;
          }
          if (!current(id)) return;
          let next = applyTranscriptEvent(stateFor(sessionId), { type: 'session.status', generation: (prior.generation ?? 0) + 1 } as SessionWireEvent);
          // Explicit live removal frames retain the reducer's existing tombstone semantics.
          for (const event of buffered) if (event.type === 'message.removed' || event.type === 'message.part.removed') next = applyTranscriptEvent(next, event);
          for (const messages of pages.reverse()) next = mergeTranscriptPage(next, messages, { mode: 'merge', older: false, hasMore: next.hasMore ?? false });
          next = { ...next, reconciliationNeeded: false };
          transcripts.set(sessionId, next); onUpdate(next.messages, { type: 'remote.history' });
          recovering = false;
          for (const event of buffered) if (!event.type.startsWith('message.')) publish(event);
          failures = 0; onConnection?.({ state: 'live' });
        } catch (error) { fail(id, error); }
      };
      if (bridge && enabled) void attach();
      else { socket.close(); onConnection?.({ state: 'stopped', error: new RemoteSessionsGatewayError('remote_disabled', 'Remote attach is disabled.') }); }
      return socket;
    },

    async prompt(sessionId, text, clientMessageId) {
      activeSessionId = sessionId;
      const messageID = clientMessageId ?? `web-${crypto.randomUUID()}`;
      clientMessageIds.set(sessionId, messageID);
      await call('POST', `/mobile-gateway/opencode/session/${encodeURIComponent(sessionId)}/prompt_async`, {
        messageID, parts: [{ type: 'text', text }],
      }, projectHeaders(sessionId));
      return { clientMessageId: messageID };
    },

    async cancel(sessionId) {
      await call('POST', `/mobile-gateway/opencode/session/${encodeURIComponent(sessionId)}/abort`, undefined, projectHeaders(sessionId));
    },

    async replyPermission(permissionId, reply) {
      await call('POST', `/mobile-gateway/opencode/permission/${encodeURIComponent(permissionId)}/reply`, { reply }, projectHeaders(activeSessionId));
    },

    async replyQuestion(questionId, answers) {
      await call('POST', `/mobile-gateway/opencode/question/${encodeURIComponent(questionId)}/reply`, { answers }, projectHeaders(activeSessionId));
    },

    create: () => unsupported('create'),
    hardDelete: () => unsupported('hardDelete'),
    createWorktree: () => unsupported('createWorktree'),
    updateProfile: () => unsupported('updateProfile'),
    browseFiles: () => unsupported('browseFiles'),
  };
}
