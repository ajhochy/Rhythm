import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, responseFor, assertResponse, localRows, expectedRevision, expectHermesStartSupersededAtSignOut, expectOwnedEngineRestart, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { OwnedPendingApprovalFixture } from './owned-approval-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:logout-pending-approval-recovery] Electron logout keeps the app running in a fresh signed-out window with no approvals, the pending owned approval survives server-side, and it reloads for the same identity on the next sign-in @tier:no-model';

async function openApprovals(page: Page, approvals: OwnedPendingApprovalFixture, id: string, action: string) {
  const menu = page.getByTestId('notifications-button');
  const refresh = page.getByRole('menuitem', { name: 'Refresh approvals', exact: true });
  if (!await refresh.isVisible().catch(() => false)) await menu.click();
  const pending = responseFor(page, 'GET', '/agent-approvals');
  await refresh.click();
  const response = await pending;
  await assertResponse(response, 'GET', '/agent-approvals', 200);
  expect(response.request().headers().authorization, 'the approval queue must load as the same identity').toBe(`Bearer ${approvals.token}`);
  expect(await response.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id, action, status: 'pending' })]));
  await expect(page.getByTestId(`approval-card-${id}`)).toBeVisible();
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: logout quits the app (the pre-#1597 behavior) or leaves the old signed-in window and its
  // approval cards alive, logout drops the pending approval, or the next sign-in's gateway never reloads it.
  test.setTimeout(420_000);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor?.approvalSigner, 'UNVERIFIED: the native approval signer is required to read approvals').toBeDefined();
  const approvals = new OwnedPendingApprovalFixture(manifestPath, expectedRevision);
  let live = page;
  let signedOut = false;
  expectOwnedEngineRestart(); // re-sign-in is a deliberate packaged.restart()
  expectHermesStartSupersededAtSignOut(); // the in-window Sign out disposes any retained Hermes child mid-start
  try {
    const pending = responseFor(page, 'GET', '/agent-approvals');
    await page.goto('rhythm://app/index.html#/agents');
    await page.reload();
    await approvals.bind(await pending);
    const approval = await approvals.create(1);
    await openApprovals(page, approvals, approval.id, approval.action);

    const appPid = packaged.child.pid;
    await page.goto('rhythm://app/index.html#/settings?settingsSection=accounts');
    let confirmation = '';
    page.once('dialog', dialog => { confirmation = dialog.message(); void dialog.accept(); });
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    signedOut = true;
    expect(confirmation).toBe('Sign out of Rhythm on this device?');
    await expect.poll(() => page.isClosed(), { timeout: 20_000, message: 'logout must destroy the signed-in window' }).toBe(true);
    // The worker's client never reported the replacement window (7736318860 'page' event, 9b8b116177 pages() poll),
    // and a second concurrent client opened 1 ms after the old window closed hung in connectOverCDP (41f36c9d1c): both
    // attached while the replacement was still on its initial empty document. reconnect() drops the worker's client,
    // waits for DevTools to list the committed rhythm://app window, then attaches once (packaged-app.ts).
    const fresh = await packaged.reconnect();
    const shells = () => fresh.context().browser()!.contexts().flatMap(context => context.pages())
      .filter(candidate => !candidate.isClosed() && candidate.url().startsWith('rhythm://app'));
    await expect.poll(() => shells().length, { timeout: 60_000, message: 'logout must open exactly one fresh shell window' }).toBe(1);
    await fresh.waitForURL(/^rhythm:\/\/app\//, { timeout: 30_000 });
    await expect(fresh.getByRole('heading', { name: 'Sign in to Rhythm' })).toBeVisible({ timeout: 30_000 });
    await expect(fresh.locator('#main-content')).toHaveCount(0);
    await expect(fresh.locator('[data-testid^="approval-card-"]'), 'a signed-out window holds no approval cards').toHaveCount(0);
    expect(await fresh.evaluate(async () => {
      const auth = (window as unknown as { rhythmShell?: { auth?: { currentSession?: () => Promise<unknown> } } }).rhythmShell?.auth;
      return typeof auth?.currentSession === 'function' ? { session: await auth.currentSession() } : 'no native auth bridge';
    }), 'logout must clear the native session').toEqual({ session: null });
    expect(packaged.child.exitCode, 'logout must keep the app running').toBeNull();
    expect(packaged.child.pid).toBe(appPid);
    expect(localRows('SELECT id,status FROM agent_approvals WHERE id=?', approval.id), 'logout must not drop the pending approval')
      .toEqual([{ id: approval.id, status: 'pending' }]);

    // The synthetic actor cannot use Google sign-in; the next launch is its sign-in path.
    live = await packaged.restart();
    signedOut = false;
    await waitForSignedIn(live);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await live.goto('rhythm://app/index.html#/agents');
    await openApprovals(live, approvals, approval.id, approval.action);
  } finally {
    const errors: unknown[] = [];
    if (signedOut) {
      try { live = await packaged.restart(); await waitForSignedIn(live); } catch (error) { errors.push(error); }
    }
    try { await approvals.cleanup(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'logout qualification cleanup failed');
  }
});

// The different-identity case lives in packaged-w4-identity-approvals.spec.ts (second synthetic identity B).
