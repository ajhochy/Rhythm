import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test as unverified, type Page } from '@playwright/test';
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
    outcome: string | null;
  }>;
};
type Manifest = ReturnType<typeof readQualificationFixture>['manifest'];
type Seeded = { recipeId: string; title: string; definitionJson: string; ownerUserId: number };

const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const terminalStatuses = new Set(['succeeded', 'failed', 'budget_exhausted', 'workflow_disabled', 'cancelled']);
// The server heartbeat interval (recipe_workflow_heartbeat.ts HEARTBEAT_MS) plus a margin.
const heartbeatMs = 5_250;
const runColumns = 'id,recipe_id,status,pending_approval_id,stage_execution_count,cancelled_at';
const stageColumns = `id,run_id,stage_id,item_key,item_id,status,outcome,output_json,attempt_count,
  provisional_session_id,committed_session_id`;

const approvalWorkflow = (budgets: Record<string, number>) => ({
  schemaVersion: 1,
  entryStageId: 'approval',
  budgets,
  stages: [
    { id: 'approval', kind: 'approval', inputs: {}, onApprove: 'done', onReject: 'done' },
    // No approve/reject route exists, so this agent stage is unreachable: these no-model runs can never dispatch.
    { id: 'done', kind: 'agent', profileId: 'unused-by-this-fixture', terminal: true, inputs: {}, output: { fields: {} } },
  ],
});
const frontierWorkflow = approvalWorkflow({ maxCostUsd: 1, maxTokens: 1, maxWallTimeMs: 60_000, maxStageExecutions: 1 });
const wallTimeWorkflow = approvalWorkflow({ maxCostUsd: 1, maxTokens: 1, maxWallTimeMs: 1, maxStageExecutions: 1 });
const verdictWorkflow = {
  schemaVersion: 1,
  entryStageId: 'verdict',
  budgets: { maxCostUsd: 5, maxTokens: 1_000_000, maxWallTimeMs: 240_000, maxStageExecutions: 2 },
  stages: [
    { id: 'verdict', kind: 'agent', profileId: 'coding-agent',
      inputs: { instruction: { source: 'runInput', key: 'instruction', type: 'string' } },
      output: { fields: { outcome: 'string' } }, next: 'route' },
    { id: 'route', kind: 'gate', producerStageId: 'verdict', branches: { pass: 'finish', fail: 'finish' }, onInvalid: 'finish' },
    { id: 'finish', kind: 'agent', profileId: 'coding-agent',
      inputs: { verdict: { source: 'stageOutput', stageId: 'verdict', field: 'outcome', type: 'string' } },
      output: { fields: { outcome: 'string' } }, terminal: true },
  ],
};
const cancelWorkflow = {
  schemaVersion: 1,
  entryStageId: 'draft',
  budgets: { maxCostUsd: 5, maxTokens: 1_000_000, maxWallTimeMs: 240_000, maxStageExecutions: 2 },
  stages: [
    { id: 'draft', kind: 'agent', profileId: 'coding-agent',
      inputs: { instruction: { source: 'runInput', key: 'instruction', type: 'string' } },
      output: { fields: { outcome: 'string' } }, next: 'finish' },
    { id: 'finish', kind: 'agent', profileId: 'coding-agent', inputs: {}, output: { fields: { outcome: 'string' } }, terminal: true },
  ],
};

function openFixtureDb(dbPath: string): WritableDb {
  const Database = requireApi('better-sqlite3') as new (
    path: string,
    options: { fileMustExist: true },
  ) => WritableDb;
  return new Database(dbPath, { fileMustExist: true });
}

const runRows = (runId: string) => localRows(`SELECT ${runColumns} FROM recipe_workflow_runs WHERE id=?`, runId);
const stageRows = (runId: string) =>
  // rowid breaks created_at ties in insertion order, as the repository's listStageExecutions does: the gate
  // writes its successor in the same millisecond it was itself created, and a random-UUID tie-break then
  // swaps route and finish.
  localRows(`SELECT ${stageColumns} FROM recipe_workflow_stage_executions WHERE run_id=? ORDER BY created_at,rowid`, runId);
const boundSessions = (runId: string) => localRows(
  'SELECT id,name,profile_id,status,sdk_session_id,workflow_stage_execution_id FROM agent_sessions WHERE workflow_run_id=? ORDER BY created_at,id',
  runId,
);

