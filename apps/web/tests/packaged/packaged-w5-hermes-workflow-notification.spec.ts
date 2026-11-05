import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, localRows, OwnedRecords, test } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { crossPrivacyPermissionDenied } from './helpers/cross-01-privacy';
import { hermesDesktop, hermesGuests, hermesHistoryIds, observeGuestErrors, waitForHermesUsable } from './helpers/w2-companions-fixture';
import {
  cleanup, openWorkflowApi, runRows, seedRecipe, stageRows, startRun, terminalStatuses, waitForRun, workflowTest, type Seeded,
} from './helpers/w5-recipe-workflow';
import { W3ScriptedTransport, type W3Step } from './helpers/w3-sessions-transport';

type InboxEvent = {
  version: 1; eventId: string; cursor: number; sessionId: string; hermesSessionId: string;
  workflowId: string; kind: string; text: string; referenceId: string | null; state: string;
};

async function retireHermesThroughShell(page: Page) {
  const previous = hermesGuests(page);
  await page.goto('rhythm://app/index.html#/settings');
  await page.reload();
  await waitForSignedIn(page);
  await expect.poll(() => previous.every(guest => guest.isClosed()), { timeout: 60_000 }).toBe(true);
  expect(hermesGuests(page)).toEqual([]);
}

test.use({ trace: 'off', video: 'off', screenshot: 'off' });

