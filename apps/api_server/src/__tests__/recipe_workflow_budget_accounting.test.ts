import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecipeWorkflowDefinitionV1 } from '../contracts/recipe_workflow_contract';
import type { AgentRunOptions, AgentRunResult } from '../services/agent_runner';
import type { StageDispatcher } from '../services/recipe_workflow_runner';

const budgets = { maxCostUsd: 1000, maxTokens: 1_000_000, maxWallTimeMs: 3_600_000, maxStageExecutions: 100 };

async function setup() {
  vi.resetModules();
  vi.stubEnv('RHYTHM_RECIPE_WORKFLOWS_ENABLED', 'true');
  vi.stubEnv('DB_CLIENT', 'sqlite');
  vi.stubEnv('AGENT_LOCAL', '');
  const { setDb } = await import('../database/db');
  const { runMigrations } = await import('../database/migrations');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
  db.prepare(`INSERT INTO agent_configs (id, label, icon, command, is_agent) VALUES ('p', 'Stage profile', '', '', 1)`).run();
  const { AgentCookbookRepository } = await import('../repositories/agent_cookbook_repository');
  const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
  const { RecipeWorkflowRepository } = await import('../repositories/recipe_workflow_repository');
  const { RecipeWorkflowRunner, createAgentRunnerDispatcher } = await import('../services/recipe_workflow_runner');
  const cookbookRepo = new AgentCookbookRepository();
  const workflowRepo = new RecipeWorkflowRepository();
  const start = async (definition: RecipeWorkflowDefinitionV1) => {
    const recipe = await cookbookRepo.createAsync({ title: 'Wf', schemaVersion: 1, definitionJson: JSON.stringify(definition) });
    const runner = new RecipeWorkflowRunner(workflowRepo, cookbookRepo);
    const started = await runner.start({ recipeId: recipe.id, ownerUserId: null, input: {} });
    if (!started.ok) throw new Error(`setup failed: ${started.reason}`);
    return { runner, runId: started.runId };
  };
  return { db, workflowRepo, sessionsRepo: new AgentSessionsRepository(), createAgentRunnerDispatcher, start };
}

describe('recipe workflow budgets see real spend', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it('a fan-out never dispatches past maxStageExecutions within one tick', async () => {
    // Regression caught: tick() checked the budget only between passes, so every pending fan-out child
    // dispatched in one pass (4 dispatches against a cap of 2).
    const s = await setup();
    const { runner, runId } = await s.start({
      schemaVersion: 1,
      entryStageId: 'list',
      budgets: { ...budgets, maxStageExecutions: 2 },
      stages: [
        { id: 'list', kind: 'agent', profileId: 'p', inputs: {}, next: 'each',
          output: { fields: {}, items: { keyField: 'path', fields: { path: 'string' } } } },
        { id: 'each', kind: 'fanOut', itemsFrom: { stageId: 'list' }, itemKey: 'file', entryStageId: 'apply', join: 'all', next: 'done',
          stages: [{ id: 'apply', kind: 'agent', profileId: 'p', inputs: {}, output: { fields: {} }, terminal: true }] },
        { id: 'done', kind: 'agent', profileId: 'p', inputs: {}, output: { fields: {} }, terminal: true },
      ],
    } as RecipeWorkflowDefinitionV1);
    const dispatched: string[] = [];
    const dispatcher: StageDispatcher = async ({ stage, itemId }) => {
      dispatched.push(itemId ?? stage.id);
      return stage.id === 'list'
        ? { status: 'succeeded', outputFields: { items: [{ path: 'a' }, { path: 'b' }, { path: 'c' }] } }
        : { status: 'succeeded', outputFields: {} };
    };
    await runner.tick(runId, dispatcher);

    expect(dispatched).toEqual(['list', 'a']);
    const run = s.workflowRepo.getRun(runId)!;
    expect(run).toMatchObject({ status: 'budget_exhausted', stageExecutionCount: 2 });
    const children = s.workflowRepo.listStageExecutions(runId).filter((row) => row.stageId === 'apply');
    expect(children.map((row) => [row.itemId, row.status, row.attemptCount])).toEqual([
      ['a', 'succeeded', 1], ['b', 'cancelled', 0], ['c', 'cancelled', 0],
    ]);
  });

  it('the AgentRunner dispatcher records the session token/cost spend and maxTokens stops the next stage', async () => {
    // Regression caught: createAgentRunnerDispatcher returned no costUsd/tokens, so usage stayed 0
    // and maxTokens/maxCostUsd could never stop a real run.
    const s = await setup();
    const { runner, runId } = await s.start({
      schemaVersion: 1,
      entryStageId: 'draft',
      budgets: { ...budgets, maxTokens: 2_000, maxCostUsd: 5 },
      stages: [
        { id: 'draft', kind: 'agent', profileId: 'p', inputs: {}, output: { fields: { outcome: 'string' } }, next: 'finish' },
        { id: 'finish', kind: 'agent', profileId: 'p', inputs: {}, output: { fields: {} }, terminal: true },
      ],
    } as RecipeWorkflowDefinitionV1);
    s.db.prepare(`INSERT INTO agent_sessions (id, agent_kind, cwd, name) VALUES ('s1', 'claude-code', '/tmp', 's1')`).run();
    const insertMessage = s.db.prepare(
      `INSERT INTO agent_session_messages (session_id, role, raw_text, stripped_text, info_json) VALUES ('s1', 'output', '', '', ?)`,
    );
    const runs: string[] = [];
    const fakeRunner = {
      run: vi.fn(async (opts: AgentRunOptions): Promise<AgentRunResult> => {
        runs.push(String(opts.sessionName));
        await opts.onSessionCreated?.('s1');
        // Two assistant steps as the stream bridge persists them: one with an explicit total, one without.
        insertMessage.run(JSON.stringify({ role: 'assistant', cost: 0.01, tokens: { total: 1_200, input: 1_000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } } }));
        insertMessage.run(JSON.stringify({ role: 'assistant', cost: 0.02, tokens: { input: 700, output: 100, reasoning: 0, cache: { read: 50, write: 0 } } }));
        insertMessage.run(JSON.stringify({ role: 'user', cost: 9, tokens: { total: 9_999 } }));
        return { sessionId: 's1', result: '{"outcome":"pass"}', status: 'done' };
      }),
    };
    await runner.tick(runId, s.createAgentRunnerDispatcher(s.workflowRepo, s.sessionsRepo, fakeRunner));

    expect(runs).toEqual([`Workflow ${runId} · draft`]);
    const run = s.workflowRepo.getRun(runId)!;
    expect(run).toMatchObject({ status: 'budget_exhausted', usageTokens: 2_050, stageExecutionCount: 1 });
    expect(run.usageCostUsd).toBeCloseTo(0.03, 10);
    const [draft, finish] = s.workflowRepo.listStageExecutions(runId);
    expect(draft).toMatchObject({ stageId: 'draft', status: 'succeeded', tokens: 2_050 });
    expect(finish).toMatchObject({ stageId: 'finish', status: 'cancelled', attemptCount: 0 });
  });
});
