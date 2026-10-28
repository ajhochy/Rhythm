/**
 * Contract tests for OPC-M1-1: Typed SDK wrappers replace duck-typing.
 *
 * RED-FIRST: these tests must fail on the unmodified codebase because
 * - the wrapper methods (getSessionDiff, respondToPermission, dispatchCommand,
 *   listMessages, getTodo, revertSession, unrevertSession, summarizeSession,
 *   forkSession, listChildren, listMcp, connectMcp, disconnectMcp) do not yet
 *   exist on OpencodeClientService.
 * - diffSession duck-typing still present in agent_sessions_controller.
 *
 * Contract file: docs/ai/contracts/issue-685.json
 */

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { OpencodeClientService } from '../services/opencode_client_service';
import { logger } from '../utils/logger';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// History-bearing SDK wrappers must receive a real empty local ledger.  The
// production boundary intentionally treats an unavailable ledger as unsafe,
// so these ordinary-wrapper fixtures cannot rely on a missing test database.
let boundaryDb: Database.Database | null = null;
let previousDb: Database.Database | null = null;
// connectMcp reads the MCP OAuth store: point it at a private empty file, never the real one.
const previousMcpAuthFile = process.env.MCP_AUTH_FILE;
const mcpAuthFile = join(mkdtempSync(join(tmpdir(), 'opc-wrappers-mcp-auth-')), 'mcp-auth.json');

beforeAll(() => {
  process.env.MCP_AUTH_FILE = mcpAuthFile;
  boundaryDb = new Database(':memory:');
  boundaryDb.pragma('foreign_keys = ON');
  runMigrations(boundaryDb);
  previousDb = setDb(boundaryDb);
});

afterAll(() => {
  if (previousMcpAuthFile === undefined) delete process.env.MCP_AUTH_FILE;
  else process.env.MCP_AUTH_FILE = previousMcpAuthFile;
  setDb(previousDb);
  if (boundaryDb?.open) boundaryDb.close();
  boundaryDb = null;
  previousDb = null;
});

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a minimal SDK client object that mirrors the v1.14.49 structure:
 * client.session is a class instance with method properties.
 * client.postSessionIdPermissionsPermissionId is on the top-level client.
 * client.mcp is a class instance with status/connect/disconnect methods.
 */
function makeRealSdkClient() {
  const session = {
    diff: vi.fn(),
    command: vi.fn(),
    revert: vi.fn(),
    unrevert: vi.fn(),
    summarize: vi.fn(),
    todo: vi.fn(),
    fork: vi.fn(),
    children: vi.fn(),
    messages: vi.fn(),
    list: vi.fn(),
    create: vi.fn(),
    prompt: vi.fn(),
    promptAsync: vi.fn(),
    status: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
    abort: vi.fn(),
  };
  const mcp = {
    status: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    auth: { start: vi.fn() },
  };
  const client = {
    session,
    mcp,
    postSessionIdPermissionsPermissionId: vi.fn(),
    config: { providers: vi.fn() },
    provider: {
      list: vi.fn(),
      auth: vi.fn(),
      oauth: { authorize: vi.fn(), callback: vi.fn() },
    },
    auth: { set: vi.fn() },
    event: { subscribe: vi.fn() },
    command: { list: vi.fn() },
  };
  return client;
}

/** Inject a pre-built SDK client into OpencodeClientService private fields. */
function injectClient(
  svc: OpencodeClientService,
  client: ReturnType<typeof makeRealSdkClient>,
) {
  // Access private fields for test injection
  (svc as unknown as Record<string, unknown>)['status'] = 'ready';
  (svc as unknown as Record<string, unknown>)['client'] = client;
}

async function withCoordinatorDatabaseMode<T>(
  dbClient: 'sqlite' | 'postgres',
  run: () => Promise<T>,
): Promise<T> {
  const mutableEnv = env as { dbClient: 'sqlite' | 'postgres'; workstreamsEnabled: boolean };
  const previousDbClient = mutableEnv.dbClient;
  const previousWorkstreamsEnabled = mutableEnv.workstreamsEnabled;
  mutableEnv.dbClient = dbClient;
  // The history guard must not use this flag as a route bypass. Keeping it off
  // exercises the ordinary path exactly as hosted deployments do.
  mutableEnv.workstreamsEnabled = false;
  try {
    return await run();
  } finally {
    mutableEnv.dbClient = previousDbClient;
    mutableEnv.workstreamsEnabled = previousWorkstreamsEnabled;
  }
}

// ── issue-685-c1: no duck-typing patterns remain ──────────────────────────────

