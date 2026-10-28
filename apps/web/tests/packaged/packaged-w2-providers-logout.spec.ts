import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, test as unverified, type Browser, type Page } from '@playwright/test';
import { test, expect, API, responseFor, assertResponse, localRows, expectedRevision, expectOwnedEngineRestart, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { OwnedPendingApprovalFixture } from './owned-approval-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:logout-pending-approval-recovery] Electron logout keeps the app running in a fresh signed-out window with no approvals, the pending owned approval survives server-side, and it reloads for the same identity on the next sign-in @tier:no-model';
const leakTitle = '[AI GAP:logout-pending-approval-recovery] a different identity signing in after logout never sees the prior user\'s pending approvals @tier:no-model';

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
  const { manifest, userDataPath } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor?.approvalSigner, 'UNVERIFIED: the native approval signer is required to read approvals').toBeDefined();
  const approvals = new OwnedPendingApprovalFixture(manifestPath, expectedRevision);
  let live = page;
  let signedOut = false;
  let observer: Browser | undefined;
  expectOwnedEngineRestart(); // re-sign-in is a deliberate packaged.restart()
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
    // Read the replacement shell through a second CDP connection. The worker's connection never reported it in the
    // 7736318860 ('page' event) and 9b8b116177 (context.pages() poll) windows, although its trace records the new
    // page requesting rhythm://app/index.html 2 ms after the old one closed: that connection attached to the window
    // racing its first commit, so its Playwright page waits forever for a commit it already missed. A connection
    // made after logout attaches to the committed window. Closing it only disconnects.
    const endpoint = packaged.output().match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/)?.[1]
      ?? (([port, wsPath]) => `ws://127.0.0.1:${port}${wsPath}`)(readFileSync(path.join(userDataPath, 'DevToolsActivePort'), 'utf8').trim().split('\n'));
    observer = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
    const shells = () => observer!.contexts().flatMap(context => context.pages())
      .filter(candidate => !candidate.isClosed() && candidate.url().startsWith('rhythm://app'));
    await expect.poll(() => shells().length, { timeout: 60_000, message: 'logout must open exactly one fresh shell window' }).toBe(1);
    const [fresh] = shells();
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

    await observer.close();
    observer = undefined;

    // The synthetic actor cannot use Google sign-in; the next launch is its sign-in path.
    live = await packaged.restart();
    signedOut = false;
    await waitForSignedIn(live);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await live.goto('rhythm://app/index.html#/agents');
    await openApprovals(live, approvals, approval.id, approval.action);
  } finally {
    const errors: unknown[] = [];
    await observer?.close().catch(error => errors.push(error));
    if (signedOut) {
      try { live = await packaged.restart(); await waitForSignedIn(live); } catch (error) { errors.push(error); }
    }
    try { await approvals.cleanup(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'logout qualification cleanup failed');
  }
});

unverified(leakTitle, () => {
  throw new Error('UNVERIFIED: the fixture issues exactly one synthetic actor token and the actor refuses external OAuth, so a second identity cannot sign in to the same window. Server-side owner scoping of GET /agent-approvals is covered by API unit tests, not by this packaged window');
});
