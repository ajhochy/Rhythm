import Database from 'better-sqlite3';
import {
  IncomingMessage,
  ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import type express from 'express';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

interface HttpResult {
  status: number;
  body: unknown;
  rawBody: string;
}

async function dispatchExpress(
  app: ReturnType<typeof express>,
  path: string,
  token?: string,
): Promise<HttpResult> {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  }) as unknown as Socket;
  const request = new IncomingMessage(socket);
  request.method = 'GET';
  request.url = path;
  request.headers = {
    host: '127.0.0.1',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  request.push(null);

  const response = new ServerResponse(request);
  response.assignSocket(socket);
  return new Promise<HttpResult>((resolve, reject) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks);
      const separator = raw.indexOf('\r\n\r\n');
      const rawBody = separator >= 0
        ? raw.subarray(separator + 4).toString('utf8')
        : '';
      let body: unknown = rawBody || null;
      try {
        body = rawBody ? JSON.parse(rawBody) as unknown : null;
      } catch {
        // The pre-fix missing route uses Express's non-JSON 404 response.
      }
      resolve({
        status: response.statusCode,
        body,
        rawBody,
      });
    };
    response.once('error', reject);
    response.once('finish', settle);
    const end = response.end.bind(response);
    response.end = ((...args: Parameters<ServerResponse['end']>) => {
      const result = end(...args);
      queueMicrotask(settle);
      return result;
    }) as ServerResponse['end'];
    (
      app as unknown as {
        handle: (req: IncomingMessage, res: ServerResponse) => void;
      }
    ).handle(request, response);
  });
}

describe('agent session ownership verifier over real HTTP', () => {
  let db: Database.Database;
  let app: ReturnType<typeof express>;
  let ownerId: number;
  let foreignId: number;
  let ownedSessionId: string;
  let foreignSessionId: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('AGENT_LOCAL', 'true');
    vi.stubEnv('RHYTHM_ROLE', 'local');
    vi.stubEnv('DB_CLIENT', 'sqlite');

    const cloudBaseUrl = 'https://ownership-cloud.example';
    vi.stubEnv('RHYTHM_CLOUD_API_URL', cloudBaseUrl);
    vi.stubEnv('PROD_API_URL', cloudBaseUrl);
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== `${cloudBaseUrl}/auth/me`) {
        throw new Error(`Unexpected network request: ${String(input)}`);
      }
      const token = new Headers(init?.headers).get('Authorization') ?? '';
      if (!/^Bearer desktop-cloud-(zero|one|multiple)$/.test(token)) {
        return new Response(null, { status: 401 });
      }
      return Response.json({
        user: {
          id: 9001,
          name: 'Desktop owner',
          email: 'desktop-owner@example.test',
          googleSub: 'desktop-owner-google-subject',
        },
      });
    }));

    const [
      { setDb },
      { runMigrations },
      { UsersRepository },
      { AgentSessionsRepository },
      { AgentSessionMessagesRepository },
      { opencodeClient },
    ] = await Promise.all([
      import('../database/db'),
      import('../database/migrations'),
      import('../repositories/users_repository'),
      import('../repositories/agent_sessions_repository'),
      import('../repositories/agent_session_messages_repository'),
      import('../services/opencode_engine'),
    ]);

    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);

    const users = new UsersRepository();
    ownerId = users.create({
      name: 'Desktop owner',
      email: 'desktop-owner@example.test',
    }).id;
    foreignId = users.create({
      name: 'Foreign owner',
      email: 'foreign-owner@example.test',
    }).id;
    db.prepare('UPDATE users SET google_sub = ? WHERE id = ?')
      .run('desktop-owner-google-subject', ownerId);

    const agentSessions = new AgentSessionsRepository();
    ownedSessionId = agentSessions.insert({
      agentKind: 'claude-code',
      taskId: null,
      cwd: '/private/tmp/owned-session',
      name: 'Owned session',
      ownerUserId: ownerId,
    }).id;
    foreignSessionId = agentSessions.insert({
      agentKind: 'claude-code',
      taskId: null,
      cwd: '/private/tmp/foreign-session',
      name: 'Foreign session',
      ownerUserId: foreignId,
    }).id;
    db.prepare('UPDATE agent_sessions SET sdk_session_id = ? WHERE id = ?')
      .run('foreign-sdk-session', foreignSessionId);
    new AgentSessionMessagesRepository().upsertStructured(
      foreignSessionId,
      'foreign-message',
      'output',
      JSON.stringify([{ type: 'text', text: 'foreign-transcript-marker' }]),
      null,
      null,
    );

    // Regression caught: a foreign verifier request reached getOne and loaded its transcript.
    vi.spyOn(AgentSessionMessagesRepository.prototype, 'listBySessionStructuredPage')
      .mockImplementation(() => { throw new Error('foreign transcript was read'); });
    vi.spyOn(opencodeClient, 'listMessages').mockResolvedValue([
      { info: { role: 'assistant', providerID: 'foreign-provider', modelID: 'foreign-model' } },
    ] as never);

    const { createApp } = await import('../app');
    app = createApp();

  });

  afterEach(async () => {
    db?.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  function ownershipRequest(sessionId: string, token?: string): Promise<HttpResult> {
    return dispatchExpress(
      app,
      `/agent-sessions/${encodeURIComponent(sessionId)}/ownership`,
      token,
    );
  }

  it('E5: requires the desktop bearer and binds ownership despite zero, one, or multiple ambient local identities', async () => {
    // Regression caught: optional local auth let a foreign Bot Crossing record load a transcript when local identity was ambiguous.
    const clearAmbientSessions = db.prepare('DELETE FROM sessions');
    const addAmbientSession = db.prepare(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
    );

    for (const [label, token, activeUserIds] of [
      ['zero active local identities', 'desktop-cloud-zero', []],
      ['one stale active local identity', 'desktop-cloud-one', [foreignId]],
      ['multiple active local identities', 'desktop-cloud-multiple', [foreignId, ownerId]],
    ] as const) {
      clearAmbientSessions.run();
      for (const userId of activeUserIds) {
        addAmbientSession.run(
          `ambient-${label}-${userId}`,
          userId,
          '2999-01-01T00:00:00.000Z',
        );
      }
      const response = await ownershipRequest(ownedSessionId, token);
      expect(response.status, label).toBe(200);
      expect(response.body).toEqual({ sessionId: ownedSessionId, owned: true });
    }

    const unauthenticated = await ownershipRequest(ownedSessionId);
    expect(unauthenticated.status).toBe(401);

    const foreign = await ownershipRequest(foreignSessionId, 'desktop-cloud-multiple');
    expect(foreign.status, foreign.rawBody).toBe(404);
    expect(foreign.rawBody).not.toContain('foreign-transcript-marker');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(db.prepare('SELECT provider_id, model_id FROM agent_sessions WHERE id = ?')
      .get(foreignSessionId)).toEqual({ provider_id: null, model_id: null });

    const missing = await ownershipRequest('missing-owned-session', 'desktop-cloud-multiple');
    expect(missing.status).toBe(404);
  });
});