describe('issue-685-c1: no duck-typing patterns remain in SDK integration code', () => {
  it('zero diffSession references in agent_sessions_controller.ts', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const controllerPath = join(
      __dirname,
      '../controllers/agent_sessions_controller.ts',
    );
    const source = readFileSync(controllerPath, 'utf8');
    expect(source).not.toMatch(/diffSession/);
  });

  it('ZERO `as unknown as` occurrences anywhere in opencode_client_service.ts (whole-file, no allowlist)', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const svcPath = join(__dirname, '../services/opencode_client_service.ts');
    const source = readFileSync(svcPath, 'utf8');
    // Count every occurrence — allowlist is intentionally empty.
    // The d.ts envelope types make these casts unnecessary; any re-introduction
    // is a regression of the bug class issue #685 was filed to kill.
    const matches = source.match(/as unknown as/g);
    expect(matches).toBeNull();
  });

  it('zero `as unknown as` casts on SDK objects in opencode_client_service.ts that target session sub-objects', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const svcPath = join(__dirname, '../services/opencode_client_service.ts');
    const source = readFileSync(svcPath, 'utf8');
    // The forbidden pattern: casting client.session (or a named sub-property)
    // to unknown in order to probe for duck-typed methods.
    // Pattern: `(this.client.session as unknown as` or `sessionClient['permission']`
    expect(source).not.toMatch(/sessionClient\s*\[\s*['"]permission['"]\s*\]/);
    expect(source).not.toMatch(/as unknown as\s*\{\s*respond\?/);
  });

  it('getDiff in agent_sessions_controller.ts calls getSessionDiff (not diffSession)', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const source = readFileSync(
      join(__dirname, '../controllers/agent_sessions_controller.ts'),
      'utf8',
    );
    // Must use the typed wrapper
    expect(source).toMatch(/getSessionDiff/);
  });
});

// ── issue-685-c2: getSessionDiff ─────────────────────────────────────────────

describe('issue-685-c2: getSessionDiff invokes SDK method with correct arguments and returns payload', () => {
  let svc: OpencodeClientService;
  let sdkClient: ReturnType<typeof makeRealSdkClient>;

  beforeEach(() => {
    svc = new OpencodeClientService();
    sdkClient = makeRealSdkClient();
    injectClient(svc, sdkClient);
  });

  it('calls session.diff with path: { id: sdkId } and returns data array', async () => {
    const expectedDiffs = [
      { file: 'README.md', before: 'old', after: 'new', additions: 1, deletions: 0 },
    ];
    sdkClient.session.diff.mockResolvedValue({ data: expectedDiffs });

    const result = await svc.getSessionDiff('sdk-session-abc');

    expect(sdkClient.session.diff).toHaveBeenCalledTimes(1);
    const call = sdkClient.session.diff.mock.calls[0]![0] as { path: { id: string } };
    expect(call.path.id).toBe('sdk-session-abc');
    expect(result).toEqual(expectedDiffs);
  });

  it('returns empty array when SDK returns data: null (no diffs — success with empty payload)', async () => {
    sdkClient.session.diff.mockResolvedValue({ data: null });
    const result = await svc.getSessionDiff('sdk-session-xyz');
    expect(result).toEqual([]);
  });

  it('THROWS (does not return []) when SDK returns an error envelope', async () => {
    // This is the key regression guard: a silent return of [] was the bug.
    sdkClient.session.diff.mockResolvedValue({ error: { message: 'session not found' } });
    await expect(svc.getSessionDiff('sdk-session-err-envelope')).rejects.toThrow();
  });

  it('THROWS (does not return []) when SDK rejects with an exception', async () => {
    sdkClient.session.diff.mockRejectedValue(new Error('Network error'));
    await expect(svc.getSessionDiff('sdk-session-err-throw')).rejects.toThrow('Network error');
  });
});

// ── issue-685-c3: respondToPermission ────────────────────────────────────────

describe('issue-685-c3: respondToPermission throws descriptive error when SDK method missing', () => {
  let svc: OpencodeClientService;
  let sdkClient: ReturnType<typeof makeRealSdkClient>;

  beforeEach(() => {
    svc = new OpencodeClientService();
    sdkClient = makeRealSdkClient();
    injectClient(svc, sdkClient);
  });

  it('calls postSessionIdPermissionsPermissionId with correct shape', async () => {
    sdkClient.postSessionIdPermissionsPermissionId.mockResolvedValue({ data: true });

    await svc.respondToPermission('sdk-id-1', 'perm-id-1', 'once');

    expect(sdkClient.postSessionIdPermissionsPermissionId).toHaveBeenCalledTimes(1);
    const call = sdkClient.postSessionIdPermissionsPermissionId.mock
      .calls[0]![0] as {
      path: { id: string; permissionID: string };
      body: { response: string };
    };
    expect(call.path.id).toBe('sdk-id-1');
    expect(call.path.permissionID).toBe('perm-id-1');
    expect(call.body.response).toBe('once');
  });

  it('passes the directory query when given (opencode scopes permissions per dir)', async () => {
    sdkClient.postSessionIdPermissionsPermissionId.mockResolvedValue({ data: true });
    await svc.respondToPermission('sdk-id-d', 'perm-d', 'once', '/Users/me/proj');
    const call = sdkClient.postSessionIdPermissionsPermissionId.mock
      .calls[0]![0] as { query?: { directory?: string } };
    // Without directory the response doesn't reach the right session and the
    // gated tool hangs even after Allow.
    expect(call.query?.directory).toBe('/Users/me/proj');
  });

  it('passes feedback/decision variants correctly', async () => {
    sdkClient.postSessionIdPermissionsPermissionId.mockResolvedValue({ data: true });

    await svc.respondToPermission('sdk-id-2', 'perm-id-2', 'always');

    const call = sdkClient.postSessionIdPermissionsPermissionId.mock
      .calls[0]![0] as { body: { response: string } };
    expect(call.body.response).toBe('always');
  });

  it('THROWS a descriptive error containing the method name when method is missing', async () => {
    // Remove the permission method from the client
    const clientWithoutPermission = {
      ...sdkClient,
      postSessionIdPermissionsPermissionId: undefined as unknown,
    };
    injectClient(svc, clientWithoutPermission as ReturnType<typeof makeRealSdkClient>);

    await expect(
      svc.respondToPermission('sdk-id-3', 'perm-id-3', 'once'),
    ).rejects.toThrow(/postSessionIdPermissionsPermissionId/);
  });
});

