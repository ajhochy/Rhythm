// CROSS-01 for the embedded native Dayflow view: logout and an in-app account switch must take the signed-out identity's
// native Dayflow attachment away. main gates every native Dayflow channel on an authenticated, unblocked account
// (apps/electron/src/main.mjs registerNativeDayflowProductionHost isTrustedSender) and disposes the current attachment in
// invalidateAuthentication (nativeDayflowHost.disposeCurrent()).
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { API, expect, expectHermesStartSupersededAtSignOut, expectOwnedEngineRestart, test, waitForApiEngineReadiness } from './feature-test';
import { companionFixture } from './helpers/w2-companions-fixture';
import { readAppliedFrame } from './helpers/w4-companions-dayflow-ax';
import { currentSession, identities, restoreIdentityA, signedInAs } from './helpers/w4-identity-switch';

const DAYFLOW = 'rhythm://app/index.html#/tools/dayflow';
const title = '[AI GAP:CROSS-01][DAYFLOW-02] logout tears down the attached native Dayflow view, a signed-out window on the Dayflow route is refused status, attach and the frame readback, and the next identity starts with no carried-over native attachment @tier:no-model';

/** The native view is absent, or present but hidden / out of the window (main may keep a revoked wrapper hidden). */
async function expectNoVisibleNativeView(page: Page, message: string) {
  await expect.poll(async () => {
    const { view } = await readAppliedFrame(page);
    if (!view) return true;
    return view.hidden || view.hiddenOrHasHiddenAncestor || !view.inWindow ? true : JSON.stringify(view);
  }, { timeout: 20_000, intervals: [250, 500, 1_000], message }).toBe(true);
}

/** Main's answers to the signed-out window, sent from the exact Dayflow route so only the auth gate can refuse them. */
async function signedOutProbe(page: Page) {
  await page.evaluate(route => { if (location.href !== route) location.hash = '#/tools/dayflow'; }, DAYFLOW);
  await page.waitForTimeout(750);
  return page.evaluate(async route => {
    if (location.href !== route) return { route: location.href };
    const view = (window as any).rhythmShell?.dayflowView;
    return {
      route: location.href,
      status: await view.getStatus(),
      attach: await view.attach(),
      readback: typeof view.readAppliedFrame === 'function' ? await view.readAppliedFrame() : 'absent',
    };
  }, DAYFLOW);
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug: logout leaves A's native Dayflow view attached or visible; a signed-out shell document parked on the Dayflow
  // route can still get a ready status, a lease from attach, or the native frame readback (the auth gate on the native
  // channels is gone); or identity B's first window inherits A's live native attachment instead of starting detached.
  test.setTimeout(420_000);
  companionFixture('Dayflow native access across logout and account switch');
  const ids = identities();
  try {
    // Positive control: A has an attached, visible native view.
    await page.goto(DAYFLOW);
    const host = page.getByTestId('dayflow-native-host');
    await expect(host).toBeVisible();
    if ((await page.evaluate(() => (window as any).rhythmShell.dayflowView.getStatus()) as { state?: string }).state !== 'ready') {
      throw new Error('UNVERIFIED: the native Dayflow module is unavailable in this candidate — requires a build whose signed Dayflow module loads (see packaged-ai-companions.spec.ts "advertised native workspace actually attaches").');
    }
    await expect(host).toHaveAttribute('data-phase', 'attached', { timeout: 60_000 });
    await expect.poll(async () => {
      const { view } = await readAppliedFrame(page);
      return Boolean(view && view.inWindow && !view.hidden && !view.hiddenOrHasHiddenAncestor);
    }, { timeout: 20_000, message: 'positive control: A\'s native Dayflow view must be attached and visible before logout' }).toBe(true);

    // Logout while the view is attached on the Dayflow route, through the shell's own logout bridge (what Settings'
    // confirmed Sign out invokes), so the teardown is logout's and not a route departure's.
    expectOwnedEngineRestart(); // signing B in re-ensures the engine's Rhythm MCP with the new bearer
    expectHermesStartSupersededAtSignOut(); // logout disposes any retained Hermes child mid-start
    const choice = path.join(ids.manifest.fixtureRoot, 'sign-in-actor');
    writeFileSync(choice, 'B', { mode: 0o600 });
    chmodSync(choice, 0o600);
    expect(page.url()).toBe(DAYFLOW);
    // The window is destroyed mid-call, so the evaluation itself may never settle.
    void page.evaluate(() => (window as any).rhythmShell.auth.logout()).catch(() => undefined);
    await expect.poll(() => page.isClosed(), { timeout: 20_000, message: 'logout must destroy the signed-in window' }).toBe(true);
    const signedOut = await packaged.reconnect();
    signedOut.on('pageerror', error => packaged.pageErrors.push(error.message));
    packaged.page = signedOut;
    await expect(signedOut.getByRole('heading', { name: 'Sign in to Rhythm' })).toBeVisible({ timeout: 30_000 });
    expect(await currentSession(signedOut), 'logout must clear the native session').toBeNull();

    const probe = await signedOutProbe(signedOut);
    expect(probe.route, 'the probe must be sent from the exact Dayflow route, so only the auth gate can refuse it').toBe(DAYFLOW);
    expect(probe.status, 'a signed-out window must not see a ready native Dayflow').toEqual({ state: 'unavailable', code: 'unavailable' });
    expect(probe.attach, 'a signed-out window must never receive a native Dayflow lease').not.toEqual({ ok: true });
    expect(probe.readback === null || probe.readback === 'absent', 'main must refuse the native frame readback to a signed-out window').toBe(true);

    // Identity B signs in through the sign-in screen's own button (the fixture's account chooser names B).
    await signedOut.goto('rhythm://app/index.html');
    await expect(signedOut.getByRole('heading', { name: 'Sign in to Rhythm' })).toBeVisible({ timeout: 30_000 });
    await signedOut.getByRole('button', { name: 'Continue with Google', exact: true }).click();
    await expect(signedOut.locator('#main-content')).toBeVisible({ timeout: 90_000 });
    expect(await signedInAs(signedOut)).toEqual({ id: ids.B.userId, email: ids.B.email, tokenMatches: 'B' });
    await waitForApiEngineReadiness(API, { timeoutMs: 60_000 });
    await signedOut.goto('rhythm://app/index.html#/tools/agent-tools');
    await expectNoVisibleNativeView(signedOut, 'B\'s first window must not inherit A\'s native Dayflow attachment');
  } finally {
    await restoreIdentityA(packaged);
  }
});
