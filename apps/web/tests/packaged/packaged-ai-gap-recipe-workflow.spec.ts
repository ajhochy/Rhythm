import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test as unverified } from '@playwright/test';
import { API, expect, expectedRevision, localRows, ObservedApi, test } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type DbRow = Record<string, unknown>;
type WritableDb = {
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number };
    get(...args: unknown[]): DbRow | undefined;
    all(...args: unknown[]): DbRow[];
  };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
type WorkflowDto = {
  version: number;
  runId: string;
  recipeId: string;
  status: string;
  pendingApprovalId: string | null;
  stages: Array<{
    stageExecutionId: string;
    stageId: string;
    itemKey: string | null;
    attemptId: string | null;
    status: string;
  }>;
};

const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI recipes] packaged heartbeat persists one approval frontier without a model @tier:no-model';
const approvalOnlyWorkflow = {
  schemaVersion: 1,
  entryStageId: 'approval',
  budgets: {
    maxCostUsd: 1,
    maxTokens: 1,
    maxWallTimeMs: 60_000,
    maxStageExecutions: 1,
  },
  stages: [
    { id: 'approval', kind: 'approval', inputs: {}, onApprove: 'done', onReject: 'done' },
    { id: 'done', kind: 'agent', profileId: 'unused-by-this-fixture', terminal: true, inputs: {}, output: { fields: {} } },
  ],
};

function openFixtureDb(dbPath: string): WritableDb {
  const Database = requireApi('better-sqlite3') as new (
    path: string,
    options: { fileMustExist: true },
  ) => WritableDb;
  return new Database(dbPath, { fileMustExist: true });
}

async function waitForApprovalFrontier(
  api: ObservedApi,
  runId: string,
  timeoutMs = 15_000,
): Promise<WorkflowDto> {
  const deadline = Date.now() + timeoutMs;
  let latest = await api.json<WorkflowDto>(`/agent-workflows/${runId}`);
  while (latest.status !== 'blocked_approval' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    latest = await api.json<WorkflowDto>(`/agent-workflows/${runId}`);
  }
  if (latest.status !== 'blocked_approval') {
    throw new Error(`Workflow ${runId} remained ${latest.status} instead of reaching its durable approval frontier.`);
  }
  return latest;
}