// ── issue-685-c4: dispatchCommand ─────────────────────────────────────────────

describe('issue-685-c4: dispatchCommand invokes SDK with command and args', () => {
  let svc: OpencodeClientService;
  let sdkClient: ReturnType<typeof makeRealSdkClient>;

  beforeEach(() => {
    svc = new OpencodeClientService();
    sdkClient = makeRealSdkClient();
    injectClient(svc, sdkClient);
  });

  it('calls session.command with path.id and body.{command, arguments}', async () => {
    const expectedResponse = {
      data: { info: { id: 'msg-1', sessionID: 'sdk-1', role: 'assistant' }, parts: [] },
    };
    sdkClient.session.command.mockResolvedValue(expectedResponse);

    await svc.dispatchCommand('sdk-id-cmd', '/help', '--verbose');

    expect(sdkClient.session.command).toHaveBeenCalledTimes(1);
    const call = sdkClient.session.command.mock.calls[0]![0] as {
      path: { id: string };
      body: { command: string; arguments: string };
    };
    expect(call.path.id).toBe('sdk-id-cmd');
    expect(call.body.command).toBe('/help');
    expect(call.body.arguments).toBe('--verbose');
  });

  it('cmd-routing: forwards session directory, agent and model to session.command', async () => {
    sdkClient.session.command.mockResolvedValue({ data: { info: {}, parts: [] } });

    await svc.dispatchCommand('sdk-id-cmd', 'review', 'HEAD', {
      directory: '/work/session-cwd', agent: 'plan', model: 'openai/gpt-6-luna',
    });

    expect(sdkClient.session.command).toHaveBeenCalledWith({
      path: { id: 'sdk-id-cmd' },
      body: { command: 'review', arguments: 'HEAD', agent: 'plan', model: 'openai/gpt-6-luna' },
      query: { directory: '/work/session-cwd' },
    });
  });
});

describe('R3 ordinary PostgreSQL history-operation compatibility', () => {
  it('continues to forward a never-managed SQLite prompt after a readable empty-ledger lookup', async () => {
    const svc = new OpencodeClientService();
    const sdkClient = makeRealSdkClient();
    sdkClient.session.prompt.mockResolvedValue({
      data: { info: { id: 'sqlite-ordinary' }, parts: [] },
    });
    injectClient(svc, sdkClient);

    await withCoordinatorDatabaseMode('sqlite', async () => {
      await expect(svc.prompt('ordinary-sqlite', 'hello')).resolves.toMatchObject({
        info: { id: 'sqlite-ordinary' },
      });
    });

    expect(sdkClient.session.prompt).toHaveBeenCalledOnce();
  });

  it('forwards ordinary PostgreSQL prompt and history operations with coordinator off without a local-ledger classification', async () => {
    const svc = new OpencodeClientService();
    const sdkClient = makeRealSdkClient();
    sdkClient.session.prompt.mockResolvedValue({
      data: { info: { id: 'postgres-prompt' }, parts: [] },
    });
    sdkClient.session.promptAsync.mockResolvedValue({ data: {} });
    sdkClient.session.command.mockResolvedValue({
      data: { info: { id: 'postgres-command' }, parts: [] },
    });
    sdkClient.session.summarize.mockResolvedValue({ data: true });
    sdkClient.session.fork.mockResolvedValue({ data: { id: 'postgres-fork' } });
    injectClient(svc, sdkClient);
    (svc as unknown as { server: { url: string; close(): void } }).server = {
      url: 'http://engine.test',
      close() {},
    };
    const upstream = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', upstream);

    try {
      await withCoordinatorDatabaseMode('postgres', async () => {
        await expect(svc.prompt('ordinary-postgres', 'hello')).resolves.toMatchObject({
          info: { id: 'postgres-prompt' },
        });
        await expect(svc.promptAsync('ordinary-postgres', 'hello')).resolves.toBe(true);
        await expect(svc.dispatchCommand('ordinary-postgres', '/help', '')).resolves.toMatchObject({
          info: { id: 'postgres-command' },
        });
        await expect(svc.summarizeSession('ordinary-postgres', {
          providerID: 'provider', modelID: 'model',
        })).resolves.toBe(true);
        await expect(svc.forkSession('ordinary-postgres')).resolves.toMatchObject({
          id: 'postgres-fork',
        });
        await expect(svc.sessionInit('ordinary-postgres', {
          providerID: 'provider', modelID: 'model', messageID: 'message-1',
        })).resolves.toBe(true);
        await expect(svc.sessionShell('ordinary-postgres', 'pwd', 'build')).resolves.toEqual({ ok: true });
      });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(sdkClient.session.prompt).toHaveBeenCalledOnce();
    expect(sdkClient.session.promptAsync).toHaveBeenCalledOnce();
    expect(sdkClient.session.command).toHaveBeenCalledOnce();
    expect(sdkClient.session.summarize).toHaveBeenCalledOnce();
    expect(sdkClient.session.fork).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});

// ── issue-685-c5: wrappers reject before SDK initialization ───────────────────

describe('issue-685-c5: wrappers reject before SDK initialization with engine-not-ready error', () => {
  let svc: OpencodeClientService;

  beforeEach(() => {
    svc = new OpencodeClientService();
    // Deliberately NOT calling injectClient — service stays uninitialized
  });

  it('getSessionDiff rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.getSessionDiff('sdk-id')).rejects.toThrow();
  });

  it('respondToPermission rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.respondToPermission('sdk-id', 'perm-id', 'once')).rejects.toThrow();
  });

  it('dispatchCommand rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.dispatchCommand('sdk-id', '/help', '')).rejects.toThrow();
  });

  it('listMessages rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.listMessages('sdk-id')).rejects.toThrow();
  });

  it('getTodo rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.getTodo('sdk-id')).rejects.toThrow();
  });

  it('revertSession rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.revertSession('sdk-id')).rejects.toThrow();
  });

  it('unrevertSession rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.unrevertSession('sdk-id')).rejects.toThrow();
  });

  it('summarizeSession rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(
      svc.summarizeSession('sdk-id', {
        providerID: 'anthropic',
        modelID: 'claude-x',
      }),
    ).rejects.toThrow();
  });

  it('forkSession rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.forkSession('sdk-id')).rejects.toThrow();
  });

  it('listChildren rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.listChildren('sdk-id')).rejects.toThrow();
  });

  it('listMcp rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.listMcp()).rejects.toThrow();
  });

  it('connectMcp rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.connectMcp('my-server')).rejects.toThrow();
  });

  it('disconnectMcp rejects with engine-not-ready AppError when uninitialized', async () => {
    await expect(svc.disconnectMcp('my-server')).rejects.toThrow();
  });

  it('error message contains "engine not ready" or "not initialized"', async () => {
    try {
      await svc.getSessionDiff('sdk-id');
      expect.fail('should have thrown');
    } catch (err) {
      expect(String(err)).toMatch(/not (ready|initialized)|engine/i);
    }
  });
});

