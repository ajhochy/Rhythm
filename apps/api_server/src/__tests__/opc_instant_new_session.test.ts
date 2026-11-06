/**
 * OPC-#710 — Instant new session (one-click create + auto-title)
 *
 * c2: bridge session.updated handler -> updateName + broadcastSessionUpdated
 * c4(server): createSession accepts empty name
 *
 * Wires the REAL bridge._relayEvent through a real DB + real session-map.
 * The event source uses the real SDK shape (EventSessionUpdated); unrelated
 * connect-time recovery uses empty fixture responses and never a real transport.
 *
 * Run with:
 *   cd apps/api_server && npx vitest run src/__tests__/opc_instant_new_session.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { OpencodeClientService } from '../services/opencode_client_service';
import { AgentSessionMessagesRepository } from '../repositories/agent_session_messages_repository';
import { logger } from '../utils/logger';

// ---------------------------------------------------------------------------
// Hoisted shared state
// ---------------------------------------------------------------------------
const {
  broadcasts,
  sessionUpdatedCalls,
  service,
  sessionMap,
} = vi.hoisted(() => {
  return {
    broadcasts: [] as Array<Record<string, unknown>>,
    sessionUpdatedCalls: [] as unknown[],
    service: { ref: null as unknown as OpencodeClientService },
    sessionMap: new Map<string, string>(),
  };
});

vi.mock('../services/ws_gateway', () => ({
  broadcast: (msg: Record<string, unknown>) => {
    broadcasts.push(msg);
  },
  broadcastSessionUpdated: (s: unknown) => {
    sessionUpdatedCalls.push(s);
  },
  broadcastSessionRemoved: vi.fn(),
}));

vi.mock('../services/opencode_engine', () => ({
  get opencodeClient() {
    return service.ref;
  },
  opencodeSessionMap: sessionMap,
}));

import { streamBridge } from '../services/opencode_stream_bridge';
import type { Event } from '@opencode-ai/sdk';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function streamOf(events: Event[]): { stream: AsyncIterable<Event> } {
  async function* gen() {
    for (const e of events) {
      yield e;
    }
  }
  return { stream: gen() };
}

function injectClient(svc: OpencodeClientService, client: unknown) {
  (svc as unknown as Record<string, unknown>)['status'] = 'ready';
  (svc as unknown as Record<string, unknown>)['client'] = client;
}

/** These suites exercise real event parsing, not connect-time recovery.
 * A v1 SDK event double does not intercept these raw-fetch/v2 side channels. */
function inertRecoveryTransport(svc: OpencodeClientService) {
  return {
    questions: vi.spyOn(svc, 'listQuestions').mockResolvedValue([]),
    permissions: vi.spyOn(svc, 'listPermissions').mockResolvedValue([]),
    statuses: vi.spyOn(svc, 'getSessionStatuses').mockResolvedValue({}),
    // Seal the unused global path as well; the assertions still require the
    // REAL per-directory subscribeToEvents service and real bridge handlers.
    global: vi.spyOn(svc, 'subscribeToGlobalEvents').mockResolvedValue(null),
  };
}

