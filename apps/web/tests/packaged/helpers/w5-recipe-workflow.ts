// Durable recipe-workflow fixture for packaged-w5-recipe-durable-runner.spec.ts.
// ponytail: the seed/readback/cleanup helpers mirror packaged-ai-gap-recipe-workflow.spec.ts, which keeps
// them private to that spec (importing a spec would register its tests twice). Fold both into this file
// when that spec can be edited.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test as unverified, type Page } from '@playwright/test';
import { API, expect, expectedRevision, localRows, ObservedApi, test } from '../feature-test';
import type { PackagedApp } from '../packaged-app';
import { aiSurfaces, openAiSurface, readAiCollection } from '../ai-surfaces';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

type DbRow = Record<string, unknown>;
type WritableDb = {
  prepare(sql: string): { run(...args: unknown[]): { changes: number }; get(...args: unknown[]): DbRow | undefined };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
export type WorkflowDto = {
  runId: string;
  recipeId: string;
  status: string;
  pendingApprovalId: string | null;
  stages: Array<{ stageExecutionId: string; stageId: string; itemKey: string | null; status: string; outcome: string | null }>;
};
export type Manifest = ReturnType<typeof readQualificationFixture>['manifest'];
export type Seeded = { recipeId: string; title: string; definitionJson: string | null; schemaVersion: number | null; ownerUserId: number };
export type SeedStage = {
  stageId: string;
  status: 'pending' | 'running' | 'succeeded';
  itemKey?: string;
  itemId?: string;
  outcome?: string | null;
  output?: object;
};

const requireApi = createRequire(new URL('../../../../api_server/package.json', import.meta.url));
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
export const terminalStatuses = new Set(['succeeded', 'failed', 'budget_exhausted', 'workflow_disabled', 'cancelled']);
// recipe_workflow_heartbeat.ts HEARTBEAT_MS plus a margin: seeded runs are only found by this interval sweep.
export const heartbeatMs = 5_250;
/** A profile id no agent config has: a stage that is wrongly dispatched fails closed in the dispatcher, before any model work. */
export const NO_PROFILE = 'w5-no-such-profile';

const runColumns = 'id,recipe_id,status,pending_approval_id,usage_cost_usd,usage_tokens,stage_execution_count,cancelled_at';
const stageColumns = `id,run_id,stage_id,item_key,item_id,status,attempt_id,attempt_count,outcome,output_json,item_data_json,
  tokens,provisional_session_id,committed_session_id`;
export const runRows = (runId: string) => localRows(`SELECT ${runColumns} FROM recipe_workflow_runs WHERE id=?`, runId);
export const stageRows = (runId: string) =>
  // rowid breaks created_at ties: a fan-out writes its children in one millisecond, in item order.
  localRows(`SELECT ${stageColumns} FROM recipe_workflow_stage_executions WHERE run_id=? ORDER BY created_at,rowid`, runId);
export const recipeRunIds = (recipeId: string) =>
  localRows('SELECT id FROM recipe_workflow_runs WHERE recipe_id=? ORDER BY created_at,id', recipeId).map((row) => String(row.id));
export const boundSessions = (runId: string) => localRows(
  'SELECT id,name,profile_id,status,workflow_stage_execution_id FROM agent_sessions WHERE workflow_run_id=? ORDER BY created_at,id',
  runId,
);
/** Compact per-stage view: [stageId, itemId, status, outcome, attemptCount]. */
export const stageSummary = (runId: string) =>
  stageRows(runId).map((row) => [row.stage_id, row.item_id, row.status, row.outcome, row.attempt_count]);

function openFixtureDb(dbPath: string): WritableDb {
  const Database = requireApi('better-sqlite3') as new (path: string, options: { fileMustExist: true }) => WritableDb;
  return new Database(dbPath, { fileMustExist: true });
}

/** The real Cookbook surface supplies the API origin and the synthetic actor's bearer. */
export async function openWorkflowApi(page: Page): Promise<{ api: ObservedApi; manifest: Manifest }> {
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'UNVERIFIED: durable workflow coverage requires a synthetic actor').toBeDefined();
  expect(realpathSync(manifest.dbPath)).toBe(manifest.dbPath);
  const surface = aiSurfaces.find((candidate) => candidate.slug === 'cookbook')!;
  const cookbookResponse = await openAiSurface(page, surface);
  await readAiCollection(cookbookResponse, surface);
  const api = ObservedApi.from(cookbookResponse);
  expect(new URL(cookbookResponse.url()).origin).toBe(API);
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  return { api, manifest };
}