// ── Additional wrappers: listMessages, getTodo, revertSession, etc. ────────────

describe('wrapper method shapes (M3/M4 readiness)', () => {
  let svc: OpencodeClientService;
  let sdkClient: ReturnType<typeof makeRealSdkClient>;

  beforeEach(() => {
    svc = new OpencodeClientService();
    sdkClient = makeRealSdkClient();
    injectClient(svc, sdkClient);
  });

  it('listMessages calls session.messages with path.id', async () => {
    sdkClient.session.messages.mockResolvedValue({ data: [] });
    await svc.listMessages('sdk-msg-id');
    expect(sdkClient.session.messages).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: 'sdk-msg-id' } }),
    );
  });

  it('R2: listMessagesPage forwards the engine cursor and exposes its explicit completion cursor', async () => {
    sdkClient.session.messages.mockResolvedValue({
      data: [{ info: { id: 'assistant-page-one' }, parts: [] }],
      response: new Response(null, { headers: { 'x-next-cursor': 'before-page-two' } }),
    });

    const page = await svc.listMessagesPage('sdk-msg-id', '/safe/project', {
      limit: 100,
      before: 'before-page-one',
      caller: 'persistent_workstream_coordinator',
    });

    expect(sdkClient.session.messages).toHaveBeenCalledWith(expect.objectContaining({
      path: { id: 'sdk-msg-id' },
      query: { directory: '/safe/project', limit: 100, before: 'before-page-one' },
    }));
    expect(page).toMatchObject({
      messages: [{ info: { id: 'assistant-page-one' } }],
      nextCursor: 'before-page-two',
    });
  });

  it('1503-A-transcript-fetch-instrumentation:1 warns once for a slow transcript fetch without logging message content', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    sdkClient.session.messages.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return {
        data: [{ info: { id: 'message-1' }, parts: [{ type: 'text', text: 'SECRET-CONTENT' }] }],
      };
    });

    await svc.listMessages('sdk-slow', undefined, { caller: 'issue-1503-test' });

    expect(warn).toHaveBeenCalledOnce();
    const line = warn.mock.calls[0]!.join(' ');
    expect(line).toMatch(/issue-1503-test/);
    expect(line).toMatch(/messages=1/);
    expect(line).toMatch(/elapsedMs=\d+/);
    expect(line).not.toContain('SECRET-CONTENT');
    warn.mockRestore();
  });

  it('1503-A-transcript-fetch-instrumentation:2 stays quiet below the env-overridden threshold', async () => {
    process.env.RHYTHM_TRANSCRIPT_FETCH_WARN_MS = '500';
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    warn.mockClear();
    sdkClient.session.messages.mockResolvedValue({ data: [] });
    try {
      await svc.listMessages('sdk-fast', undefined, { caller: 'issue-1503-fast-test' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      delete process.env.RHYTHM_TRANSCRIPT_FETCH_WARN_MS;
    }
  });

  it('1503-A-transcript-fetch-instrumentation:3 preserves AppError on an SDK error envelope', async () => {
    sdkClient.session.messages.mockResolvedValue({ error: { message: 'session missing' } });
    await expect(
      svc.listMessages('sdk-error', undefined, { caller: 'issue-1503-error-test' }),
    ).rejects.toMatchObject({ statusCode: 502, code: 'SDK_ERROR' });
  });

  it('getTodo calls session.todo with path.id', async () => {
    sdkClient.session.todo.mockResolvedValue({ data: [] });
    await svc.getTodo('sdk-todo-id');
    expect(sdkClient.session.todo).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: 'sdk-todo-id' } }),
    );
  });

  it('revertSession calls session.revert with path.id and optional messageId', async () => {
    sdkClient.session.revert.mockResolvedValue({ data: { id: 'sdk-revert-id' } });
    await svc.revertSession('sdk-revert-id', 'msg-111');
    expect(sdkClient.session.revert).toHaveBeenCalledTimes(1);
    const call = sdkClient.session.revert.mock.calls[0]![0] as {
      path: { id: string };
      body: { messageID: string };
    };
    expect(call.path.id).toBe('sdk-revert-id');
    expect(call.body.messageID).toBe('msg-111');
  });

  it('unrevertSession calls session.unrevert with path.id', async () => {
    sdkClient.session.unrevert.mockResolvedValue({ data: { id: 'sdk-unrevert-id' } });
    await svc.unrevertSession('sdk-unrevert-id');
    expect(sdkClient.session.unrevert).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: 'sdk-unrevert-id' } }),
    );
  });

  it('summarizeSession calls session.summarize with path.id AND the model body (OPC-M3-3)', async () => {
    sdkClient.session.summarize.mockResolvedValue({ data: true });
    await svc.summarizeSession('sdk-sum-id', {
      providerID: 'anthropic',
      modelID: 'claude-x',
    });
    expect(sdkClient.session.summarize).toHaveBeenCalledTimes(1);
    const call = sdkClient.session.summarize.mock.calls[0]![0] as {
      path: { id: string };
      body: { providerID: string; modelID: string };
    };
    expect(call.path.id).toBe('sdk-sum-id');
    // session.summarize REQUIRES the model body — omitting it errored with
    // "expected string, received undefined" at runtime.
    expect(call.body).toEqual({ providerID: 'anthropic', modelID: 'claude-x' });
  });

  it('forkSession calls session.fork with path.id and optional messageID', async () => {
    sdkClient.session.fork.mockResolvedValue({ data: { id: 'forked-session' } });
    await svc.forkSession('sdk-fork-id', 'msg-fork-1');
    const call = sdkClient.session.fork.mock.calls[0]![0] as {
      path: { id: string };
      body: { messageID: string };
    };
    expect(call.path.id).toBe('sdk-fork-id');
    expect(call.body.messageID).toBe('msg-fork-1');
  });

  it('listChildren calls session.children with path.id', async () => {
    sdkClient.session.children.mockResolvedValue({ data: [] });
    await svc.listChildren('sdk-parent-id');
    expect(sdkClient.session.children).toHaveBeenCalledWith(
      expect.objectContaining({ path: { id: 'sdk-parent-id' } }),
    );
  });

  it('listMcp forwards an intended directory to mcp.status and returns the data map', async () => {
    const mcpMap = { 'my-server': { type: 'connected', id: 'my-server' } };
    sdkClient.mcp.status.mockResolvedValue({ data: mcpMap });
    const result = await svc.listMcp('/tmp/rhythm-scoped-project');
    expect(sdkClient.mcp.status).toHaveBeenCalledWith({ query: { directory: '/tmp/rhythm-scoped-project' } });
    expect(result).toEqual(mcpMap);
  });

  it('connectMcp asks auth.start FIRST and surfaces the OAuth url even when connect reports true', async () => {
    // The bug: OAuth servers (canva/notion) report connect:true while still
    // needing sign-in. auth.start returns the consent URL — it must WIN, and
    // connect must not be reached when a URL is present.
    sdkClient.mcp.connect.mockResolvedValue({ data: true });
    sdkClient.mcp.auth.start.mockResolvedValue({
      data: { authorizationUrl: 'https://provider/oauth?x' },
    });
    const result = await svc.connectMcp('canva');
    expect(sdkClient.mcp.auth.start).toHaveBeenCalledWith(
      expect.objectContaining({ path: { name: 'canva' } }),
    );
    expect(result).toEqual({
      connected: false,
      authorizationUrl: 'https://provider/oauth?x',
    });
    // URL won — plain connect is not needed.
    expect(sdkClient.mcp.connect).not.toHaveBeenCalled();
  });

  it('connectMcp returns connected:true with no url for a no-OAuth server (auth.start empty, connect → true)', async () => {
    // No-OAuth server: auth.start yields no authorizationUrl, so we fall
    // through to a plain connect, which reports connected.
    sdkClient.mcp.auth.start.mockResolvedValue({ data: {} });
    sdkClient.mcp.connect.mockResolvedValue({ data: true });
    sdkClient.mcp.status.mockResolvedValue({ data: { 'local-server': { status: 'connected' } } });
    const result = await svc.connectMcp('local-server');
    expect(sdkClient.mcp.connect).toHaveBeenCalledWith(
      expect.objectContaining({ path: { name: 'local-server' } }),
    );
    expect(result).toEqual({ connected: true });
  });

  it('connectMcp tolerates auth.start throwing/erroring and falls back to connect', async () => {
    sdkClient.mcp.auth.start.mockResolvedValue({
      error: { code: 400, message: 'not an oauth server' },
    });
    sdkClient.mcp.connect.mockResolvedValue({ data: true });
    sdkClient.mcp.status.mockResolvedValue({ data: { 'local-server': { status: 'connected' } } });
    const result = await svc.connectMcp('local-server');
    expect(result).toEqual({ connected: true });
  });

  it('connectMcp reports connected:false with the real status when the engine acknowledges a server that stays failed', async () => {
    // Bug caught (packaged a0fe4c64b3): POST /mcp/:name/connect returned {ok:true} for a local
    // server whose process exits, while GET /opencode/mcp still reported it failed.
    sdkClient.mcp.auth.start.mockResolvedValue({ data: {} });
    sdkClient.mcp.connect.mockResolvedValue({ data: true });
    sdkClient.mcp.status.mockResolvedValue({ data: {
      'w2fail': { status: 'failed', error: 'MCP error -32000: Connection closed' },
      rhythm: { status: 'connected' },
    } });
    const result = await svc.connectMcp('w2fail');
    expect(result).toEqual({ connected: false, status: 'failed', error: 'MCP error -32000: Connection closed' });
    expect(sdkClient.mcp.status).toHaveBeenCalledTimes(1);
  });

  it('connectMcp connects a server that already holds a stored OAuth grant without starting a new engine flow', async () => {
    // Bug caught (packaged w3 restart): after a runtime restart the OAuth server is `configured` with its grant in
    // mcp-auth.json. auth.start-first made the engine connect a throwaway client on that grant and park its pending
    // OAuth transport, so the real connect answered "Authorization already pending" and the server stayed failed.
    writeFileSync(mcpAuthFile, JSON.stringify({ granted: { serverUrl: 'http://127.0.0.1:1/mcp', clientInfo: { clientId: 'c' },
      tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: 0, scope: '' } } }));
    let parked = false;
    sdkClient.mcp.auth.start.mockImplementation(async () => { parked = true; return { data: { authorizationUrl: '' } }; });
    sdkClient.mcp.connect.mockResolvedValue({ data: true });
    sdkClient.mcp.status.mockImplementation(async () => ({ data: {
      granted: parked ? { status: 'failed', error: 'Authorization already pending' } : { status: 'connected' } } }));
    try {
      expect(await svc.connectMcp('granted')).toEqual({ connected: true });
      expect(sdkClient.mcp.auth.start).not.toHaveBeenCalled();
    } finally {
      writeFileSync(mcpAuthFile, '{}');
    }
  });

  it('connectMcp reports connected:false when the acknowledged server is absent from the status map', async () => {
    sdkClient.mcp.auth.start.mockResolvedValue({ data: {} });
    sdkClient.mcp.connect.mockResolvedValue({ data: true });
    sdkClient.mcp.status.mockResolvedValue({ data: { rhythm: { status: 'connected' } } });
    expect(await svc.connectMcp('vanished')).toEqual({ connected: false, status: 'absent' });
  });

  it('connectMcp throws AppError(502) when connect errors and auth.start yields no url', async () => {
    sdkClient.mcp.auth.start.mockResolvedValue({ data: {} });
    sdkClient.mcp.connect.mockResolvedValue({ error: { code: 500 } });
    await expect(svc.connectMcp('broken-server')).rejects.toThrow();
  });

  it('disconnectMcp calls mcp.disconnect with path.name', async () => {
    sdkClient.mcp.disconnect.mockResolvedValue({ data: true });
    await svc.disconnectMcp('my-mcp-server');
    expect(sdkClient.mcp.disconnect).toHaveBeenCalledWith(
      expect.objectContaining({ path: { name: 'my-mcp-server' } }),
    );
  });
});