/** Let the fire-and-forget _listen loop drain the async generator. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

const CWD = '/Users/test/project';

describe('OPC-#710 — instant new session / auto-title', () => {
  let repo: AgentSessionsRepository;
  let db: Database.Database;
  let previousDb: Database.Database | null;
  let recovery: ReturnType<typeof inertRecoveryTransport>;

  beforeEach(() => {
    // OCU-29 (#1070) — this suite drives the REAL per-directory event.subscribe
    // path with an injected fake SDK client; pin the fallback flag so
    // streamSession uses /event (not the new consolidated /global/event).
    vi.stubEnv('RHYTHM_SSE_GLOBAL', '0');
    broadcasts.length = 0;
    sessionUpdatedCalls.length = 0;
    sessionMap.clear();
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    previousDb = setDb(db);
    repo = new AgentSessionsRepository();
    service.ref = new OpencodeClientService();
    recovery = inertRecoveryTransport(service.ref);
    streamBridge.dispose();
  });

  afterEach(async () => {
    // Abort/clear the real bridge's poll before draining finite fixture streams
    // and restoring methods; no recovery callback may outlive this DB.
    streamBridge.dispose();
    await flush();
    try {
      expect(recovery.global, 'legacy event fixture unexpectedly selected global transport').not.toHaveBeenCalled();
    } finally {
      setDb(previousDb);
      db.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  // c2: bridge session.updated -> updateName + broadcast
  it('c2a: session.updated with a non-empty title persists the name and broadcasts SessionUpdatedMessage', async () => {
    // Create a session with an empty name (as instant-create would produce).
    const session = repo.insert({
      agentKind: 'claude-code',
      taskId: null,
      taskTitle: null,
      cwd: CWD,
      name: '',
    });
    sessionMap.set(session.id, 'sdkSession1');

    const fakeClient = {
      event: {
        subscribe: () =>
          Promise.resolve(
            streamOf([
              {
                type: 'session.updated',
                properties: {
                  info: {
                    id: 'sdkSession1',
                    projectID: 'proj1',
                    directory: CWD,
                    title: 'My Auto Title',
                    version: '1',
                    time: { created: Date.now(), updated: Date.now() },
                  },
                },
              } as unknown as Event,
            ]),
          ),
      },
    };
    injectClient(service.ref, fakeClient);

    await streamBridge.streamSession(session.id, 'sdkSession1', CWD);
    await flush();

    // The session name should be updated in the DB.
    const updated = repo.findById(session.id);
    expect(updated?.name, 'name was not updated in the DB').toBe('My Auto Title');

    // broadcastSessionUpdated should have been called with the updated session.
    expect(sessionUpdatedCalls.length, 'broadcastSessionUpdated not called').toBeGreaterThan(0);
    const broadcastedSession = sessionUpdatedCalls[sessionUpdatedCalls.length - 1] as { name: string; id: string };
    expect(broadcastedSession.name).toBe('My Auto Title');
    expect(broadcastedSession.id).toBe(session.id);
  });

  it('c2b: session.updated with empty title does NOT update the name (preserves existing)', async () => {
    const session = repo.insert({
      agentKind: 'claude-code',
      taskId: null,
      taskTitle: null,
      cwd: CWD,
      name: 'Existing Name',
    });
    sessionMap.set(session.id, 'sdkSession2');

    const fakeClient = {
      event: {
        subscribe: () =>
          Promise.resolve(
            streamOf([
              {
                type: 'session.updated',
                properties: {
                  info: {
                    id: 'sdkSession2',
                    projectID: 'proj1',
                    directory: CWD,
                    title: '',
                    version: '1',
                    time: { created: Date.now(), updated: Date.now() },
                  },
                },
              } as unknown as Event,
            ]),
          ),
      },
    };
    injectClient(service.ref, fakeClient);

    await streamBridge.streamSession(session.id, 'sdkSession2', CWD);
    await flush();

    // The session name should be unchanged when title is empty.
    const notUpdated = repo.findById(session.id);
    expect(notUpdated?.name).toBe('Existing Name');
  });

  // c4(server): createSession accepts empty name
  it('c4(server): repo.insert accepts empty name without error', () => {
    const session = repo.insert({
      agentKind: 'claude-code',
      taskId: null,
      taskTitle: null,
      cwd: CWD,
      name: '',
    });
    expect(session.id).toBeTruthy();
    expect(session.name).toBe('');
  });

  // ── Auto-naming regression: blank title made the engine skip auto-titling ──

  function updatedStream(sdkId: string, title: string) {
    return {
      event: {
        subscribe: () =>
          Promise.resolve(
            streamOf([
              {
                type: 'session.updated',
                properties: {
                  info: { id: sdkId, projectID: 'p', directory: CWD, title, version: '1', time: { created: 1, updated: 1 } },
                },
              } as unknown as Event,
            ]),
          ),
      },
    };
  }

  it('createSession omits a blank/placeholder title so the engine assigns its auto-titleable default', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    injectClient(service.ref, {
      session: {
        create: (opts: { body: Record<string, unknown> }) => {
          bodies.push(opts.body);
          return Promise.resolve({ data: { id: `ses_${bodies.length}` } });
        },
      },
    });
    await service.ref.createSession('', CWD);
    await service.ref.createSession('Untitled chat', CWD);
    await service.ref.createSession('  My chosen name  ', CWD);
    expect('title' in bodies[0]).toBe(false);
    expect('title' in bodies[1]).toBe(false);
    expect(bodies[2].title).toBe('My chosen name');
  });

  it('engine default "New session - <iso>" title is not adopted as the session name', async () => {
    const session = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: '' });
    sessionMap.set(session.id, 'sdkDefault');
    injectClient(service.ref, updatedStream('sdkDefault', 'New session - 2026-09-28T12:00:00.000Z'));
    await streamBridge.streamSession(session.id, 'sdkDefault', CWD);
    await flush();
    expect(repo.findById(session.id)?.name).toBe('');
  });

  it('a placeholder name ("Untitled chat") is replaced by the engine title', async () => {
    const session = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: 'Untitled chat' });
    sessionMap.set(session.id, 'sdkPlaceholder');
    injectClient(service.ref, updatedStream('sdkPlaceholder', 'Plan the Sunday set'));
    await streamBridge.streamSession(session.id, 'sdkPlaceholder', CWD);
    await flush();
    expect(repo.findById(session.id)?.name).toBe('Plan the Sunday set');
  });

  it('a user-chosen name is never overwritten by a later engine title', async () => {
    const session = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: 'My renamed chat' });
    sessionMap.set(session.id, 'sdkRenamed');
    injectClient(service.ref, updatedStream('sdkRenamed', 'Engine generated title'));
    await streamBridge.streamSession(session.id, 'sdkRenamed', CWD);
    await flush();
    expect(repo.findById(session.id)?.name).toBe('My renamed chat');
  });

  it('warns (once) when a session is still untitled after its second turn', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const session = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: '' });
    const named = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: 'Has a name' });
    const bridge = streamBridge as unknown as { _warnIfStillUntitled(id: string): void };
    // First idle: the engine's background title may still be in flight — no warning yet.
    bridge._warnIfStillUntitled(session.id);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(session.id))).toBe(false);
    // Second idle: still untitled → the namer failed → warn (once).
    bridge._warnIfStillUntitled(session.id);
    bridge._warnIfStillUntitled(session.id);
    bridge._warnIfStillUntitled(named.id);
    bridge._warnIfStillUntitled(named.id);
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages.filter((m) => m.includes(session.id) && m.includes('still untitled'))).toHaveLength(1);
    expect(messages.some((m) => m.includes(named.id))).toBe(false);
    warn.mockRestore();
  });

  it('exposes firstPrompt (first line of the first user prompt) only while the session is untitled', () => {
    const msgs = new AgentSessionMessagesRepository();
    const untitled = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: '' });
    msgs.append(untitled.id, 'input', 'x', '  give me repo state in plain language.\nsecond line');
    msgs.append(untitled.id, 'input', 'x', 'a later prompt');
    expect(repo.findById(untitled.id)?.firstPrompt).toBe('give me repo state in plain language.');
    const named = repo.insert({ agentKind: 'claude-code', taskId: null, taskTitle: null, cwd: CWD, name: 'Named' });
    msgs.append(named.id, 'input', 'x', 'hello');
    expect(repo.findById(named.id)?.firstPrompt).toBeNull();
  });
});
