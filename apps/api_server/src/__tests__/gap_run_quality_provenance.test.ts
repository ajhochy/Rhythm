import { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import Database from 'better-sqlite3';
import express, { type Express, type ErrorRequestHandler, type Request, type Response } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import { getRunQualityRollup, type RunQualityRollup } from '../services/run_quality_service';

// Exercise Express, real authentication and SQLite without opening a listener.
async function readRollup(app: Express, token: string, windowDays = 30) {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const req = new IncomingMessage(socket as Socket) as Request;
  req.method = 'GET';
  req.url = `/agents/run-quality?windowDays=${windowDays}`;
  req.headers = { authorization: `Bearer ${token}` };
  const res = new ServerResponse(req) as Response;
  res.assignSocket(socket as Socket);
  await new Promise<void>((resolve, reject) => {
    res.once('finish', resolve);
    res.once('error', reject);
    app(req, res, reject);
  });
  socket.destroy();
  const wire = Buffer.concat(chunks).toString('utf8');
  const body = JSON.parse(wire.slice(wire.indexOf('\r\n\r\n') + 4)) as RunQualityRollup;
  expect(res.statusCode, JSON.stringify(body)).toBe(200);
  return { body, authenticatedUserId: req.auth?.user.id };
}

describe('coverage gap: Report Card raw run provenance', () => {
  let db: Database.Database;
  let previousDb: Database.Database | null;
  let app: Express;
  let ownerId: number;
  let token: string;
  let messageSequence: number;
  const previousLocal = env.agentLocal;
  const previousClient = env.dbClient;
  const now = Date.parse('2026-10-25T12:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;

  beforeAll(async () => {
    env.agentLocal = false;
    env.dbClient = 'sqlite';
    const { runQualityRouter } = await import('../routes/run_quality_routes');
    app = express();
    app.use('/agents/run-quality', runQualityRouter);
    const errors: ErrorRequestHandler = (error, _req, res, _next) => {
      res.status(error.statusCode ?? 500).json({ error: String(error) });
    };
    app.use(errors);
  });

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    previousDb = setDb(db);
    ownerId = new UsersRepository().create({ name: 'Quality owner', email: 'quality-owner@example.invalid' }).id;
    token = new SessionsRepository().create(ownerId).token;
    messageSequence = 0;
  });

  afterEach(() => {
    setDb(previousDb);
    db.close();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    env.agentLocal = previousLocal;
    env.dbClient = previousClient;
  });

  function run(id: string, status: string, options: {
    owner?: number | null;
    kind?: string;
    ageMs?: number;
    system?: boolean;
    reason?: string;
  } = {}) {
    const created = new Date(now - (options.ageMs ?? day)).toISOString();
    db.prepare(`INSERT INTO agent_sessions
      (id, agent_kind, status, status_message, cwd, name, owner_user_id, is_system, created_at, updated_at)
      VALUES (?, ?, ?, ?, '/tmp', ?, ?, ?, ?, ?)`)
      .run(id, options.kind ?? 'quality', status, options.reason ?? null, id,
        options.owner === undefined ? ownerId : options.owner, options.system ? 1 : 0, created, created);
  }

  function message(sessionId: string, role: 'input' | 'output', tokens: string | null = null) {
    db.prepare(`INSERT INTO agent_session_messages
      (session_id, role, raw_text, stripped_text, sdk_message_id, parts_json, tokens_json)
      VALUES (?, ?, '', '', ?, '[]', ?)`)
      .run(sessionId, role, `quality-message-${++messageSequence}`, tokens);
  }

  it('derives exact outcome, token, correction and mistake values from stored runs and messages', async () => {
    // Bug: aggregate-shaped fixtures can conceal fabricated rates or double-counted waste/corrections.
    for (let i = 0; i < 3; i++) {
      run(`completed-${i}`, 'closed');
      message(`completed-${i}`, 'input');
      message(`completed-${i}`, 'output', JSON.stringify({ input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } }));
    }
    for (let i = 0; i < 2; i++) {
      run(`error-${i}`, 'error', { reason: `Missing source ${i + 1}!` });
      message(`error-${i}`, 'input');
      message(`error-${i}`, 'input');
      message(`error-${i}`, 'input');
      message(`error-${i}`, 'output', '{"input":30,"output":20}');
    }
    run('looping', 'working');
    for (let i = 0; i < 3; i++) message('looping', 'input');
    message('looping', 'output', '{"output":20}');
    run('unknown', 'quarantined');
    message('unknown', 'output', 'not-json');
    run('excluded-system', 'error', { system: true });
    message('excluded-system', 'output', '{"output":99999}');

    expect(db.prepare('SELECT id FROM agent_sessions WHERE is_system = 0 ORDER BY id').all()).toHaveLength(7);
    const response = await readRollup(app, token);
    expect(response.authenticatedUserId).toBe(ownerId);
    expect(response.body.agents).toEqual([expect.objectContaining({
      agentKind: 'quality', totalRuns: 7, completedRuns: 3, escalatedRuns: 2,
      inProgressRuns: 1, unmeasuredRuns: 1, notEnoughData: false,
      completionRate: 3 / 5, escalationRate: 2 / 5,
      totalTokens: 246, wastedTokens: 120, wastePercentOfSpend: 120 / 246,
      totalUserCorrections: 6, avgCorrectionsPerRun: 6 / 7,
      repeatedMistakes: [{ message: 'Missing source 1!', count: 2 }],
    })]);
    expect(response.body.agents).toEqual(getRunQualityRollup({ ownerUserId: ownerId }).agents);
  });

  it('keeps unknown-only and thin-history rates null without inventing token measurements', async () => {
    // Bug: many unknown runs or missing usage must not produce confidence, 100% completion or 0% waste.
    for (let i = 0; i < 6; i++) {
      run(`unknown-${i}`, 'quarantined');
      message(`unknown-${i}`, 'output', i % 2 ? 'not-json' : null);
    }
    run('still-working', 'working');
    run('one-completed', 'closed', { kind: 'thin' });
    run('one-error', 'error', { kind: 'thin' });

    const { body } = await readRollup(app, token);
    expect(body.agents).toHaveLength(2);
    expect(body.agents.find(agent => agent.agentKind === 'quality')).toMatchObject({
      totalRuns: 7, completedRuns: 0, escalatedRuns: 0, inProgressRuns: 1, unmeasuredRuns: 6,
    });
    expect(body.agents.find(agent => agent.agentKind === 'thin')).toMatchObject({
      totalRuns: 2, completedRuns: 1, escalatedRuns: 1, unmeasuredRuns: 0,
    });
    for (const agent of body.agents) {
      expect(agent).toMatchObject({
        notEnoughData: true, completionRate: null, escalationRate: null,
        totalTokens: 0, wastedTokens: 0, wastePercentOfSpend: null, avgCorrectionsPerRun: null,
      });
    }
  });

  it('includes the exact window boundary and recomputes confidence when the selected window changes', async () => {
    // Bug: a wider window's counts and percentages must not survive a narrower API read.
    for (let i = 0; i < 4; i++) run(`recent-${i}`, 'closed', { ageMs: day });
    run('boundary', 'error', { ageMs: 7 * day });
    run('outside', 'closed', { ageMs: 7 * day + 1 });
    message('outside', 'output', '{"output":100}');

    const narrow = (await readRollup(app, token, 7)).body;
    expect(narrow.windowDays).toBe(7);
    expect(narrow.agents[0]).toMatchObject({ totalRuns: 5, completedRuns: 4, escalatedRuns: 1, completionRate: 4 / 5, totalTokens: 0 });
    const wider = (await readRollup(app, token, 30)).body;
    expect(wider.windowDays).toBe(30);
    expect(wider.agents[0]).toMatchObject({ totalRuns: 6, completedRuns: 5, completionRate: 5 / 6, totalTokens: 100 });
    const thin = (await readRollup(app, token, 2)).body;
    expect(thin.agents[0]).toMatchObject({ totalRuns: 4, notEnoughData: true, completionRate: null });
  });

  it.each(['owner', 'other'] as const)('isolates the %s bearer identity from foreign and ownerless raw runs', async identity => {
    // Bug: the route authenticates bearer users but omits their owner id when querying the rollup.
    const otherId = new UsersRepository().create({ name: 'Other owner', email: 'quality-other@example.invalid' }).id;
    const otherToken = new SessionsRepository().create(otherId).token;
    for (let i = 0; i < 5; i++) {
      run(`own-${i}`, 'closed');
      run(`foreign-${i}`, 'error', { owner: otherId, reason: 'Private foreign mistake' });
      message(`foreign-${i}`, 'output', '{"output":100}');
    }
    run('ownerless', 'error', { owner: null });
    const expectedOwner = identity === 'owner' ? ownerId : otherId;
    const expected = getRunQualityRollup({ ownerUserId: expectedOwner });
    expect(expected.agents[0]).toMatchObject({ totalRuns: 5, completedRuns: identity === 'owner' ? 5 : 0 });
    const response = await readRollup(app, identity === 'owner' ? token : otherToken);
    expect(response.authenticatedUserId).toBe(expectedOwner);
    expect(response.body.agents).toEqual(expected.agents);
  });
});