// ── issue-716: addMcp persists to opencode.json before calling the SDK ───────

describe('issue-716: addMcp persists new server to opencode.json before calling SDK', () => {
  let svc: OpencodeClientService;
  let sdkClient: ReturnType<typeof makeRealSdkClient> & { mcp: { add: ReturnType<typeof vi.fn> } };
  let reloadConfig: ReturnType<typeof vi.spyOn>;

  // opencodeConfigFile() prefers RHYTHM_OPENCODE_CONFIG_PATH, then XDG_CONFIG_HOME,
  // before the homedir these tests stub. GitHub's ubuntu runners export
  // XDG_CONFIG_HOME, so clear both or the write escapes tmpDir.
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.stubEnv('RHYTHM_OPENCODE_CONFIG_PATH', '');
    vi.stubEnv('XDG_CONFIG_HOME', '');
    svc = new OpencodeClientService();
    reloadConfig = vi.spyOn(svc, 'reloadConfig').mockResolvedValue(true);
    // Extend the fake client with the mcp.add method that addMcp needs.
    const base = makeRealSdkClient();
    sdkClient = {
      ...base,
      mcp: { ...base.mcp, add: vi.fn() },
    } as ReturnType<typeof makeRealSdkClient> & { mcp: { add: ReturnType<typeof vi.fn> } };
    injectClient(svc, sdkClient as unknown as ReturnType<typeof makeRealSdkClient>);
  });

  it('writes the new server to opencode.json and calls mcp.add with name+config', async () => {
    const updatedMap = { 'test-server': { status: 'connected' }, 'rhythm': { status: 'connected' } };
    sdkClient.mcp.add.mockResolvedValue({ data: updatedMap });

    // Use a temp dir so we don't touch the real config.
    const os = await import('os');
    const path = await import('path');
    const fs = await import('fs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-test-'));
    const configPath = path.join(tmpDir, 'opencode.json');

    // Stub homedir so the service writes to our tmpDir.
    const originalHomedir = os.homedir;
    // The service uses require('os').homedir(), so we patch the module cache.
    const osMod = require('os') as typeof import('os');
    const origHomedirFn = osMod.homedir;
    osMod.homedir = () => tmpDir;

    try {
      const config = { type: 'local' as const, command: ['npx', '-y', 'test-mcp'] };
      const result = await svc.addMcp('test-server', config);

      // The SDK was called with the right arguments.
      expect(sdkClient.mcp.add).toHaveBeenCalledOnce();
      const addCall = sdkClient.mcp.add.mock.calls[0]![0] as {
        body: { name: string; config: unknown };
      };
      expect(addCall.body.name).toBe('test-server');
      expect(addCall.body.config).toEqual(config);
      expect(reloadConfig).toHaveBeenCalledOnce();

      // opencode.json was written with the new server.
      const writtenPath = path.join(tmpDir, '.config', 'opencode', 'opencode.json');
      expect(fs.existsSync(writtenPath)).toBe(true);
      const written = JSON.parse(fs.readFileSync(writtenPath, 'utf8')) as Record<string, unknown>;
      const mcp = written.mcp as Record<string, unknown>;
      expect(mcp).toHaveProperty('test-server');
      expect((mcp['test-server'] as Record<string, unknown>).type).toBe('local');

      // The return value from the SDK is forwarded.
      expect(result).toEqual(updatedMap);
    } finally {
      osMod.homedir = origHomedirFn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves existing servers in opencode.json when adding a new one', async () => {
    sdkClient.mcp.add.mockResolvedValue({ data: { 'existing': { status: 'connected' }, 'new-server': { status: 'connected' } } });

    const os = await import('os');
    const path = await import('path');
    const fs = await import('fs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-test2-'));
    const configDir = path.join(tmpDir, '.config', 'opencode');
    fs.mkdirSync(configDir, { recursive: true });
    // Pre-write an existing config with one server already in it.
    const existingConfig = {
      mcp: {
        existing: { type: 'local', command: ['npx', 'existing-server'] },
      },
    };
    fs.writeFileSync(
      path.join(configDir, 'opencode.json'),
      JSON.stringify(existingConfig, null, 2),
    );

    const osMod = require('os') as typeof import('os');
    const origHomedirFn = osMod.homedir;
    osMod.homedir = () => tmpDir;

    try {
      await svc.addMcp('new-server', { type: 'local', command: ['npx', 'new-server'] });

      const written = JSON.parse(
        fs.readFileSync(path.join(configDir, 'opencode.json'), 'utf8'),
      ) as Record<string, unknown>;
      const mcp = written.mcp as Record<string, unknown>;
      // Both old and new entries must be present.
      expect(mcp).toHaveProperty('existing');
      expect(mcp).toHaveProperty('new-server');
    } finally {
      osMod.homedir = origHomedirFn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws AppError when SDK mcp.add returns an error envelope (after persisting)', async () => {
    sdkClient.mcp.add.mockResolvedValue({ error: { message: 'bad request' } });

    const os = await import('os');
    const path = await import('path');
    const fs = await import('fs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-test3-'));

    const osMod = require('os') as typeof import('os');
    const origHomedirFn = osMod.homedir;
    osMod.homedir = () => tmpDir;

    try {
      await expect(
        svc.addMcp('bad-server', { type: 'local', command: ['npx', 'bad'] }),
      ).rejects.toMatchObject({ statusCode: 502 });
    } finally {
      osMod.homedir = origHomedirFn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not report success when the engine config cache cannot be reloaded', async () => {
    sdkClient.mcp.add.mockResolvedValue({
      data: { 'test-server': { status: 'connected' } },
    });
    reloadConfig.mockResolvedValue(false);

    const os = await import('os');
    const fs = await import('fs');
    const path = await import('path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-test4-'));
    const osMod = require('os') as typeof import('os');
    const origHomedirFn = osMod.homedir;
    osMod.homedir = () => tmpDir;

    try {
      await expect(
        svc.addMcp('test-server', { type: 'local', command: ['npx', 'test'] }),
      ).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('config cache could not be reloaded'),
      });
    } finally {
      osMod.homedir = origHomedirFn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ── issue-689 repair: getSession discriminates gone vs transport failure ─────

describe('issue-689 repair: getSession gone-vs-transport discrimination', () => {
  let svc: OpencodeClientService;
  let sdkClient: ReturnType<typeof makeRealSdkClient>;

  beforeEach(() => {
    svc = new OpencodeClientService();
    sdkClient = makeRealSdkClient();
    injectClient(svc, sdkClient);
  });

  it('error envelope (engine answered, id unknown) returns null — genuinely gone', async () => {
    sdkClient.session.get.mockResolvedValue({ error: { message: 'not found' } });
    await expect(svc.getSession('ses_gone')).resolves.toBeNull();
  });

  it('thrown transport error rethrows AppError 502 — never null (would 410 a live session)', async () => {
    sdkClient.session.get.mockRejectedValue(new Error('socket hang up'));
    await expect(svc.getSession('ses_live')).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining('transport failure'),
    });
  });
});

