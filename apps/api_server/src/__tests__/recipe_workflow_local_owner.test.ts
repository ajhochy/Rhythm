/**
 * Regression: under AGENT_LOCAL the /agent-workflows router ran no auth middleware at all, so a
 * bearer-authenticated start still persisted owner_user_id NULL. Every agent stage then ran in an
 * ownerless chat session, which the Dayflow provider guard holds as history_ambiguous (the packaged
 * paid recipe workflow failed its `verdict` stage that way in 0.35s).
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('AGENT_LOCAL /agent-workflows owner attribution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('stamps the bearer user as the run owner and scopes reads to that owner', async () => {
    vi.resetModules();
    vi.stubEnv('RHYTHM_RECIPE_WORKFLOWS_ENABLED', 'true');
    vi.stubEnv('DB_CLIENT', 'sqlite');
    vi.stubEnv('AGENT_LOCAL', 'true');

    const { setDb } = await import('../database/db');
    const { runMigrations } = await import('../database/migrations');
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);

    const { AgentCookbookRepository } = await import('../repositories/agent_cookbook_repository');
    const { SessionsRepository } = await import('../repositories/sessions_repository');
    const { UsersRepository } = await import('../repositories/users_repository');
    const { createApp } = await import('../app');
    const { startTestServer } = await import('./helpers/real_server');

    const users = new UsersRepository();
    const owner = users.create({ name: 'workflow-owner', email: 'workflow-local-owner@example.invalid' });
    const other = users.create({ name: 'workflow-other', email: 'workflow-local-other@example.invalid' });
    const ownerSession = await new SessionsRepository().createAsync(owner.id);
    const otherSession = await new SessionsRepository().createAsync(other.id);
    const recipe = await new AgentCookbookRepository().createAsync({
      title: 'approval-only workflow',
      schemaVersion: 1,
      definitionJson: JSON.stringify({
        schemaVersion: 1,
        entryStageId: 'approval',
        budgets: { maxCostUsd: 1, maxTokens: 1, maxWallTimeMs: 60_000, maxStageExecutions: 1 },
        stages: [
          { id: 'approval', kind: 'approval', inputs: {}, onApprove: 'done', onReject: 'done' },
          { id: 'done', kind: 'agent', profileId: 'unused', terminal: true, inputs: {}, output: { fields: {} } },
        ],
      }),
    });
    const { baseUrl, close } = await startTestServer(createApp());
    try {
      const started = await fetch(`${baseUrl}/agent-workflows`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerSession.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipeId: recipe.id }),
      });
      expect(started.status).toBe(202);
      const { runId } = await started.json() as { runId: string };
      expect(db.prepare('SELECT owner_user_id FROM recipe_workflow_runs WHERE id=?').get(runId))
        .toEqual({ owner_user_id: owner.id });

      const read = (token: string) => fetch(`${baseUrl}/agent-workflows/${runId}`, { headers: { Authorization: `Bearer ${token}` } });
      expect((await read(ownerSession.token)).status).toBe(200);
      expect((await read(otherSession.token)).status).toBe(404);
    } finally {
      await close();
      db.close();
    }
  });
});
