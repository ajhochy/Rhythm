import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';

// Bug: the cookbook router skipped auth entirely under AGENT_LOCAL, so a recipe the signed-in
// desktop user created was stored owner NULL (org-global) while its Run was owned by that user.

async function start(signedInUserIds: number[]) {
  vi.resetModules();
  vi.stubEnv('AGENT_LOCAL', 'true');
  const { setDb } = await import('../database/db');
  const { runMigrations } = await import('../database/migrations');
  const db = new Database(':memory:');
  runMigrations(db);
  setDb(db);
  db.exec(`INSERT INTO users(id,name,email,role,email_notifications_enabled) VALUES
    (1,'Owner','owner@example.invalid','member',0),(2,'Other','other@example.invalid','member',0)`);
  for (const id of signedInUserIds) db.prepare('INSERT INTO sessions(token,user_id) VALUES (?,?)').run(`fixture-${id}`, id);
  const express = (await import('express')).default;
  const router = (await import('../routes/agentCookbookRoutes')).default;
  const { errorHandler } = await import('../middleware/error_handler');
  const app = express();
  app.use(express.json());
  app.use('/agent-cookbook', router);
  app.use(errorHandler);
  return startTestServer(app);
}

afterEach(() => vi.unstubAllEnvs());

describe('cookbook recipes on the tokenless local desktop', () => {
  it.each([
    [[1], 1],
    [[], null],
    [[1, 2], null],
  ])('signed-in users %j -> recipe owner %j', async (signedIn, owner) => {
    const { baseUrl, close } = await start(signedIn);
    try {
      const res = await fetch(`${baseUrl}/agent-cookbook`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Recipe', stepsJson: '["step"]' }),
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { ownerUserId: number | null }).ownerUserId).toBe(owner);
    } finally {
      await close();
    }
  });
});