// ── R4: strict, read-only capacity lifecycle evidence ─────────────────────

describe('R4 strict bound-session lifecycle inspection', () => {
  function jsonResponse(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  function setup(input: {
    session?: unknown;
    questions?: { data?: unknown; error?: unknown } | Error;
    status?: unknown;
    statusCode?: number;
    permissions?: unknown;
    permissionCode?: number;
  } = {}) {
    const svc = new OpencodeClientService();
    const sdkClient = makeRealSdkClient();
    injectClient(svc, sdkClient);
    if (input.session instanceof Error) {
      sdkClient.session.get.mockRejectedValue(input.session);
    } else {
      sdkClient.session.get.mockResolvedValue(input.session ?? {
        data: { id: 'sdk-idle', directory: '/safe/project' },
      });
    }
    const questionList = input.questions instanceof Error
      ? vi.fn().mockRejectedValue(input.questions)
      : vi.fn().mockResolvedValue(input.questions ?? { data: [] });
    svc.__setTestV2Client({ question: { list: questionList } } as never);
    vi.stubGlobal('fetch', vi.fn((request: string | URL | Request) => {
      const url = String(request);
      if (url.includes('/session/status')) {
        return Promise.resolve(jsonResponse(input.status ?? {}, input.statusCode ?? 200));
      }
      if (url.includes('/permission')) {
        return Promise.resolve(jsonResponse(input.permissions ?? [], input.permissionCode ?? 200));
      }
      return Promise.reject(new Error(`unexpected lifecycle probe URL: ${url}`));
    }));
    return { svc, sdkClient, questionList };
  }

  it('accepts the engine’s documented idle-map omission only after every strict read succeeds', async () => {
    const { svc, sdkClient, questionList } = setup();
    try {
      const result = await svc.inspectBoundSessionLifecycles(['sdk-idle'], '/safe/project');

      expect(result).toEqual({
        available: true,
        knownSessionIds: ['sdk-idle'],
        statusBySessionId: {},
        pendingQuestionSessionIds: [],
        pendingPermissionSessionIds: [],
      });
      expect(sdkClient.session.get).toHaveBeenCalledWith({ path: { id: 'sdk-idle' } });
      expect(questionList).toHaveBeenCalledWith({ directory: '/safe/project' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('withholds a bounded inspection when any requested bound session is not positively known', async () => {
    const { svc, sdkClient, questionList } = setup();
    sdkClient.session.get.mockImplementation(async ({ path }: { path: { id: string } }) => (
      path.id === 'sdk-idle'
        ? { data: { id: 'sdk-idle', directory: '/safe/project' } }
        : { error: { message: 'not found' } }
    ));
    try {
      await expect(svc.inspectBoundSessionLifecycles(
        ['sdk-idle', 'sdk-missing'],
        '/safe/project',
      )).resolves.toEqual({
        available: false,
        knownSessionIds: [],
        statusBySessionId: {},
        pendingQuestionSessionIds: [],
        pendingPermissionSessionIds: [],
      });
      expect(questionList).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('holds missing/wrong session metadata and every failed or malformed lifecycle response', async () => {
    const cases: Array<{
      name: string;
      setup: Parameters<typeof setup>[0];
      expectedAvailable: boolean;
      expectedKnown: string[];
    }> = [
      {
        name: 'missing known session',
        setup: { session: { error: { message: 'not found' } } },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'wrong session directory',
        setup: { session: { data: { id: 'sdk-idle', directory: '/other/project' } } },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'session metadata transport failure',
        setup: { session: new Error('transport down') },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'status HTTP failure',
        setup: { statusCode: 503 },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'status malformed payload',
        setup: { status: { 'sdk-idle': {} } },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'question SDK failure',
        setup: { questions: { error: { message: 'unavailable' } } },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'question malformed payload',
        setup: { questions: { data: [{}] } },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'permission HTTP failure',
        setup: { permissionCode: 503 },
        expectedAvailable: false,
        expectedKnown: [],
      },
      {
        name: 'permission malformed payload',
        setup: { permissions: [{}] },
        expectedAvailable: false,
        expectedKnown: [],
      },
    ];

    for (const entry of cases) {
      const { svc } = setup(entry.setup);
      try {
        const result = await svc.inspectBoundSessionLifecycles(['sdk-idle'], '/safe/project');
        expect(result.available, entry.name).toBe(entry.expectedAvailable);
        expect(result.knownSessionIds, entry.name).toEqual(entry.expectedKnown);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });
});