workflowTest('[AI GAP:HERMES-03] an owned workflow completion presents once in the embedded Hermes inbox and never replays after ACK @tier:no-model', async ({ page }) => {
  // Regression caught: replay duplicates a workflow notification, the signed guest misses its owned event,
  // or a fresh embedded document presents it again after the visible ACK.
  test.setTimeout(600_000);
  const { api, manifest } = await openWorkflowApi(page);
  expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
  expect(process.env.RHYTHM_FEATURE_MODEL).not.toBe('1');
  expect(manifest.syntheticActor?.modelLoan).toBeUndefined();
  const history = (manifest.syntheticActor as { hermesIntentSessions?: { ownedSessionId: string } }).hermesIntentSessions;
  if (!history || !/^smoke-[a-f0-9-]{36}$/.test(history.ownedSessionId)) {
    throw new Error('UNVERIFIED: the bundled Hermes fixture must supply its exact saved conversation ID');
  }
  const hermesSessionId = history.ownedSessionId;
  const nonce = randomUUID();
  const instruction = 'Owned workflow notification control ' + nonce;
  const transport = new W3ScriptedTransport(api);
  const control = new OwnedRecords(page, 'sessions', 'Hermes fresh inbox read control');
  const recipes: Seeded[] = [];
  const failures: unknown[] = [];
  const guests = observeGuestErrors(page, /^file:.*hermes-desktop/);
  let turn: W3Step | undefined;
  let runId: string | undefined;
  let workflowSessionId: string | undefined;
  let controlSessionId: string | undefined;
  const bindV1 = async (sessionId: string, workflowId: string) => {
    const response = await api.fetch('/hermes-notify/origins', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, hermesSessionId, workflowId }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ version: 1 });
  };
  const inbox = async (workflowId: string) => {
    const reply = await api.json<{ version: number; events: InboxEvent[] }>('/hermes-notify/events?after=0');
    expect(reply.version).toBe(1);
    expect(reply.events.length, 'isolated inbox read must fit on one page').toBeLessThan(100);
    return reply.events.filter(event => event.workflowId === workflowId);
  };

  try {
    await control.open();
    control.directory = await mkdtemp(path.join(manifest.fixtureRoot, 'hermes-inbox-control-'));
    const replayControl = await control.create(' inert session');
    expect(replayControl.ownerUserId).toBe(manifest.ownerUserId);
    controlSessionId = replayControl.id;

    if (hermesGuests(page).length) await retireHermesThroughShell(page);
    await transport.start('[smoke] Hermes workflow notification');
    const provider = { providerId: transport.providerId, modelId: transport.modelId };
    const seeded = seedRecipe(manifest, 'Hermes notification', {
      schemaVersion: 1, entryStageId: 'notify',
      budgets: { maxCostUsd: 1, maxTokens: 10_000, maxWallTimeMs: 240_000, maxStageExecutions: 2 },
      stages: [{ id: 'notify', kind: 'agent', profileId: transport.profileId, provider, terminal: true,
        inputs: { instruction: { source: 'runInput', key: 'instruction', type: 'string' } },
        output: { fields: { outcome: 'string' } } }],
    });
    recipes.push(seeded);
    turn = transport.script(instruction, '{"outcome":"pass"}', { hold: true,
      usage: { prompt_tokens: 100, completion_tokens: 10 } });
    const started = await startRun(api, seeded, { instruction });
    expect(started.status).toBe(202);
    const run = await started.json() as { runId: string };
    expect(run.runId).toMatch(/^[a-f0-9-]{36}$/);
    runId = run.runId;
    await expect.poll(() => turn!.served, { timeout: 120_000 }).toBe(1);
    const stages = stageRows(run.runId);
    expect(stages).toHaveLength(1);
    const [stage] = stages;
    expect(stage).toMatchObject({ stage_id: 'notify', status: 'running', attempt_count: 1,
      attempt_id: expect.any(String), provisional_session_id: expect.any(String), committed_session_id: null });
    const sessionId = String(stage.provisional_session_id);
    workflowSessionId = sessionId;
    expect(localRows('SELECT id,owner_user_id,sdk_session_id,workflow_run_id,workflow_stage_execution_id FROM agent_sessions WHERE id=?', sessionId))
      .toEqual([{ id: sessionId, owner_user_id: manifest.ownerUserId, sdk_session_id: expect.stringMatching(/\S/),
        workflow_run_id: run.runId, workflow_stage_execution_id: stage.id }]);
    await bindV1(sessionId, run.runId);
    turn.release();

    expect(await waitForRun(api, run.runId, dto => terminalStatuses.has(dto.status), 90_000, 'a terminal workflow'))
      .toMatchObject({ runId: run.runId, recipeId: seeded.recipeId, status: 'succeeded', pendingApprovalId: null });
    expect(runRows(run.runId)).toEqual([expect.objectContaining({ status: 'succeeded', stage_execution_count: 1 })]);
    expect(stageRows(run.runId)).toEqual([expect.objectContaining({ id: stage.id, status: 'succeeded', attempt_count: 1,
      provisional_session_id: sessionId, committed_session_id: sessionId })]);
    expect(localRows('SELECT observed_provider_id,observed_model_id FROM recipe_workflow_stage_executions WHERE id=?', stage.id))
      .toEqual([{ observed_provider_id: provider.providerId, observed_model_id: provider.modelId }]);
    expect(turn.requests).toBe(1);
    expect(transport.unexpected).toEqual([]);
    expect(transport.unauthorized).toBe(0);

    const completion = (events: InboxEvent[]) => events.filter(event => event.kind === 'completion');
    const first = completion(await inbox(run.runId));
    expect(first).toEqual([{ version: 1, eventId: expect.stringMatching(/^[a-f0-9-]{36}$/), cursor: expect.any(Number),
      sessionId, hermesSessionId, workflowId: run.runId, kind: 'completion',
      text: 'Rhythm workflow succeeded: 1 settled, 0 awaiting.', referenceId: null, state: 'pending' }]);
    expect(completion(await inbox(run.runId))).toEqual(first);

    const event = first[0]!;
    const durable = () => localRows([
      'SELECT e.event_id AS eventId,e.cursor,e.session_id AS sessionId,e.source_key AS sourceKey,e.state,',
      'o.owner_user_id AS ownerUserId,o.hermes_session_id AS hermesSessionId,o.workflow_id AS workflowId',
      'FROM hermes_notify_events e JOIN hermes_notify_origins o ON e.session_id=o.session_id',
      "WHERE o.workflow_id=? AND e.kind='completion'",
    ].join(' '), run.runId);
    const pending = { eventId: event.eventId, cursor: event.cursor, sessionId, sourceKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      ownerUserId: manifest.ownerUserId, hermesSessionId, workflowId: run.runId, state: 'pending' };
    expect(durable()).toEqual([pending]);
    const [record] = durable();

    const guest = await hermesDesktop(page);
    await waitForHermesUsable(guest);
    expect(await hermesHistoryIds(guest)).toContain(hermesSessionId);
    const article = (desktop: Page, id: string) => desktop.locator('article[data-rhythm-event-id="' + id + '"]');
    const completionCard = article(guest, event.eventId);
    await expect(completionCard).toHaveCount(1, { timeout: 45_000 });
    await completionCard.scrollIntoViewIfNeeded();
    await page.bringToFront();
    await guest.bringToFront();
    const retry = completionCard.getByRole('button', { name: 'Retry presentation', exact: true });
    if (await retry.isVisible()) await retry.click();
    await expect(completionCard).toBeVisible();
    await expect(completionCard).toHaveText(event.text);
    const acknowledged = [{ ...record, state: 'visible' }];
    await expect.poll(durable, { timeout: 30_000, message: 'only the actual guest may ACK the painted card' }).toEqual(acknowledged);
    expect(completion(await inbox(run.runId))).toEqual([]);
    await expect(completionCard).toHaveCount(1);

    await retireHermesThroughShell(page);
    expect(guest.isClosed()).toBe(true);
    // A different pending event makes absence in the fresh guest a meaningful check of a working inbox.
    const controlWorkflowId = 'smoke-hermes-replay-' + nonce;
    await bindV1(replayControl.id, controlWorkflowId);
    const controlEvents = await inbox(controlWorkflowId);
    expect(controlEvents).toHaveLength(1);
    const [linked] = controlEvents;
    expect(linked).toMatchObject({ eventId: expect.stringMatching(/^[a-f0-9-]{36}$/), sessionId: replayControl.id,
      workflowId: controlWorkflowId, hermesSessionId, kind: 'progress', text: 'Rhythm session linked.', state: 'pending' });
    const fresh = await hermesDesktop(page);
    expect(fresh).not.toBe(guest);
    await waitForHermesUsable(fresh);
    expect(await hermesHistoryIds(fresh)).toContain(hermesSessionId);
    await expect(article(fresh, linked!.eventId)).toHaveCount(1, { timeout: 45_000 });
    await expect(article(fresh, linked!.eventId)).toBeVisible();
    // A painted card can precede its asynchronous visibility ACK. Settle
    // the positive control before removing its owned rows during teardown.
    await expect.poll(() => localRows(
      'SELECT state FROM hermes_notify_events WHERE event_id=? AND session_id=?',
      linked!.eventId, replayControl.id,
    ), { timeout: 30_000, message: 'Fresh guest ACK must settle before cleanup' }).toEqual([{ state: 'visible' }]);
    await expect(article(fresh, event.eventId)).toHaveCount(0);
    await expect(fresh.locator('article[data-rhythm-event-id]').filter({ hasText: event.text })).toHaveCount(0);
    expect(completion(await inbox(run.runId))).toEqual([]);
    expect(durable()).toEqual(acknowledged);
    await retireHermesThroughShell(page);
    expect(fresh.isClosed()).toBe(true);
  } catch (error) {
    failures.push(error);
  } finally {
    guests.stop();
    if (guests.errors.length) failures.push(new AggregateError(guests.errors, 'Unexpected Hermes guest renderer errors'));
    if (!crossPrivacyPermissionDenied(new AggregateError(failures))) {
      try {
        turn?.release();
        await cleanup(api, recipes);
        await control.cleanup();
        await transport.cleanup();
        if (runId) expect(localRows('SELECT session_id FROM hermes_notify_origins WHERE workflow_id=?', runId)).toEqual([]);
        for (const sessionId of [workflowSessionId, controlSessionId].filter(Boolean)) {
          expect(localRows('SELECT session_id FROM hermes_notify_origins WHERE session_id=?', sessionId)).toEqual([]);
          expect(localRows('SELECT event_id FROM hermes_notify_events WHERE session_id=?', sessionId)).toEqual([]);
        }
      } catch (error) { failures.push(error); }
    }
  }
  if (failures.length) throw new AggregateError(failures, crossPrivacyPermissionDenied(new AggregateError(failures))
    ? 'Permission denied: STOP; owned workflow notification fixture retained' : 'Workflow notification behavior or cleanup failed');
});
