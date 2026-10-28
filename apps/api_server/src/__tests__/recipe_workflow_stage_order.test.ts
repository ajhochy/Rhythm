/**
 * Stages created in the same millisecond (a gate that routes synchronously, then
 * its next stage) must list in creation order, not by their random UUIDs.
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecipeWorkflowDefinitionV1 } from '../contracts/recipe_workflow_contract';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetModules(); });

describe('recipe workflow stage listing order', () => {
  it('lists same-timestamp stage executions in insertion order', async () => {
    vi.resetModules();
    vi.stubEnv('RHYTHM_RECIPE_WORKFLOWS_ENABLED', 'true');
    const { setDb } = await import('../database/db');
    const { runMigrations } = await import('../database/migrations');
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);
    const { AgentCookbookRepository } = await import('../repositories/agent_cookbook_repository');
    const { RecipeWorkflowRepository } = await import('../repositories/recipe_workflow_repository');
    const definition = {
      schemaVersion: 1, entryStageId: 's0',
      budgets: { maxCostUsd: 1, maxTokens: 1, maxWallTimeMs: 1, maxStageExecutions: 100 },
      stages: [{ id: 's0', kind: 'agent', profileId: 'p', terminal: true, inputs: {}, output: { fields: {} } }],
    } as unknown as RecipeWorkflowDefinitionV1;
    const recipe = await new AgentCookbookRepository().createAsync({
      title: 'Order', schemaVersion: 1, definitionJson: JSON.stringify(definition),
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-27T12:00:00.000Z'));
    const repo = new RecipeWorkflowRepository();
    const run = repo.createRun({ recipeId: recipe.id, ownerUserId: null, definition, input: {} });
    const ids = Array.from({ length: 20 }, (_, i) => `s${i + 1}`);
    for (const stageId of ids) repo.ensureStageExecution({ runId: run.id, stageId });

    expect(repo.listStageExecutions(run.id).map((s) => s.stageId)).toEqual(['s0', ...ids]);
  });
});
