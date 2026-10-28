// Wave-6 router exhaustion step-up, against the packaged API's own router-exhaustion qualification fixture (production
// routeGridTurn/applyGridAccount/setRouterDecision/attempts ledger/decision log over invented inventory: account A 90%,
// account B 60%, one candidate openai/gpt-6.1-sol·xhigh, rules classifier, intentional pre-SDK stop; no provider call).
// 1. Real HTTP prompt route: an Auto session routed to A, then A's quota marked exhausted in the fixture's own
//    exhaustion store, steps up to B on the next turn without a second classification, and the turn after that reuses B.
// 2. The server's named fixture case router-exhausted-auto, cross-checked against the durable row and ledger.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test as unverified } from '@playwright/test';
import { test, expect, localRows, type ObservedApi } from './feature-test';
import { FIXTURE_MODEL, PRE_SDK_STOP, RouterFixtureSession, gridAttempts } from './helpers/w5-router-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const routeTitle = '[AI GAP:router-first-prompt] an Auto session whose routed account is exhausted steps up to the next eligible account on its next real turn, reusing the stored classification, model and effort, shows the re-route in Settings, and the following turn stays on the new account @tier:no-model';
const caseTitle = '[AI GAP:router-first-prompt] the packaged router-exhausted-auto fixture case moves an exhausted automatic session to the other account with the exact model and effort, and its receipt agrees with the durable row and attempts ledger @tier:no-model';
const PROMPT = 'Extract the invented fixture names.';
const A = 'fixture-account-a';
const B = 'fixture-account-b';

type LastDecision = { sessionId: string; status: string; applied: boolean; mode: string; reason: string | null; model: string | null;
  accountId: string | null; accountSource: string | null; effortRequested: string | null };

function routedRow(id: string) {
  return localRows('SELECT provider_id,model_id,model_mode,router_decided_at,router_variant,openai_account_id,openai_account_source FROM agent_sessions WHERE id=?', id)[0];
}

/** The fixture inventory's per-SDK-session routing map (what the engine's account plugin reads). */
function inventoryRouting(fixture: RouterFixtureSession) {
  const stored = JSON.parse(readFileSync(fixture.inventoryPath, 'utf8')) as { routing?: Record<string, string>; pinned?: Record<string, boolean> };
  return { account: stored.routing?.[fixture.session.sdkSessionId] ?? null, pinned: stored.pinned?.[fixture.session.sdkSessionId] ?? null };
}

async function lastDecision(api: ObservedApi) {
  return (await api.json<{ decision: LastDecision }>('/agent-decisions/grid/last-decision')).decision;
}

async function openLastDecision(page: Page) {
  await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=model-routing');
  await page.getByTestId('router-group-grid-last').click();
  await page.getByTestId('grid-last-refresh').click();
  return page.getByTestId('grid-last-decision');
}

