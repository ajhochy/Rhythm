import { API_PORT, ENGINE_PORT } from './packaged-app';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ENGINE, localRows, waitForApiEngineReadiness, expectOwnedEngineRestart, expectedRevision, type ObservedApi, type OwnedRecords, type Row } from './feature-test';
import { listeningPid, waitForSignedIn } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { FIXTURE_MODEL, PRE_SDK_STOP, ROUTING_UNAVAILABLE, RouterFixtureSession, TransientGlobalOpenAiAccount, gridAttempts } from './helpers/w5-router-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const restartTitle = '[AI GAP:router-first-prompt] the first routed Auto decision is reused after a full app/runtime restart: the follow-up turn is served by the same model, account and effort with no second classification @tier:paid-model';
const pinTitle = '[AI GAP:router-first-prompt] an explicit per-session account pin set through the real PATCH route is honoured by the first routed (Auto) turn, recorded as an explicit pin in the ledger, row and Settings @tier:no-model';
const childTitle = '[AI GAP:router-first-prompt] a real engine child of a routed Auto session inherits the routed account provenance and gets no classification of its own @tier:no-model';
const failedTitle = '[AI GAP:router-first-prompt] a route whose account application fails is held unsent with no applied receipt, shown as routing-unavailable in Settings, and the next turn applies cleanly @tier:no-model';
const PROMPT = 'Extract the invented fixture names.';

type CatalogModel = { provider: string; modelId: string; authorized: boolean; visible: boolean };
type LastDecision = { sessionId: string; status: string; applied: boolean; mode: string; kind: string | null; model: string | null;
  accountId: string | null; accountSource: string | null; errorName: string | null };
type EngineMessage = { info: { role: string; providerID?: string; modelID?: string }; parts: Array<{ type: string; text?: string }> };

async function lastDecision(api: ObservedApi) {
  return (await api.json<{ decision: LastDecision }>('/agent-decisions/grid/last-decision')).decision;
}

async function openLastDecision(page: Page) {
  await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=model-routing');
  await page.getByTestId('router-group-grid-last').click();
  await page.getByTestId('grid-last-refresh').click();
  return page.getByTestId('grid-last-decision');
}

/** Same live prerequisites as packaged-model-router.spec.ts: a real Grid turn needs every reviewed candidate. */
async function requireRouterCandidates(api: ObservedApi) {
  const required = ['gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol'];
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: real router turns require RHYTHM_FEATURE_MODEL=1').toBe('1');
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor?.modelLoan, 'UNVERIFIED: bounded synthetic OpenAI model loan (with decision/grid settings) required').toBeDefined();
  const catalog = await api.json<CatalogModel[]>('/agents/models/catalog/full');
  for (const modelId of required)
    expect(catalog.find(row => row.provider === 'openai' && row.modelId === modelId)?.authorized, `UNVERIFIED: live OpenAI ${modelId} authorization is a router prerequisite`).toBe(true);
  const updates = required.filter(modelId => !catalog.some(row => row.provider === 'openai' && row.modelId === modelId && row.visible))
    .map(modelId => ({ provider: 'openai', modelId, visible: true }));
  if (updates.length) {
    const response = await api.fetch('/agent-models/visibility', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updates }) });
    expect(response.status, 'UNVERIFIED: private router candidate visibility opt-in failed').toBe(200);
  }
  const decisions = await api.json<{ catalog?: { source?: string; models?: Array<{ providerID: string; modelID: string; enabled: boolean }> } }>('/agent-decisions/config');
  expect(decisions.catalog?.source, 'UNVERIFIED: router needs a live Decisions catalog').toBe('live');
  for (const modelId of required)
    expect(decisions.catalog?.models?.find(row => row.providerID === 'openai' && row.modelID === modelId), `UNVERIFIED: Decisions must enable ${modelId}`).toMatchObject({ enabled: true });
  const config = await api.json<{ routing: { engine: string; scope: string }; features: { model_routing: string } }>('/agent-decisions/config');
  expect(config.routing, 'UNVERIFIED: the loan must enable Grid first-prompt routing').toMatchObject({ engine: 'grid', scope: 'first_prompt' });
  expect(config.features.model_routing).toBe('on');
}

