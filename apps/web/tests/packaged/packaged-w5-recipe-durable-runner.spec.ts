import { API, expect, expectOwnedApiErrorLine, expectOwnedEngineRestart, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import {
  boundSessions, cleanup, heartbeatMs, NO_PROFILE, openWorkflowApi, recipeRunIds, runRows, seedRecipe, seedRun, stageRows,
  stageSummary, startRun, terminalStatuses, waitForRun, workflowTest, type Seeded, type WorkflowDto,
} from './helpers/w5-recipe-workflow';

const TAG = '[AI GAP:recipe-workflow-durable-runner]';
const roomy = { maxCostUsd: 5, maxTokens: 1_000_000, maxWallTimeMs: 600_000, maxStageExecutions: 5 };
const agent = (id: string, next?: string) =>
  ({ id, kind: 'agent', profileId: NO_PROFILE, inputs: {}, output: { fields: { outcome: 'string' } }, ...(next ? { next } : { terminal: true }) });
const approval = (id: string, target: string) => ({ id, kind: 'approval', inputs: {}, onApprove: target, onReject: target });
const notTerminal = (dto: WorkflowDto) => dto.status !== 'running';

// approval -> draft -> gate. Only the gate's onInvalid differs between the valid control and the broken copy.
const gatedWorkflow = (onInvalid?: string) => ({
  schemaVersion: 1,
  entryStageId: 'approval',
  budgets: roomy,
  stages: [
    approval('approval', 'draft'),
    agent('draft', 'route'),
    { id: 'route', kind: 'gate', producerStageId: 'draft', branches: { pass: 'done', fail: 'done' }, ...(onInvalid ? { onInvalid } : {}) },
    agent('done'),
  ],
});

workflowTest(`${TAG} start refuses a malformed, future-schema, or prompt-only recipe and persists nothing @tier:no-model`, async ({ page }) => {
  // Regression caught: POST /agent-workflows starting a recipe whose definition_json does not parse or fails the
  // v1 validator (here: a gate with no fail-closed onInvalid), a schemaVersion 2 body, or a legacy prompt-only
  // recipe; or a refused start still writing a run/stage row the heartbeat later advances.
  const { api, manifest } = await openWorkflowApi(page);
  const recipes: Seeded[] = [];
  try {
    const control = seedRecipe(manifest, 'schema-control', gatedWorkflow('done'));
    recipes.push(control);
    const refused = [
      seedRecipe(manifest, 'schema-unparseable', '{"schemaVersion":1,"entryStageId":"approval","stages":['),
      seedRecipe(manifest, 'schema-no-oninvalid', gatedWorkflow()),
      seedRecipe(manifest, 'schema-future', { ...gatedWorkflow('done'), schemaVersion: 2 }),
      seedRecipe(manifest, 'schema-prompt-only', null, null),
    ];
    recipes.push(...refused);

    // The control differs from schema-no-oninvalid only by onInvalid, and it does start.
    expect(await api.json<{ format: string }>(`/agent-cookbook/${control.recipeId}`)).toMatchObject({ format: 'v1' });
    const started = await startRun(api, control);
    expect(started.status).toBe(202);
    const { runId } = await started.json() as { runId: string };
    expect(await waitForRun(api, runId, (dto) => dto.status === 'blocked_approval', 15_000, 'its approval frontier'))
      .toMatchObject({ recipeId: control.recipeId, status: 'blocked_approval' });

    for (const recipe of refused) {
      expect(await api.json<{ format: string }>(`/agent-cookbook/${recipe.recipeId}`), recipe.title).toMatchObject({ format: 'legacy' });
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled BAD_REQUEST POST /agent-workflows — Invalid recipe: invalid_recipe { authUserId: ${manifest.ownerUserId} }`);
      const response = await startRun(api, recipe);
      expect(response.status, recipe.title).toBe(400);
      expect(await response.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Invalid recipe: invalid_recipe' } });
      expect(recipeRunIds(recipe.recipeId), `${recipe.title} must persist no run`).toEqual([]);
    }

    // A later heartbeat sweep finds nothing to resume for any refused recipe.
    await page.waitForTimeout(heartbeatMs);
    for (const recipe of refused) expect(recipeRunIds(recipe.recipeId)).toEqual([]);
    expect(recipeRunIds(control.recipeId)).toEqual([runId]);
    expect(boundSessions(runId)).toEqual([]);
  } finally {
    await cleanup(api, recipes);
  }
});

workflowTest(`${TAG} a malformed stored verdict routes through the gate's onInvalid and never through a branch @tier:no-model`, async ({ page }) => {
  // Regression caught: a gate that treats a mis-cased "PASS" or a stored "blocked" outcome as a branch verdict
  // (fail-open to ship), records the invalid decision as succeeded, or leaves the run stuck instead of routing to
  // onInvalid. The valid "fail" control proves the same gate still routes real verdicts to their branch.
  const { api, manifest } = await openWorkflowApi(page);
  const recipes: Seeded[] = [];
  try {
    const seeded = seedRecipe(manifest, 'verdict', {
      schemaVersion: 1,
      entryStageId: 'verdict',
      budgets: roomy,
      stages: [
        agent('verdict', 'route'),
        { id: 'route', kind: 'gate', producerStageId: 'verdict', branches: { pass: 'ship', fail: 'rework' }, onInvalid: 'quarantine' },
        approval('rework', 'ship'),
        approval('quarantine', 'ship'),
        agent('ship'),
      ],
    });
    recipes.push(seeded);
    // What processAgent stores for each reply: the outcome column holds only a valid verdict, else NULL.
    const seed = (output: object, outcome: string | null) => seedRun(manifest, seeded, { status: 'running', stages: [
      { stageId: 'verdict', status: 'succeeded', output, outcome },
      { stageId: 'route', status: 'pending' },
    ] });
    const runs = {
      misCased: seed({ outcome: 'PASS' }, null),
      blocked: seed({ outcome: 'blocked' }, 'blocked'),
      validFail: seed({ outcome: 'fail' }, 'fail'),
    };

    for (const [label, runId] of Object.entries(runs)) {
      const settled = await waitForRun(api, runId, notTerminal, 15_000, 'a routed gate');
      const target = label === 'validFail' ? 'rework' : 'quarantine';
      const verdictOutcome = label === 'validFail' ? 'fail' : label === 'blocked' ? 'blocked' : null;
      expect(stageSummary(runId), label).toEqual([
        ['verdict', '', 'succeeded', verdictOutcome, 1],
        label === 'validFail' ? ['route', '', 'succeeded', 'fail', 1] : ['route', '', 'failed', null, 1],
        [target, '', 'blocked_approval', null, 0],
      ]);
      const targetRow = stageRows(runId).find((row) => row.stage_id === target)!;
      expect(settled).toMatchObject({ status: 'blocked_approval', pendingApprovalId: targetRow.id });
      expect(runRows(runId)).toEqual([expect.objectContaining({ status: 'blocked_approval', pending_approval_id: targetRow.id })]);
      expect(boundSessions(runId)).toEqual([]);
    }

    // The fail-closed decision is durable: another heartbeat neither re-evaluates the gate nor reaches "ship".
    const before = Object.values(runs).map((runId) => [runRows(runId), stageRows(runId)]);
    await page.waitForTimeout(heartbeatMs);
    expect(Object.values(runs).map((runId) => [runRows(runId), stageRows(runId)])).toEqual(before);
  } finally {
    await cleanup(api, recipes);
  }
});

workflowTest(`${TAG} a fan-out creates exactly one child per distinct item and an empty fan-out joins at once @tier:no-model`, async ({ page }) => {
  // Regression caught: a fan-out that drops, duplicates, or re-keys items (wrong item_id/item_data), re-expands on a
  // later heartbeat, joins before its children finish, or blocks forever on an empty item list.
  const { api, manifest } = await openWorkflowApi(page);
  const recipes: Seeded[] = [];
  try {
    const seeded = seedRecipe(manifest, 'fan-out', {
      schemaVersion: 1,
      entryStageId: 'list',
      budgets: roomy,
      stages: [
        { id: 'list', kind: 'agent', profileId: NO_PROFILE, inputs: {}, next: 'each',
          output: { fields: {}, items: { keyField: 'path', fields: { path: 'string', title: 'string' } } } },
        { id: 'each', kind: 'fanOut', itemsFrom: { stageId: 'list' }, itemKey: 'file', entryStageId: 'review', join: 'all', next: 'after',
          stages: [
            { id: 'review', kind: 'approval', inputs: { path: { source: 'currentItem', field: 'path', type: 'string' } },
              onApprove: 'apply', onReject: 'apply' },
            agent('apply'),
          ] },
        approval('after', 'done'),
        agent('done'),
      ],
    });
    recipes.push(seeded);
    const items = [{ path: 'a.md', title: 'A' }, { path: 'b.md', title: 'B' }, { path: 'c.md', title: 'C' }];
    const seed = (list: object[]) => seedRun(manifest, seeded, { status: 'running', stages: [
      { stageId: 'list', status: 'succeeded', output: { items: list } },
      { stageId: 'each', status: 'pending' },
    ] });
    const three = seed(items);
    const empty = seed([]);

    await waitForRun(api, three, notTerminal, 15_000, 'an expanded fan-out');
    expect(stageSummary(three)).toEqual([
      ['list', '', 'succeeded', null, 1],
      ['each', '', 'running', null, 1],
      ...items.map((item) => ['review', item.path, 'blocked_approval', null, 0]),
    ]);
    const children = stageRows(three).filter((row) => row.stage_id === 'review');
    expect(children.map((row) => [row.item_key, JSON.parse(String(row.item_data_json))])).toEqual(items.map((item) => ['file', item]));
    expect(children.map((row) => row.id)).toContain(runRows(three)[0].pending_approval_id);
    expect(runRows(three)).toEqual([expect.objectContaining({ status: 'blocked_approval' })]);

    const joined = await waitForRun(api, empty, notTerminal, 15_000, 'an empty fan-out joined');
    expect(stageSummary(empty)).toEqual([
      ['list', '', 'succeeded', null, 1],
      ['each', '', 'succeeded', null, 1],
      ['after', '', 'blocked_approval', null, 0],
    ]);
    expect(joined.pendingApprovalId).toBe(stageRows(empty).find((row) => row.stage_id === 'after')!.id);

    // Durable cardinality: later heartbeats add no child and never join a fan-out with unfinished items.
    const before = [three, empty].map((runId) => [runRows(runId), stageRows(runId)]);
    await page.waitForTimeout(heartbeatMs);
    expect([three, empty].map((runId) => [runRows(runId), stageRows(runId)])).toEqual(before);
    for (const runId of [three, empty]) expect(boundSessions(runId)).toEqual([]);
  } finally {
    await cleanup(api, recipes);
  }
});

workflowTest(`${TAG} cost, token, and stage-count budgets each stop a run before its next stage @tier:no-model`, async ({ page }) => {
  // Regression caught: maxCostUsd, maxTokens, or maxStageExecutions ignored (the next stage starts), compared with >
  // instead of >= (a run exactly at its cap continues), exhausting a run still under every cap, or an exhausted
  // run left with a live stage. Usage is seeded as a finished first stage would have recorded it.
  const { api, manifest } = await openWorkflowApi(page);
  const recipes: Seeded[] = [];
  try {
    const seeded = seedRecipe(manifest, 'budgets', {
      schemaVersion: 1,
      entryStageId: 'draft',
      budgets: { maxCostUsd: 0.5, maxTokens: 1_000, maxWallTimeMs: 600_000, maxStageExecutions: 3 },
      stages: [agent('draft', 'review'), approval('review', 'ship'), agent('ship')],
    });
    recipes.push(seeded);
    const seed = (costUsd: number, tokens: number, stageExecutions: number) => seedRun(manifest, seeded, {
      status: 'running',
      usage: { costUsd, tokens, stageExecutions },
      stages: [{ stageId: 'draft', status: 'succeeded', output: { outcome: 'pass' }, outcome: 'pass' }, { stageId: 'review', status: 'pending' }],
    });
    const capped = { cost: seed(0.5, 10, 1), tokens: seed(0.01, 1_000, 1), stages: seed(0.01, 10, 3) };
    const underEveryCap = seed(0.49, 999, 2);

    for (const [dimension, runId] of Object.entries(capped)) {
      expect((await waitForRun(api, runId, (dto) => terminalStatuses.has(dto.status), 15_000, 'budget_exhausted')).status, dimension)
        .toBe('budget_exhausted');
      expect(stageSummary(runId), dimension).toEqual([
        ['draft', '', 'succeeded', 'pass', 1],
        ['review', '', 'cancelled', null, 0],
      ]);
      expect(runRows(runId)[0]).toMatchObject({ status: 'budget_exhausted', cancelled_at: null, pending_approval_id: null });
    }
    expect(runRows(capped.cost)[0]).toMatchObject({ usage_cost_usd: 0.5, usage_tokens: 10, stage_execution_count: 1 });
    expect(runRows(capped.tokens)[0]).toMatchObject({ usage_cost_usd: 0.01, usage_tokens: 1_000, stage_execution_count: 1 });
    expect(runRows(capped.stages)[0]).toMatchObject({ usage_cost_usd: 0.01, usage_tokens: 10, stage_execution_count: 3 });

    expect((await waitForRun(api, underEveryCap, notTerminal, 15_000, 'its approval frontier')).status).toBe('blocked_approval');
    expect(stageSummary(underEveryCap)).toEqual([
      ['draft', '', 'succeeded', 'pass', 1],
      ['review', '', 'blocked_approval', null, 0],
    ]);

    const all = [...Object.values(capped), underEveryCap];
    const before = all.map((runId) => [runRows(runId), stageRows(runId)]);
    await page.waitForTimeout(heartbeatMs);
    expect(all.map((runId) => [runRows(runId), stageRows(runId)])).toEqual(before);
    for (const runId of all) expect(boundSessions(runId)).toEqual([]);
  } finally {
    await cleanup(api, recipes);
  }
});

workflowTest(`${TAG} an app restart parks an in-flight or stalled run for reconciliation and dispatches nothing twice @tier:no-model`, async ({ page, packaged }) => {
  // Regression caught: a restart that re-dispatches the stage that was running when the process died (a duplicate
  // side effect), re-runs an already committed stage, leaves the interrupted run "running" forever, or never
  // surfaces a run stalled between a committed stage and its successor. The pre-restart heartbeat check proves the
  // change comes from the boot reconciliation, not from an ordinary tick.
  test.setTimeout(360_000);
  expectOwnedEngineRestart();
  const { api, manifest } = await openWorkflowApi(page);
  const recipes: Seeded[] = [];
  try {
    const seeded = seedRecipe(manifest, 'restart', {
      schemaVersion: 1, entryStageId: 'draft', budgets: roomy, stages: [agent('draft', 'review'), agent('review')],
    });
    recipes.push(seeded);
    const committedDraft = { stageId: 'draft', status: 'succeeded', output: { outcome: 'pass' }, outcome: 'pass' } as const;
    const inFlight = seedRun(manifest, seeded, { status: 'running', stages: [committedDraft, { stageId: 'review', status: 'running' }] });
    const stalled = seedRun(manifest, seeded, { status: 'running', stages: [committedDraft] });
    const seededState = (runId: string) => ({ run: runRows(runId)[0], stages: stageRows(runId) });
    const before = { inFlight: seededState(inFlight), stalled: seededState(stalled) };

    await page.waitForTimeout(heartbeatMs);
    expect({ inFlight: seededState(inFlight), stalled: seededState(stalled) }, 'an ordinary tick leaves both runs alone').toEqual(before);

    const live = await packaged.restart();
    await waitForSignedIn(live);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });

    for (const runId of [inFlight, stalled]) {
      expect(await waitForRun(api, runId, (dto) => dto.status === 'blocked_reconciliation', 30_000, 'blocked_reconciliation'))
        .toMatchObject({ runId, status: 'blocked_reconciliation' });
    }
    // Only the interrupted occurrence changes, and only its status: same attempt, no new attempt, no session.
    // (stageRows deliberately omits updated_at, which every write bumps, so the row is compared column for column.)
    const [draftBefore, reviewBefore] = before.inFlight.stages;
    expect(stageRows(inFlight)).toEqual([draftBefore, { ...reviewBefore, status: 'blocked_reconciliation' }]);
    expect(reviewBefore).toMatchObject({ status: 'running', attempt_count: 1, provisional_session_id: null });
    expect(stageRows(stalled), 'reconciliation never fabricates the missing successor').toEqual(before.stalled.stages);
    for (const runId of [inFlight, stalled]) {
      expect(runRows(runId)[0]).toMatchObject({ status: 'blocked_reconciliation', stage_execution_count: 1, cancelled_at: null });
    }

    // After boot, the resumed heartbeat must not "recover" either run by dispatching again.
    const parked = { inFlight: seededState(inFlight), stalled: seededState(stalled) };
    await live.waitForTimeout(heartbeatMs);
    expect({ inFlight: seededState(inFlight), stalled: seededState(stalled) }).toEqual(parked);
    for (const runId of [inFlight, stalled]) expect(boundSessions(runId)).toEqual([]);
  } finally {
    await cleanup(api, recipes);
  }
});

workflowTest(`${TAG} a real stage's engine token spend is recorded and maxTokens stops the next stage @tier:paid-model`, async ({ page }) => {
  // Regression caught (PRODUCT GAP until w5-patches/B-recipe-budget-accounting.patch ships): the AgentRunner
  // dispatcher reports no cost/tokens, so usage stays 0 and maxTokens/maxCostUsd never stop a real run; on an
  // unfixed build this run spends a second model turn on "finish" and ends succeeded.
  test.setTimeout(330_000);
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: workflow agent stages require RHYTHM_FEATURE_MODEL=1').toBe('1');
  const { api, manifest } = await openWorkflowApi(page);
  const recipes: Seeded[] = [];
  try {
    const seeded = seedRecipe(manifest, 'token-budget', {
      schemaVersion: 1,
      entryStageId: 'draft',
      budgets: { maxCostUsd: 5, maxTokens: 1, maxWallTimeMs: 240_000, maxStageExecutions: 5 },
      stages: [
        { id: 'draft', kind: 'agent', profileId: 'coding-agent',
          inputs: { instruction: { source: 'runInput', key: 'instruction', type: 'string' } },
          output: { fields: { outcome: 'string' } }, next: 'finish' },
        { id: 'finish', kind: 'agent', profileId: 'coding-agent', inputs: {}, output: { fields: { outcome: 'string' } }, terminal: true },
      ],
    });
    recipes.push(seeded);
    const started = await startRun(api, seeded, {
      instruction: 'Do not use tools. Set outcome to the lowercase string pass. Reply with the JSON object only, no code fence.',
    });
    expect(started.status).toBe(202);
    const { runId } = await started.json() as { runId: string };
    const finished = await waitForRun(api, runId, (dto) => terminalStatuses.has(dto.status), 270_000, 'a terminal state');
    expect(finished.status, JSON.stringify(finished.stages)).toBe('budget_exhausted');

    const [run] = runRows(runId);
    const [draft, finish] = stageRows(runId);
    expect(run).toMatchObject({ stage_execution_count: 1 });
    expect(Number(run.usage_tokens), 'the draft turn spent engine tokens').toBeGreaterThan(0);
    expect(draft).toMatchObject({ stage_id: 'draft', status: 'succeeded', attempt_count: 1, tokens: run.usage_tokens,
      committed_session_id: expect.any(String) });
    expect(finish).toMatchObject({ stage_id: 'finish', status: 'cancelled', attempt_count: 0, provisional_session_id: null });
    expect(boundSessions(runId).map((session) => session.workflow_stage_execution_id)).toEqual([draft.id]);
  } finally {
    await cleanup(api, recipes);
  }
});
