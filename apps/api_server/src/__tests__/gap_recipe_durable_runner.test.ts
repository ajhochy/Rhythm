import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecipeWorkflowDefinitionV1 } from '../contracts/recipe_workflow_contract';

const approvalOnlyWorkflow: RecipeWorkflowDefinitionV1 = {
  schemaVersion: 1,
  entryStageId: 'approval',
  budgets: {
    maxCostUsd: 1,
    maxTokens: 1,
    maxWallTimeMs: 60_000,
    maxStageExecutions: 1,
  },
  stages: [
    {
      id: 'approval',
      kind: 'approval',
      inputs: {},
      onApprove: 'done',
      onReject: 'done',
    } as never,
    {
      id: 'done',
      kind: 'agent',
      profileId: 'unused-by-this-fixture',
      terminal: true,
      inputs: {},
      output: { fields: {} },
    },
  ],
} as RecipeWorkflowDefinitionV1;

type WorkflowDto = {
  status: string;
  pendingApprovalId: string | null;
  stages: Array<{ stageId: string; status: string }>;
};

async function readUntil(
  read: () => Promise<WorkflowDto>,
  wantedStatus: string,
  timeoutMs = 1_000,
): Promise<WorkflowDto> {
  const deadline = Date.now() + timeoutMs;
  let dto = await read();
  while (dto.status !== wantedStatus && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    dto = await read();
  }
  return dto;
}

describe('#1485 durable workflow runner — real HTTP scheduler handoff', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('advances an owned approval-only workflow from the start route to its persisted approval state', async () => {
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

    const { AgentCookbookRepository } = await import('../repositories/agent_cookbook_repository');
    const { SessionsRepository } = await import('../repositories/sessions_repository');
    const { UsersRepository } = await import('../repositories/users_repository');
    const { createApp } = await import('../app');
    const { startRecipeWorkflowHeartbeat } = await import('../services/recipe_workflow_heartbeat');
    const { startTestServer } = await import('./helpers/real_server');

    const user = new UsersRepository().create({
      name: 'workflow-owner',
      email: 'workflow-owner-gap@example.invalid',
    });
    const session = await new SessionsRepository().createAsync(user.id);
    const recipe = await new AgentCookbookRepository().createAsync({
      title: 'approval-only workflow',
      schemaVersion: 1,
      definitionJson: JSON.stringify(approvalOnlyWorkflow),
    });
    // createApp() intentionally excludes server.ts background jobs; own the same heartbeat lifecycle here.
    // Keep its recurring scan outside this test's poll window: this catches a POST that persists but never enqueues.
    const heartbeat = startRecipeWorkflowHeartbeat({ intervalMs: 60_000 });
    await heartbeat?.boot;
    const { baseUrl, close } = await startTestServer(createApp());

    try {
      const started = await fetch(`${baseUrl}/agent-workflows`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ recipeId: recipe.id }),
      });
      expect(started.status).toBe(202);
      const { runId } = await started.json() as { runId: string };

      const dto = await readUntil(async () => {
        const response = await fetch(`${baseUrl}/agent-workflows/${runId}`, {
          headers: { Authorization: `Bearer ${session.token}` },
        });
        expect(response.status).toBe(200);
        return response.json() as Promise<WorkflowDto>;
      }, 'blocked_approval');

      // Catches a start route that persists a workflow but never hands it to the durable scheduler/runner.
      if (dto.status !== 'blocked_approval') {
        throw new Error(
          `Expected workflow ${runId} to reach blocked_approval through the production scheduler heartbeat; ` +
          `it remained ${dto.status} after 1000ms.`,
        );
      }
      expect(dto.pendingApprovalId).toBeTruthy();
      expect(dto.stages.map(({ stageId, status }) => ({ stageId, status })))
        .toContainEqual({ stageId: 'approval', status: 'blocked_approval' });
    } finally {
      heartbeat?.stop();
      await close();
    }
  });
});