/** No create route accepts definitionJson, so recipes (valid or deliberately not) are seeded into the disposable DB. */
export function seedRecipe(manifest: Manifest, label: string, definition: object | string | null, schemaVersion: number | null = 1): Seeded {
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const seeded: Seeded = {
    recipeId: `smoke-w5-workflow-${nonce}`,
    title: `[smoke] w5 workflow ${label} ${nonce}`,
    definitionJson: definition === null || typeof definition === 'string' ? definition : JSON.stringify(definition),
    schemaVersion,
    ownerUserId: manifest.ownerUserId,
  };
  const now = new Date().toISOString();
  const db = openFixtureDb(manifest.dbPath);
  try {
    expect(db.prepare('SELECT id FROM agent_cookbook WHERE id=?').get(seeded.recipeId)).toBeUndefined();
    db.prepare(`INSERT INTO agent_cookbook
      (id,title,description,steps_json,bound_config_id,owner_user_id,schema_version,definition_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      seeded.recipeId, seeded.title, `[smoke] ${label}`, '[]', null, seeded.ownerUserId, schemaVersion, seeded.definitionJson, now, now,
    );
  } finally {
    db.close();
  }
  expectRecipeUnchanged(seeded);
  return seeded;
}

function expectRecipeUnchanged(seeded: Seeded) {
  expect(localRows('SELECT id,title,owner_user_id,schema_version,definition_json FROM agent_cookbook WHERE id=?', seeded.recipeId))
    .toEqual([{
      id: seeded.recipeId, title: seeded.title, owner_user_id: seeded.ownerUserId,
      schema_version: seeded.schemaVersion, definition_json: seeded.definitionJson,
    }]);
}

/**
 * Persist a run exactly as the runner would have left it part-way through (earlier stages already
 * committed), in one transaction so the heartbeat never sees half of it. Everything after this is the
 * packaged server's own heartbeat/boot path.
 */
export function seedRun(manifest: Manifest, seeded: Seeded, run: {
  status: 'running';
  usage?: { costUsd: number; tokens: number; stageExecutions: number };
  stages: SeedStage[];
}): string {
  expect(seeded.definitionJson, 'a seeded run needs a valid recipe snapshot').not.toBeNull();
  const runId = randomUUID();
  const base = Date.now() - 1_000;
  const at = (offset: number) => new Date(base + offset).toISOString();
  const usage = run.usage ?? { costUsd: 0, tokens: 0, stageExecutions: run.stages.filter((stage) => stage.status === 'succeeded').length };
  const db = openFixtureDb(manifest.dbPath);
  try {
    db.transaction(() => {
      db.prepare(`INSERT INTO recipe_workflow_runs (id,recipe_id,owner_user_id,definition_json,input_json,status,
        usage_cost_usd,usage_tokens,stage_execution_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        runId, seeded.recipeId, seeded.ownerUserId, seeded.definitionJson, '{}', run.status,
        usage.costUsd, usage.tokens, usage.stageExecutions, at(0), at(0),
      );
      run.stages.forEach((stage, index) => {
        const started = stage.status === 'pending' ? null : at(index + 1);
        db.prepare(`INSERT INTO recipe_workflow_stage_executions (id,run_id,stage_id,item_key,item_id,status,attempt_id,
          attempt_count,profile_id,outcome,output_json,started_at,completed_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          randomUUID(), runId, stage.stageId, stage.itemKey ?? '', stage.itemId ?? '', stage.status,
          started ? randomUUID() : null, started ? 1 : 0, started ? NO_PROFILE : null, stage.outcome ?? null,
          stage.output ? JSON.stringify(stage.output) : null, started, stage.status === 'succeeded' ? started : null,
          at(index + 1), at(index + 1),
        );
      });
    })();
  } finally {
    db.close();
  }
  expect(runRows(runId)).toEqual([expect.objectContaining({ id: runId, recipe_id: seeded.recipeId, status: run.status })]);
  expect(stageRows(runId)).toHaveLength(run.stages.length);
  return runId;
}

export async function startRun(api: ObservedApi, seeded: Seeded, input?: Record<string, string>) {
  return await api.fetch('/agent-workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recipeId: seeded.recipeId, ...(input ? { input } : {}) }),
  });
}

export async function waitForRun(api: ObservedApi, runId: string, done: (dto: WorkflowDto) => boolean, timeoutMs: number, want: string) {
  const deadline = Date.now() + timeoutMs;
  let latest = await api.json<WorkflowDto>(`/agent-workflows/${runId}`);
  while (!done(latest) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    latest = await api.json<WorkflowDto>(`/agent-workflows/${runId}`);
  }
  if (!done(latest)) throw new Error(`Workflow ${runId} remained ${latest.status} instead of ${want}: ${JSON.stringify(latest.stages)}`);
  return latest;
}

/** Cancel each nonce run still live, hard-delete only sessions bound to it, then delete the recipe (cascading its runs). */
export async function cleanup(api: ObservedApi, recipes: Seeded[]) {
  const errors: unknown[] = [];
  for (const seeded of recipes) {
    try {
      for (const runId of recipeRunIds(seeded.recipeId)) {
        const [run] = runRows(runId);
        if (!terminalStatuses.has(String(run.status))) {
          expect((await api.fetch(`/agent-workflows/${runId}/cancel`, { method: 'POST' })).status).toBe(202);
        }
        for (const session of boundSessions(runId)) {
          expect(String(session.name), 'refusing to delete a session not named for this nonce run').toMatch(new RegExp(`^Workflow ${runId} · `));
          expect((await api.fetch(`/agent-sessions/${encodeURIComponent(String(session.id))}/hard`, { method: 'DELETE' })).status).toBe(204);
        }
        expect(boundSessions(runId)).toEqual([]);
      }
      expectRecipeUnchanged(seeded);
      expect((await api.fetch(`/agent-cookbook/${seeded.recipeId}`, { method: 'DELETE' })).status).toBe(204);
      expect(localRows('SELECT id FROM agent_cookbook WHERE id=?', seeded.recipeId)).toEqual([]);
      expect(recipeRunIds(seeded.recipeId)).toEqual([]);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}

// Same gate as packaged-ai-gap-recipe-workflow.spec.ts: only a disposable fixture run with the workflow flag exported.
const gateOpen = Boolean(manifestPath) && process.env.RHYTHM_RECIPE_WORKFLOWS_ENABLED === 'true' && process.env.RHYTHM_LOCAL_SMOKE !== '1';
export function workflowTest(title: string, body: (fixtures: { page: Page; packaged: PackagedApp }) => Promise<void>) {
  if (!gateOpen) {
    unverified(title, () => {
      throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest, RHYTHM_RECIPE_WORKFLOWS_ENABLED=true, and RHYTHM_LOCAL_SMOKE!=1 are required');
    });
  } else test(title, async ({ page, packaged }) => body({ page, packaged }));
}