if (!manifestPath) {
  for (const title of [routeTitle, caseTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: router exhaustion cases require an explicit disposable qualification fixture manifest'); });
} else {
  test(routeTitle, async ({ page }) => {
    // Regression caught: an exhausted router-owned account is kept (the turn would hit a quota wall), the step-up
    // re-classifies the session (a second, possibly different tier/model), changes model or effort instead of only the
    // account, writes the new account as a pin (freezing it against the next rollover) or leaves the engine routing map on
    // the exhausted account, records no account_exhausted receipt, hides the re-route in Settings, or the next turn
    // re-routes again / falls back to the exhausted account.
    test.setTimeout(180_000);
    const fixture = new RouterFixtureSession();
    const errors: unknown[] = [];
    let planted: string | undefined;
    try {
      const session = await fixture.create();
      expect(await fixture.prompt(PROMPT), 'the first routed turn reaches the dispatch boundary').toBe(PRE_SDK_STOP);
      const first = gridAttempts(session.id);
      expect(first).toHaveLength(2);
      expect(first[1].result).toMatchObject({ kind: 'route', applied: true, model: FIXTURE_MODEL, accountId: A, accountSource: 'router', effortApplied: 'xhigh' });
      const before = routedRow(session.id);
      expect(before).toMatchObject({ provider_id: 'openai', model_id: 'gpt-6.1-sol', model_mode: 'auto', router_variant: 'xhigh', openai_account_id: A, openai_account_source: 'router' });
      expect(before.router_decided_at).toEqual(expect.any(String));
      expect(inventoryRouting(fixture), 'the engine routing map follows the routed account').toEqual({ account: A, pinned: null });

      // Usage exhaustion of A, as the spillover intake records it, in the fixture's own exhaustion store.
      planted = path.join(path.dirname(fixture.inventoryPath), 'exhaustion.json');
      expect(existsSync(planted), 'the fixture exhaustion store must start empty').toBe(false);
      const exhaustedUntil = Date.now() + 3_600_000;
      writeFileSync(planted, JSON.stringify([{ provider: 'openai', accountId: A, exhaustedUntil }]) + '\n', { mode: 0o600, flag: 'wx' });

      expect(await fixture.prompt(PROMPT), 'the stepped-up turn is applied and reaches the dispatch boundary').toBe(PRE_SDK_STOP);
      const stepped = gridAttempts(session.id);
      expect(stepped, 'one intent and one applied receipt for the re-route').toHaveLength(4);
      expect(stepped.slice(0, 2), 'the first route is journal history, never rewritten').toEqual(first);
      expect(stepped[2].classification, 'the step-up reuses the stored classification').toEqual(first[0].classification);
      expect(stepped[3].classification).toEqual(first[0].classification);
      const reroute = { kind: 'route', model: FIXTURE_MODEL, provider: 'openai', accountId: B, accountSource: 'router',
        effortRequested: 'xhigh', effortApplied: 'xhigh', reason: 'account_exhausted' };
      expect(stepped[2].result).toMatchObject({ ...reroute, applied: false });
      expect(stepped[3].result).toMatchObject({ ...reroute, applied: true });
      expect(stepped[3].result.trace, 'A is skipped as exhausted and B is picked').toEqual(expect.arrayContaining([
        expect.objectContaining({ action: 'skip_account', accountId: A, reason: 'exhausted' }),
        expect.objectContaining({ action: 'pick_account', accountId: B }),
        expect.objectContaining({ action: 'route', model: FIXTURE_MODEL, accountId: B }),
      ]));
      const after = routedRow(session.id);
      expect(after, 'only the account moves; the routed model and effort stay').toMatchObject({ provider_id: 'openai', model_id: 'gpt-6.1-sol',
        model_mode: 'auto', router_variant: 'xhigh', openai_account_id: B, openai_account_source: 'router' });
      expect(Date.parse(String(after.router_decided_at))).toBeGreaterThanOrEqual(Date.parse(String(before.router_decided_at)));
      expect(inventoryRouting(fixture), 'the engine routing map moved to B, unpinned').toEqual({ account: B, pinned: null });
      expect(await lastDecision(fixture.api)).toMatchObject({ sessionId: session.id, status: 'ok', applied: true, mode: 'on',
        reason: 'account_exhausted', model: FIXTURE_MODEL, effortRequested: 'xhigh', accountId: B, accountSource: 'router' });
      const panel = await openLastDecision(page);
      await expect(panel).toContainText('· on · applied');
      await expect(panel).toContainText(`${B} · automatic`);
      await expect(page.getByTestId('grid-last-requested')).toContainText(`${FIXTURE_MODEL} · effort xhigh`);
      await expect(page.getByTestId('grid-last-reason')).toHaveText('Re-routed because the session\'s account is exhausted');

      // Continuation: B is healthy, A still exhausted — the next turn reuses B with no new receipt.
      expect(await fixture.prompt(PROMPT)).toBe(PRE_SDK_STOP);
      expect(gridAttempts(session.id), 'a healthy routed account is reused, not re-routed').toEqual(stepped);
      expect(routedRow(session.id)).toEqual(after);
      expect(inventoryRouting(fixture)).toEqual({ account: B, pinned: null });
    } catch (error) { errors.push(error); } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try {
        if (planted && existsSync(planted)) {
          const entries = JSON.parse(readFileSync(planted, 'utf8')) as Array<{ provider: string; accountId: string }>;
          expect(entries.map(e => [e.provider, e.accountId]), 'only the planted exhaustion entry may be removed').toEqual([['openai', A]]);
          unlinkSync(planted);
        }
      } catch (error) { errors.push(error); }
      try { await fixture.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'exhaustion step-up failed');
  });

  test(caseTitle, async () => {
    // Regression caught: the fixture case's own production path keeps the exhausted account, persists a different model
    // or effort, reports a pass its durable state contradicts, or reaches the SDK/provider with invented credentials.
    test.setTimeout(120_000);
    const fixture = new RouterFixtureSession();
    const errors: unknown[] = [];
    try {
      const session = await fixture.create();
      const response = await fixture.api.fetch(`/qualification-fixtures/${fixture.fixtureId}/cases/router-exhausted-auto`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const receipt = await response.json() as { caseName: string; bindings: { fixtureId: string; sessionId: string; sdkSessionId: string };
        checks: Array<{ id: string; pass: boolean; observed: { mode: string; before: Record<string, string>; after: Record<string, string>; persisted: Record<string, string>; exhaustedAccountId: string } }>;
        dispatch: { sdkBefore: number; sdkAfter: number; providerBefore: number; providerAfter: number } };
      expect(response.status, `router-exhausted-auto: ${JSON.stringify(receipt)}`).toBe(200);
      expect(receipt).toMatchObject({ caseName: 'router-exhausted-auto', bindings: { fixtureId: fixture.fixtureId, sessionId: session.id, sdkSessionId: session.sdkSessionId } });
      const selection = { model: 'gpt-6.1-sol', effort: 'xhigh' };
      expect(receipt.checks).toEqual([{ id: 'automatic', pass: true, observed: { mode: 'automatic', exhaustedAccountId: A,
        before: { accountId: A, ...selection }, after: { accountId: B, ...selection }, persisted: { accountId: B, ...selection } } }]);
      expect(receipt.dispatch.sdkAfter, 'no SDK prompt was sent').toBe(receipt.dispatch.sdkBefore);
      expect(receipt.dispatch.providerAfter, 'no provider call was made').toBe(receipt.dispatch.providerBefore);

      // The receipt is only as good as the durable state behind it.
      expect(routedRow(session.id)).toMatchObject({ provider_id: 'openai', model_id: 'gpt-6.1-sol', model_mode: 'auto', router_variant: 'xhigh', openai_account_id: B, openai_account_source: 'router' });
      const attempts = gridAttempts(session.id);
      expect(attempts.map(a => [a.result.applied, a.result.accountId, a.result.reason === 'account_exhausted'])).toEqual([
        [false, A, false], [true, A, false], [false, B, true], [true, B, true]]);
      expect(attempts[2].classification).toEqual(attempts[0].classification);
      expect(inventoryRouting(fixture)).toEqual({ account: B, pinned: null });
      const exhaustion = JSON.parse(readFileSync(path.join(path.dirname(fixture.inventoryPath), 'exhaustion.json'), 'utf8')) as Array<{ provider: string; accountId: string; exhaustedUntil: number }>;
      expect(exhaustion).toEqual([{ provider: 'openai', accountId: A, exhaustedUntil: expect.any(Number) }]);
      expect(exhaustion[0].exhaustedUntil).toBeGreaterThan(Date.now());
    } catch (error) { errors.push(error); } finally {
      try { await fixture.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'router-exhausted-auto case failed');
  });
}