async function sendTurn(page: Page, records: OwnedRecords, row: Row, prompt: string, answer: string) {
  await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('composer-input').fill(prompt);
  await page.getByTestId('composer-send').click();
  await expect(page.getByTestId('transcript').getByText(answer, { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 30_000 });
  const messages = async () => {
    const response = await fetch(`${ENGINE}/session/${row.sdkSessionId}/message?directory=${encodeURIComponent(records.directory!)}&limit=50`, { signal: AbortSignal.timeout(20_000) });
    expect(response.status).toBe(200);
    return await response.json() as EngineMessage[];
  };
  const isAnswer = (message: EngineMessage) => message.info.role === 'assistant' && message.parts.some(part => part.type === 'text' && part.text?.trim() === answer);
  await expect.poll(async () => (await messages()).some(isAnswer), { timeout: 30_000 }).toBe(true);
  return (await messages()).filter(isAnswer).at(-1)!;
}

function routedRow(id: string) {
  return localRows('SELECT provider_id,model_id,model_mode,router_decided_at,router_variant,openai_account_id,openai_account_source,anthropic_account_id,anthropic_account_source FROM agent_sessions WHERE id=?', id)[0];
}

if (!manifestPath) {
  for (const title of [restartTitle, pinTitle, childTitle, failedTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: router-first-prompt cases require an explicit disposable qualification fixture manifest'); });
} else {
  test(restartTitle, async ({ page, packaged, sessions }) => {
    // Regression caught: a restart that loses the routed decision (in-memory markers, a re-read that ignores
    // router_decided_at, a variant/account not rehydrated) re-classifies the follow-up turn, serves a different model
    // or effort, or moves the router-owned account. Reload-only coverage (packaged-model-router.spec.ts) cannot see this:
    // the API and engine processes survive a renderer reload.
    test.setTimeout(480_000);
    await sessions.open();
    await requireRouterCandidates(sessions.api!);
    const row = await sessions.create(' restart');
    expect(row.modelMode).toBe('auto');
    const first = await sendTurn(page, sessions, row, 'Convert this text to lowercase and return only the result: HELLO WORLD', 'hello world');
    const attempts = gridAttempts(String(row.id));
    expect(attempts, 'pending intent + applied receipt for one classification').toHaveLength(2);
    const applied = attempts[1].result;
    expect(applied).toMatchObject({ kind: 'route', applied: true });
    const [provider, model] = applied.model!.split('/');
    expect(first.info).toMatchObject({ providerID: provider, modelID: model });
    const before = routedRow(String(row.id));
    expect(before).toMatchObject({ provider_id: provider, model_id: model, model_mode: 'auto', router_variant: applied.effortApplied });
    expect(before.router_decided_at).toEqual(expect.any(String));
    expect(before[`${provider}_account_id`]).toBe(applied.accountId);
    expect(before[`${provider}_account_source`]).toBe('router');

    // A full quit and relaunch: new API and engine processes against the same fixture DB.
    const apiPid = listeningPid(API_PORT);
    const enginePid = listeningPid(ENGINE_PORT);
    expectOwnedEngineRestart();
    const next = await packaged.restart();
    await waitForSignedIn(next);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    expect(listeningPid(API_PORT), 'the API process must be a new one').not.toBe(apiPid);
    expect(listeningPid(ENGINE_PORT), 'the engine process must be a new one').not.toBe(enginePid);
    expect(listeningPid(API_PORT)).not.toBe('');

    await next.goto('rhythm://app/index.html#/agents');
    await next.getByTestId(`session-${row.id}`).click();
    const second = await sendTurn(next, sessions, row, 'Convert this text to lowercase and return only the result: GOODBYE WORLD', 'goodbye world');
    expect(second.info, 'the follow-up after restart is served by the routed model').toMatchObject({ providerID: provider, modelID: model });
    expect(gridAttempts(String(row.id)), 'no second classification or application after restart').toEqual(attempts);
    expect(routedRow(String(row.id)), 'decision time, effort and router-owned account survive the restart').toEqual(before);
    const provenance = await sessions.api!.json<{ dispatches: Array<Record<string, unknown>> }>(`/agent-sessions/${row.id}/model-provenance`);
    expect(provenance.dispatches).toHaveLength(2);
    for (const dispatch of provenance.dispatches) expect(dispatch).toMatchObject({ requestedSource: 'auto', finalProviderId: provider, finalModelId: model, outcome: 'accepted' });
    await next.goto('rhythm://app/index.html#/tasks');
  });

  test(pinTitle, async ({ page }) => {
    // Regression caught: the router picks the highest-quota account (fixture-account-a, 90%) over the user's
    // explicit pin (fixture-account-b, 60%), overwrites the pin with source=router, or records the routed
    // account as automatic, so a later exhaustion rollover would silently move a pinned session.
    test.setTimeout(180_000);
    const fixture = new RouterFixtureSession();
    const global = new TransientGlobalOpenAiAccount(fixture.manifest.fixtureRoot, 'fixture-account-b');
    const errors: unknown[] = [];
    try {
      const session = await fixture.create();
      global.seed();
      const pinned = await fixture.api.fetch(`/agent-sessions/${session.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ openaiAccountId: 'fixture-account-b' }) });
      expect(pinned.status, 'the real per-session account pin route').toBe(200);
      expect(routedRow(session.id)).toMatchObject({ model_mode: 'auto', router_decided_at: null, openai_account_id: 'fixture-account-b', openai_account_source: 'pinned' });
      expect(gridAttempts(session.id), 'a pin before any route writes no routing receipt').toEqual([]);

      expect(await fixture.prompt(PROMPT), 'the routed turn reaches the dispatch boundary').toBe(PRE_SDK_STOP);
      const attempts = gridAttempts(session.id);
      expect(attempts).toHaveLength(2);
      expect(attempts[0].result).toMatchObject({ kind: 'route', applied: false, accountId: 'fixture-account-b', accountSource: 'pinned' });
      expect(attempts[1].result).toMatchObject({ kind: 'route', applied: true, model: FIXTURE_MODEL, provider: 'openai', accountId: 'fixture-account-b', accountSource: 'pinned' });
      expect(JSON.stringify(attempts[1].result.trace), 'the unpinned higher-quota account was never a candidate').not.toContain('fixture-account-a');
      const after = routedRow(session.id);
      expect(after).toMatchObject({ provider_id: 'openai', model_id: 'gpt-6.1-sol', model_mode: 'auto', router_variant: 'xhigh', openai_account_id: 'fixture-account-b', openai_account_source: 'pinned' });
      expect(after.router_decided_at, 'the Auto turn was actually routed').toEqual(expect.any(String));
      expect(await lastDecision(fixture.api)).toMatchObject({ sessionId: session.id, status: 'ok', applied: true, mode: 'on', model: FIXTURE_MODEL, accountId: 'fixture-account-b', accountSource: 'pinned' });
      const panel = await openLastDecision(page);
      await expect(panel).toContainText('· on · applied');
      await expect(panel).toContainText('fixture-account-b · explicit pin');
      await expect(page.getByTestId('grid-last-requested')).toContainText(`${FIXTURE_MODEL} · effort xhigh`);
    } catch (error) { errors.push(error); } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { global.cleanup(); } catch (error) { errors.push(error); }
      try { await fixture.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'pinned routed turn failed');
  });

  test(childTitle, async ({ page }) => {
    // Regression caught: a child spawned under a routed parent loses the router provenance (NULL source reads as
    // "unknown" and is never rolled over; 'pinned' would freeze it), takes another account, or gets classified on
    // its own, so the parent's single routed decision no longer describes the work done under it.
    void page;
    test.setTimeout(180_000);
    const fixture = new RouterFixtureSession();
    const errors: unknown[] = [];
    try {
      const session = await fixture.create();
      expect(await fixture.prompt(PROMPT)).toBe(PRE_SDK_STOP);
      const parentAttempts = gridAttempts(session.id);
      expect(parentAttempts).toHaveLength(2);
      expect(parentAttempts[1].result).toMatchObject({ kind: 'route', applied: true, model: FIXTURE_MODEL, accountId: 'fixture-account-a', accountSource: 'router' });
      expect(routedRow(session.id)).toMatchObject({ openai_account_id: 'fixture-account-a', openai_account_source: 'router', model_mode: 'auto' });

      const title = `[smoke] w5-router child ${randomUUID().slice(0, 8)}`;
      const child = await fixture.engineChild(title);
      expect(child).toMatchObject({ parent_session_id: session.id, owner_user_id: fixture.manifest.ownerUserId, project_id: session.projectId,
        name: title, openai_account_id: 'fixture-account-a', openai_account_source: 'router', anthropic_account_id: null, anthropic_account_source: null });
      const detail = await fixture.api.json<Row | { session: Row }>(`/agent-sessions/${child.id}`);
      expect('session' in detail ? detail.session : detail, 'the API projects the inherited provenance').toMatchObject({
        id: child.id, parentSessionId: session.id, openaiAccountId: 'fixture-account-a', openaiAccountSource: 'router' });
      expect(gridAttempts(String(child.id)), 'the child is not classified on its own').toEqual([]);
      expect(gridAttempts(session.id), 'spawning a child does not re-route the parent').toEqual(parentAttempts);
    } catch (error) { errors.push(error); } finally {
      try { await fixture.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'routed child provenance failed');
  });

  test(failedTitle, async ({ page }) => {
    // Regression caught: an account application that throws still leaves a half-applied route (router_decided_at,
    // a router account, or an applied receipt that would authorize restart reuse), silently dispatches the turn on
    // the baseline route, hides the failure from Settings, or wedges the session so the next turn cannot route.
    test.setTimeout(180_000);
    const fixture = new RouterFixtureSession();
    const errors: unknown[] = [];
    let original: Buffer | undefined;
    try {
      const session = await fixture.create();
      original = readFileSync(fixture.inventoryPath);
      const inventory = JSON.parse(original.toString('utf8')) as { accounts: Array<{ id: string }> };
      expect(inventory.accounts.map(account => account.id)).toEqual(['fixture-account-a', 'fixture-account-b']);
      // The usage snapshot still ranks account A first (90%), but A has left the inventory: application must fail.
      writeFileSync(fixture.inventoryPath, JSON.stringify({ ...inventory, accounts: inventory.accounts.filter(account => account.id !== 'fixture-account-a') }), { mode: 0o600 });

      expect(await fixture.prompt(PROMPT), 'the failed application is held and named, never dispatched').toBe(ROUTING_UNAVAILABLE);
      const failed = gridAttempts(session.id);
      expect(failed, 'only the pre-application intent is journaled').toHaveLength(1);
      expect(failed[0].result).toMatchObject({ kind: 'route', applied: false, model: FIXTURE_MODEL, accountId: 'fixture-account-a' });
      expect(routedRow(session.id), 'nothing of the failed route is applied to the session').toMatchObject({
        model_mode: 'auto', router_decided_at: null, router_variant: null, openai_account_id: null, openai_account_source: null });
      expect(await lastDecision(fixture.api)).toMatchObject({ sessionId: session.id, status: 'error', applied: false, kind: 'router_state_unavailable', errorName: 'Error' });
      const panel = await openLastDecision(page);
      await expect(panel).toContainText('not applied');
      await expect(page.getByTestId('grid-last-reason')).toHaveText('Routing state unavailable (Error): request not sent');

      // Recovery: the account is back, and the very next turn routes and applies normally.
      writeFileSync(fixture.inventoryPath, original, { mode: 0o600 });
      original = undefined;
      expect(await fixture.prompt(PROMPT)).toBe(PRE_SDK_STOP);
      const recovered = gridAttempts(session.id);
      expect(recovered).toHaveLength(3);
      expect(recovered[0]).toEqual(failed[0]);
      expect(recovered[2].result).toMatchObject({ kind: 'route', applied: true, model: FIXTURE_MODEL, accountId: 'fixture-account-a', accountSource: 'router' });
      const row = routedRow(session.id);
      expect(row).toMatchObject({ provider_id: 'openai', model_id: 'gpt-6.1-sol', router_variant: 'xhigh', openai_account_id: 'fixture-account-a', openai_account_source: 'router' });
      expect(row.router_decided_at).toEqual(expect.any(String));
      await page.getByTestId('grid-last-refresh').click();
      await expect(panel).toContainText('· on · applied');
      await expect(page.getByTestId('grid-last-reason')).not.toContainText('unavailable');
    } catch (error) { errors.push(error); } finally {
      if (original) try { writeFileSync(fixture.inventoryPath, original, { mode: 0o600 }); } catch (error) { errors.push(error); }
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await fixture.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'failed route application case failed');
  });
}