/** The real Cookbook surface supplies the API origin and the synthetic actor's bearer. */
async function openWorkflowApi(page: Page): Promise<{ api: ObservedApi; manifest: Manifest }> {
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'UNVERIFIED: durable workflow coverage requires a synthetic actor').toBeDefined();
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
  return { api, manifest };
}

// No create route accepts definitionJson (agentCookbookController.create ignores it), so a v1 recipe is
// seeded into the disposable fixture DB. Everything after this goes through the real routes and heartbeat.
function seedRecipe(manifest: Manifest, label: string, definition: object): Seeded {
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const seeded = {
    recipeId: `smoke-workflow-${nonce}`,
    title: `[smoke] workflow ${label} ${nonce}`,
    definitionJson: JSON.stringify(definition),
    ownerUserId: manifest.ownerUserId,
  };
  const now = new Date().toISOString();
  const db = openFixtureDb(manifest.dbPath);
  try {
    expect(db.prepare('SELECT id FROM agent_cookbook WHERE id=?').get(seeded.recipeId)).toBeUndefined();
    db.prepare(`INSERT INTO agent_cookbook
      (id,title,description,steps_json,bound_config_id,owner_user_id,schema_version,definition_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      seeded.recipeId, seeded.title, `[smoke] ${label}`, '[]', null, seeded.ownerUserId, 1, seeded.definitionJson, now, now,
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
      id: seeded.recipeId,
      title: seeded.title,
      owner_user_id: seeded.ownerUserId,
      schema_version: 1,
      definition_json: seeded.definitionJson,
    }]);
}

async function startRun(api: ObservedApi, seeded: Seeded, input?: Record<string, string>): Promise<string> {
  const started = await api.fetch('/agent-workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recipeId: seeded.recipeId, ...(input ? { input } : {}) }),
  });
  expect(started.status).toBe(202);
  const body = await started.json() as { runId: string; status: string };
  expect(body).toMatchObject({ runId: expect.any(String), status: 'pending' });
  expect(runRows(body.runId)).toMatchObject([{ id: body.runId, recipe_id: seeded.recipeId }]);
  return body.runId;
}

async function waitForRun(api: ObservedApi, runId: string, done: (dto: WorkflowDto) => boolean, timeoutMs: number, want: string) {
  const deadline = Date.now() + timeoutMs;
  let latest = await api.json<WorkflowDto>(`/agent-workflows/${runId}`);
  while (!done(latest) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    latest = await api.json<WorkflowDto>(`/agent-workflows/${runId}`);
  }
  if (!done(latest)) throw new Error(`Workflow ${runId} remained ${latest.status} instead of ${want}: ${JSON.stringify(latest.stages)}`);
  return latest;
}

async function cancelRun(api: ObservedApi, runId: string) {
  const response = await api.fetch(`/agent-workflows/${runId}/cancel`, { method: 'POST' });
  expect(response.status).toBe(202);
  return await response.json() as { runId: string; status: string };
}

/** Stop a nonce run, hard-delete only sessions bound to it, then delete the recipe (cascading its runs). */
async function cleanup(api: ObservedApi, seeded: Seeded | null, runIds: string[]) {
  if (!seeded) return;
  for (const runId of runIds) {
    const [run] = runRows(runId);
    expect(run?.recipe_id, 'refusing to clean up a run this nonce recipe did not start').toBe(seeded.recipeId);
    if (!terminalStatuses.has(String(run.status))) await cancelRun(api, runId);
    for (const session of boundSessions(runId)) {
      expect(String(session.name), 'refusing to delete a session not named for this nonce run').toMatch(new RegExp(`^Workflow ${runId} · `));
      const removed = await api.fetch(`/agent-sessions/${encodeURIComponent(String(session.id))}/hard`, { method: 'DELETE' });
      expect(removed.status, 'nonce workflow session cleanup must use the normal API').toBe(204);
    }
    expect(boundSessions(runId)).toEqual([]);
  }
  expectRecipeUnchanged(seeded);
  const removed = await api.fetch(`/agent-cookbook/${seeded.recipeId}`, { method: 'DELETE' });
  expect(removed.status, 'nonce workflow recipe cleanup must use the normal API').toBe(204);
  expect(localRows('SELECT id FROM agent_cookbook WHERE id=?', seeded.recipeId)).toEqual([]);
  expect(localRows('SELECT id FROM recipe_workflow_runs WHERE recipe_id=?', seeded.recipeId)).toEqual([]);
  for (const runId of runIds) {
    expect(runRows(runId)).toEqual([]);
    expect(stageRows(runId)).toEqual([]);
  }
}

function modelOptIn() {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: workflow agent stages require RHYTHM_FEATURE_MODEL=1').toBe('1');
}

// These gates keep an ordinary smoke from launching a packaged app with a real profile or enabling a workflow implicitly.
// tools/testing/run_packaged_ai.mjs must export RHYTHM_RECIPE_WORKFLOWS_ENABLED=true with the fixture manifest; the
// packaged app inherits it through packagedLaunchEnvironment -> Electron buildEnvironment -> api_server env.
const gateOpen = Boolean(manifestPath) && process.env.RHYTHM_RECIPE_WORKFLOWS_ENABLED === 'true' && process.env.RHYTHM_LOCAL_SMOKE !== '1';
function workflowTest(title: string, body: (page: Page) => Promise<void>) {
  if (!gateOpen) {
    unverified(title, () => {
      throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest, RHYTHM_RECIPE_WORKFLOWS_ENABLED=true, and RHYTHM_LOCAL_SMOKE!=1 are required');
    });
  } else test(title, async ({ page }) => body(page));
}

workflowTest('[AI recipes] packaged heartbeat persists one approval frontier without a model @tier:no-model', async (page) => {
  // Catches a workflow persisted by POST but never advanced, or advanced twice, by the packaged server heartbeat.
  const { api, manifest } = await openWorkflowApi(page);
  let seeded: Seeded | null = null;
  const runIds: string[] = [];
  try {
    seeded = seedRecipe(manifest, 'heartbeat', frontierWorkflow);
    const runId = await startRun(api, seeded);
    runIds.push(runId);

    const frontier = await waitForRun(api, runId, (dto) => dto.status === 'blocked_approval', 15_000, 'its durable approval frontier');
    expect(frontier).toMatchObject({
      version: 1,
      runId,
      recipeId: seeded.recipeId,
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

    const durableRun = runRows(runId);
    const durableStages = stageRows(runId);
    expect(durableRun).toEqual([{
      id: runId,
      recipe_id: seeded.recipeId,
      status: 'blocked_approval',
      pending_approval_id: frontier.pendingApprovalId,
      stage_execution_count: 0,
      cancelled_at: null,
    }]);
    expect(durableStages).toEqual([{
      id: frontier.pendingApprovalId,
      run_id: runId,
      stage_id: 'approval',
      item_key: '',
      item_id: '',
      status: 'blocked_approval',
      outcome: null,
      output_json: null,
      attempt_count: 0,
      provisional_session_id: null,
      committed_session_id: null,
    }]);
    expect(boundSessions(runId)).toEqual([]);

    // Let a recurring heartbeat sweep run after the immediate enqueue; it must not create another stage or dispatch.
    await page.waitForTimeout(heartbeatMs);
    expect(runRows(runId)).toEqual(durableRun);
    expect(stageRows(runId)).toEqual(durableStages);
    expect(boundSessions(runId)).toEqual([]);

    // The worker fixture exposes no safe process relaunch; a renderer reload still proves the state was not renderer-local.
    await page.reload();
    expect(await api.json<WorkflowDto>(`/agent-workflows/${runId}`)).toMatchObject({
      runId,
      recipeId: seeded.recipeId,
      status: 'blocked_approval',
      pendingApprovalId: frontier.pendingApprovalId,
    });
  } finally {
    await cleanup(api, seeded, runIds);
  }
});

workflowTest('[AI recipes] cancel fences an approval-blocked run durably and idempotently without a model @tier:no-model', async (page) => {
  // Regression caught: a cancel that answers 202 but leaves the run or its stage non-terminal, a second cancel
  // that rewrites the terminal state, or a later heartbeat that revives a cancelled run.
  const { api, manifest } = await openWorkflowApi(page);
  let seeded: Seeded | null = null;
  const runIds: string[] = [];
  try {
    seeded = seedRecipe(manifest, 'cancel', frontierWorkflow);
    const runId = await startRun(api, seeded);
    runIds.push(runId);
    const frontier = await waitForRun(api, runId, (dto) => dto.status === 'blocked_approval', 15_000, 'its durable approval frontier');

    expect(await cancelRun(api, runId)).toEqual({ runId, status: 'cancelled' });
    const [cancelledRun] = runRows(runId);
    expect(cancelledRun).toMatchObject({ id: runId, status: 'cancelled', stage_execution_count: 0 });
    expect(Date.parse(String(cancelledRun.cancelled_at)), 'cancel must stamp cancelled_at').not.toBeNaN();
    expect(stageRows(runId)).toEqual([expect.objectContaining({
      id: frontier.pendingApprovalId, stage_id: 'approval', status: 'cancelled', attempt_count: 0, provisional_session_id: null,
    })]);
    const afterCancel = { run: runRows(runId), stages: stageRows(runId) };
    expect(await api.json<WorkflowDto>(`/agent-workflows/${runId}`)).toMatchObject({
      runId, status: 'cancelled', stages: [expect.objectContaining({ stageId: 'approval', status: 'cancelled' })],
    });

    // Idempotent: the second cancel reports the same terminal state and writes nothing.
    expect(await cancelRun(api, runId)).toEqual({ runId, status: 'cancelled' });
    expect(runRows(runId)).toEqual(afterCancel.run);
    expect(stageRows(runId)).toEqual(afterCancel.stages);

    await page.waitForTimeout(heartbeatMs);
    expect(runRows(runId)).toEqual(afterCancel.run);
    expect(stageRows(runId)).toEqual(afterCancel.stages);
    expect(boundSessions(runId)).toEqual([]);
  } finally {
    await cleanup(api, seeded, runIds);
  }
});

workflowTest('[AI recipes] wall-time budget exhausts a run before any dispatch without a model @tier:no-model', async (page) => {
  // Regression caught: a run already past maxWallTimeMs left non-terminal or advanced by the heartbeat, or a
  // cancel that overwrites the budget_exhausted outcome.
  const { api, manifest } = await openWorkflowApi(page);
  let seeded: Seeded | null = null;
  const runIds: string[] = [];
  try {
    seeded = seedRecipe(manifest, 'budget', wallTimeWorkflow);
    const runId = await startRun(api, seeded);
    runIds.push(runId);
    // The first tick may land in the same millisecond as createRun; the next heartbeat then exhausts it.
    const exhausted = await waitForRun(api, runId, (dto) => terminalStatuses.has(dto.status), 15_000, 'a terminal budget state');
    expect(exhausted.status).toBe('budget_exhausted');
    expect(runRows(runId)).toEqual([expect.objectContaining({
      id: runId, status: 'budget_exhausted', stage_execution_count: 0, cancelled_at: null,
    })]);
    const stages = stageRows(runId);
    expect(stages).toHaveLength(1);
    // Budget exhaustion closes the still-open occurrence, as cancel and flag-off do.
    expect(stages[0]).toMatchObject({
      stage_id: 'approval', status: 'cancelled', attempt_count: 0, provisional_session_id: null, committed_session_id: null,
    });
    expect(boundSessions(runId)).toEqual([]);

    // A terminal run is never rewritten by cancel; the route reports the existing outcome.
    expect(await cancelRun(api, runId)).toEqual({ runId, status: 'budget_exhausted' });
    await page.waitForTimeout(heartbeatMs);
    expect(runRows(runId)).toEqual([expect.objectContaining({ id: runId, status: 'budget_exhausted', cancelled_at: null })]);
    expect(stageRows(runId)).toEqual(stages);
    expect(boundSessions(runId)).toEqual([]);
  } finally {
    await cleanup(api, seeded, runIds);
  }
});

workflowTest('[AI recipes] heartbeat dispatches agent stages into bound sessions and routes the stored verdict @tier:paid-model', async (page) => {
  // Regression caught: a stage that succeeds without a committed engine session, a verdict that never reaches
  // the gate, a duplicate dispatch per stage, or a stage that ignores its declared profile.
  test.setTimeout(330_000);
  modelOptIn();
  const { api, manifest } = await openWorkflowApi(page);
  let seeded: Seeded | null = null;
  const runIds: string[] = [];
  try {
    seeded = seedRecipe(manifest, 'verdict', verdictWorkflow);
    const runId = await startRun(api, seeded, {
      instruction: 'Do not use tools. Set outcome to the lowercase string pass. Reply with the JSON object only, no code fence.',
    });
    runIds.push(runId);
    const finished = await waitForRun(api, runId, (dto) => terminalStatuses.has(dto.status), 270_000, 'a terminal state');
    expect(finished.status, JSON.stringify(finished.stages)).toBe('succeeded');
    // The terminal stage's own outcome is free text from the model; only its completion is part of the contract.
    expect(finished.stages.map(({ stageId, status, outcome }) => ({ stageId, status, outcome: stageId === 'finish' ? '-' : outcome })))
      .toEqual([
        { stageId: 'verdict', status: 'succeeded', outcome: 'pass' },
        { stageId: 'route', status: 'succeeded', outcome: 'pass' },
        { stageId: 'finish', status: 'succeeded', outcome: '-' },
      ]);

    expect(runRows(runId)).toEqual([expect.objectContaining({ id: runId, status: 'succeeded', stage_execution_count: 2 })]);
    const [verdict, route, finish] = stageRows(runId);
    expect(JSON.parse(String(verdict.output_json))).toMatchObject({ outcome: 'pass' });
    for (const agentStage of [verdict, finish]) {
      expect(agentStage).toMatchObject({ status: 'succeeded', attempt_count: 1, committed_session_id: expect.any(String) });
      expect(agentStage.committed_session_id).toBe(agentStage.provisional_session_id);
    }
    expect(route).toMatchObject({ stage_id: 'route', attempt_count: 1, provisional_session_id: null, committed_session_id: null });

    // Exactly one bound session per agent stage, each the stage's committed session, running the stage's declared profile.
    expect(boundSessions(runId).map(({ id, name, profile_id, workflow_stage_execution_id }) =>
      ({ id, name, profile_id, workflow_stage_execution_id }))).toEqual([
      { id: verdict.committed_session_id, name: `Workflow ${runId} · verdict`, profile_id: 'coding-agent', workflow_stage_execution_id: verdict.id },
      { id: finish.committed_session_id, name: `Workflow ${runId} · finish`, profile_id: 'coding-agent', workflow_stage_execution_id: finish.id },
    ]);
    const transcript = await api.json<{ messages: Array<{ role: string; rawText: string }> }>(`/agent-sessions/${verdict.committed_session_id}`);
    expect(transcript.messages.some((message) => message.role === 'output' && /"outcome"\s*:\s*"pass"/.test(message.rawText))).toBe(true);
  } finally {
    await cleanup(api, seeded, runIds);
  }
});

workflowTest('[AI recipes] cancel during a running agent stage stays cancelled after the aborted turn settles @tier:paid-model', async (page) => {
  // Regression caught: the aborted AgentRunner turn returning into processAgent and overwriting the cancelled
  // run/stage with failed (or succeeded), or advancing a cancelled run to its next stage.
  test.setTimeout(300_000);
  modelOptIn();
  const { api, manifest } = await openWorkflowApi(page);
  let seeded: Seeded | null = null;
  const runIds: string[] = [];
  try {
    seeded = seedRecipe(manifest, 'running-cancel', cancelWorkflow);
    const runId = await startRun(api, seeded, {
      instruction: 'Do not use tools. Put a 600-word essay about rivers in the outcome field.',
    });
    runIds.push(runId);
    // Cancel only once the engine turn exists, so the abort reaches a real in-flight prompt. A stage that already
    // ended (e.g. AgentRunner's MCP readiness preflight refusing the profile) can never become running: fail now with it.
    for (const deadline = Date.now() + 120_000; ; await page.waitForTimeout(250)) {
      const [stage] = stageRows(runId);
      const [session] = boundSessions(runId);
      if (stage?.status === 'running' && session?.sdk_session_id && session.status === 'working') break;
      if (terminalStatuses.has(String(stage?.status)) || Date.now() > deadline) {
        throw new Error(`the draft stage never reached a running engine turn: ${JSON.stringify({ stage, session, run: runRows(runId) })}`);
      }
    }
    const [session] = boundSessions(runId);

    expect(await cancelRun(api, runId)).toEqual({ runId, status: 'cancelled' });
    expect(runRows(runId)).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    expect(stageRows(runId)).toEqual([expect.objectContaining({ stage_id: 'draft', status: 'cancelled' })]);

    await expect.poll(() => String(localRows('SELECT status FROM agent_sessions WHERE id=?', session.id)[0]?.status),
      { timeout: 120_000, intervals: [500] }).not.toMatch(/^(starting|working)$/);
    await page.waitForTimeout(heartbeatMs);
    expect(runRows(runId)).toEqual([expect.objectContaining({ id: runId, status: 'cancelled' })]);
    expect(stageRows(runId)).toEqual([expect.objectContaining({ stage_id: 'draft', status: 'cancelled' })]);
    expect(await api.json<WorkflowDto>(`/agent-workflows/${runId}`)).toMatchObject({
      status: 'cancelled', stages: [expect.objectContaining({ stageId: 'draft', status: 'cancelled' })],
    });
  } finally {
    await cleanup(api, seeded, runIds);
  }
});