// These gates keep an ordinary smoke from launching a packaged app with a real profile or enabling a workflow implicitly.
if (!manifestPath || process.env.RHYTHM_RECIPE_WORKFLOWS_ENABLED !== 'true' || process.env.RHYTHM_LOCAL_SMOKE === '1') {
  unverified(title, () => {
    throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest, RHYTHM_RECIPE_WORKFLOWS_ENABLED=true, and RHYTHM_LOCAL_SMOKE!=1 are required');
  });
} else test(title, async ({ page }) => {
  // Catches a workflow persisted by POST but never advanced, or advanced twice, by the packaged server heartbeat.
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const actor = manifest.syntheticActor;
  expect(actor, 'UNVERIFIED: durable workflow coverage requires a synthetic actor').toBeDefined();
  if (!actor) throw new Error('UNVERIFIED: durable workflow coverage requires a synthetic actor');
  expect(realpathSync(manifest.dbPath)).toBe(manifest.dbPath);

  const surface = aiSurfaces.find((candidate) => candidate.slug === 'cookbook')!;
  const cookbookResponse = await openAiSurface(page, surface);
  await readAiCollection(cookbookResponse, surface);
  const api = ObservedApi.from(cookbookResponse);
  expect(new URL(cookbookResponse.url()).origin).toBe(API);
  expect(cookbookResponse.request().headers().authorization).toMatch(/^Bearer .+/);
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me')).toMatchObject({
    user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email },
  });

  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const recipeId = `smoke-workflow-${nonce}`;
  const recipeTitle = `[smoke] workflow heartbeat ${nonce}`;
  const definitionJson = JSON.stringify(approvalOnlyWorkflow);
  const now = new Date().toISOString();
  let recipeSeeded = false;
  let runId: string | null = null;

  try {
    const db = openFixtureDb(manifest.dbPath);
    try {
      expect(db.prepare('SELECT id FROM agent_cookbook WHERE id=?').get(recipeId)).toBeUndefined();
      db.prepare(`INSERT INTO agent_cookbook
        (id,title,description,steps_json,bound_config_id,owner_user_id,schema_version,definition_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
        recipeId,
        recipeTitle,
        '[smoke] deterministic approval frontier',
        '[]',
        null,
        manifest.ownerUserId,
        1,
        definitionJson,
        now,
        now,
      );
      recipeSeeded = true;
    } finally {
      db.close();
    }

    expect(localRows(`SELECT id,title,owner_user_id,schema_version,definition_json FROM agent_cookbook WHERE id=?`, recipeId))
      .toEqual([{
        id: recipeId,
        title: recipeTitle,
        owner_user_id: manifest.ownerUserId,
        schema_version: 1,
        definition_json: definitionJson,
      }]);

    const started = await api.fetch('/agent-workflows', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recipeId }),
    });
    expect(started.status).toBe(202);
    const startedBody = await started.json() as { runId: string; status: string };
    expect(startedBody).toMatchObject({ runId: expect.any(String), status: 'pending' });
    runId = startedBody.runId;

    const frontier = await waitForApprovalFrontier(api, runId);
    expect(frontier).toMatchObject({
      version: 1,
      runId,
      recipeId,
      status: 'blocked_approval',
      pendingApprovalId: expect.any(String),
    });
    expect(frontier.stages).toEqual([expect.objectContaining({
      stageExecutionId: frontier.pendingApprovalId,
      stageId: 'approval',
      itemKey: null,
      attemptId: null,
      status: 'blocked_approval',
    })]);

    const durableRun = localRows(`SELECT id,recipe_id,status,pending_approval_id,stage_execution_count
      FROM recipe_workflow_runs WHERE id=?`, runId);
    const durableStages = localRows(`SELECT id,run_id,stage_id,item_key,item_id,status,attempt_id,attempt_count,
      provisional_session_id,committed_session_id FROM recipe_workflow_stage_executions WHERE run_id=?`, runId);
    expect(durableRun).toEqual([{
      id: runId,
      recipe_id: recipeId,
      status: 'blocked_approval',
      pending_approval_id: frontier.pendingApprovalId,
      stage_execution_count: 0,
    }]);
    expect(durableStages).toEqual([{
      id: frontier.pendingApprovalId,
      run_id: runId,
      stage_id: 'approval',
      item_key: '',
      item_id: '',
      status: 'blocked_approval',
      attempt_id: null,
      attempt_count: 0,
      provisional_session_id: null,
      committed_session_id: null,
    }]);
    expect(localRows('SELECT id FROM agent_sessions WHERE workflow_run_id=?', runId)).toEqual([]);

    const snapshot = { durableRun, durableStages };
    // Let a recurring heartbeat sweep run after the immediate enqueue; it must not create another stage or dispatch.
    await page.waitForTimeout(5_250);
    expect(localRows(`SELECT id,recipe_id,status,pending_approval_id,stage_execution_count
      FROM recipe_workflow_runs WHERE id=?`, runId)).toEqual(snapshot.durableRun);
    expect(localRows(`SELECT id,run_id,stage_id,item_key,item_id,status,attempt_id,attempt_count,
      provisional_session_id,committed_session_id FROM recipe_workflow_stage_executions WHERE run_id=?`, runId))
      .toEqual(snapshot.durableStages);
    expect(localRows('SELECT id FROM agent_sessions WHERE workflow_run_id=?', runId)).toEqual([]);

    // The worker fixture exposes no safe process relaunch; a renderer reload still proves the state was not renderer-local.
    await page.reload();
    expect(await api.json<WorkflowDto>(`/agent-workflows/${runId}`)).toMatchObject({
      runId,
      recipeId,
      status: 'blocked_approval',
      pendingApprovalId: frontier.pendingApprovalId,
    });
  } finally {
    if (recipeSeeded) {
      expect(localRows(`SELECT id,title,owner_user_id,schema_version,definition_json FROM agent_cookbook WHERE id=?`, recipeId))
        .toEqual([{
          id: recipeId,
          title: recipeTitle,
          owner_user_id: manifest.ownerUserId,
          schema_version: 1,
          definition_json: definitionJson,
        }]);
      const removed = await api.fetch(`/agent-cookbook/${recipeId}`, { method: 'DELETE' });
      expect(removed.status, 'nonce workflow recipe cleanup must use the normal API').toBe(204);
      expect(localRows('SELECT id FROM agent_cookbook WHERE id=?', recipeId)).toEqual([]);
      expect(localRows('SELECT id FROM recipe_workflow_runs WHERE recipe_id=?', recipeId)).toEqual([]);
      if (runId) {
        expect(localRows('SELECT id FROM recipe_workflow_runs WHERE id=?', runId)).toEqual([]);
        expect(localRows('SELECT id FROM recipe_workflow_stage_executions WHERE run_id=?', runId)).toEqual([]);
      }
    }
  }
});
