// A second synthetic signed-in identity (B) and an in-app account switch for packaged specs.
// Requires the w4 identity patch: the fixture mints `secondaryActor`, and in a qualification launch the sign-in
// screen's own button signs in whichever synthetic identity the fixture's account chooser file names.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Page } from '@playwright/test';
import { API, beginHermesSignOutAudit, expect, expectedRevision, expectHermesStartSupersededAtSignOut, expectOwnedEngineRestart, waitForApiEngineReadiness } from '../feature-test';
import { waitForSignedIn, type PackagedApp } from '../packaged-app';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

export type IdentityName = 'A' | 'B';
export type Identity = { name: IdentityName; userId: number; email: string; token: string };
type SecondaryActor = { tokenPath: string; publicUserSeed: { id: number; email: string } };
type CurrentSession = { sessionToken: string; user: { id: number; email: string } } | null;

/** A (the launch actor) and B (the fixture's second synthetic identity); UNVERIFIED when the fixture has no B. */
export function identities() {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (!manifestPath) throw new Error('UNVERIFIED: an in-app account switch requires a disposable qualification fixture manifest');
  const { manifest, userDataPath } = readQualificationFixture(manifestPath, expectedRevision);
  const second = (manifest as { secondaryActor?: SecondaryActor }).secondaryActor;
  if (!manifest.syntheticActor || !second)
    throw new Error('UNVERIFIED: the qualification fixture minted no second synthetic identity (manifest.secondaryActor) — requires the w4 identity patch');
  const A: Identity = { name: 'A', userId: manifest.ownerUserId, email: manifest.publicUserSeed.email, token: readFileSync(manifest.syntheticActor.tokenPath, 'utf8') };
  const B: Identity = { name: 'B', userId: second.publicUserSeed.id, email: second.publicUserSeed.email, token: readFileSync(second.tokenPath, 'utf8') };
  expect(B.userId, 'identity B must be a different user').not.toBe(A.userId);
  return { A, B, manifest, userDataPath };
}

export function currentSession(page: Page): Promise<CurrentSession> {
  return page.evaluate(async () => {
    const auth = (window as unknown as { rhythmShell?: { auth?: { currentSession?: () => Promise<unknown> } } }).rhythmShell?.auth;
    if (typeof auth?.currentSession !== 'function') throw new Error('no native auth bridge');
    return await auth.currentSession() as CurrentSession;
  });
}

/** Who the window is signed in as, without ever echoing a bearer into an assertion message. */
export async function signedInAs(page: Page): Promise<{ id: number; email: string; tokenMatches: IdentityName | null } | null> {
  const ids = identities();
  const session = await currentSession(page);
  if (!session) return null;
  const tokenMatches = session.sessionToken === ids.A.token ? 'A' : session.sessionToken === ids.B.token ? 'B' : null;
  return { id: session.user.id, email: session.user.email, tokenMatches };
}

/**
 * Sign out through Settings, then sign in as `to` through the sign-in screen's own button, in the same app process.
 * Returns the live signed-in page and rebinds `packaged.page` (and its renderer-error ledger) to it.
 */
export async function switchIdentity(packaged: PackagedApp, to: IdentityName): Promise<Page> {
  const ids = identities();
  const old = packaged.page;
  const pid = packaged.child.pid;
  // Signing in re-ensures the engine's Rhythm MCP with the new bearer (an opencode config rewrite).
  expectOwnedEngineRestart();
  // Sign-out disposes any Hermes child still open in this app (this test's or a retained earlier one's) mid-start.
  expectHermesStartSupersededAtSignOut();
  // The fixture's account chooser: which synthetic identity the button signs in (as Google's account picker would).
  const choice = path.join(ids.manifest.fixtureRoot, 'sign-in-actor');
  writeFileSync(choice, to, { mode: 0o600 });
  chmodSync(choice, 0o600);
  await old.goto('rhythm://app/index.html#/settings?settingsSection=accounts');
  let confirmation = '';
  old.once('dialog', dialog => { confirmation = dialog.message(); void dialog.accept(); });
  const guestPath = pathToFileURL(path.join(packaged.appPath, 'Contents/Resources/hermes-desktop/renderer/index.html')).pathname;
  const oldGuests = old.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    if (candidate.isClosed()) return false;
    const url = new URL(candidate.url());
    return url.protocol === 'file:' && url.pathname === guestPath && url.searchParams.get('embedded') === '1';
  });
  const completeSignOutAudit = beginHermesSignOutAudit(packaged.appPath, old, oldGuests);
  await old.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(() => old.isClosed(), { timeout: 20_000, message: 'logout must destroy the signed-in window' }).toBe(true);
  await expect.poll(() => oldGuests.every(guest => guest.isClosed()), { timeout: 20_000, message: 'logout must close every captured old Hermes guest' }).toBe(true);
  expect(confirmation).toBe('Sign out of Rhythm on this device?');
  completeSignOutAudit();
  // The replacement window is only reliably visible to a client attached after it commits (packaged-app.ts reconnect).
  const fresh = await packaged.reconnect();
  fresh.on('pageerror', error => packaged.pageErrors.push(error.message));
  packaged.page = fresh;
  const shells = () => fresh.context().browser()!.contexts().flatMap(context => context.pages())
    .filter(candidate => !candidate.isClosed() && candidate.url().startsWith('rhythm://app'));
  await expect.poll(() => shells().length, { timeout: 60_000, message: 'logout must open exactly one fresh shell window' }).toBe(1);
  await expect(fresh.getByRole('heading', { name: 'Sign in to Rhythm' })).toBeVisible({ timeout: 30_000 });
  await expect(fresh.locator('#main-content')).toHaveCount(0);
  expect(await currentSession(fresh), 'logout must clear the native session').toBeNull();
  await fresh.getByRole('button', { name: 'Continue with Google', exact: true }).click();
  // The sign-in screen stays up while the sign-in is in flight; waitForSignedIn would read that as "not signed in".
  await expect(fresh.locator('#main-content')).toBeVisible({ timeout: 90_000 });
  expect(await signedInAs(fresh), `the sign-in button must sign in identity ${to}`)
    .toEqual({ id: ids[to].userId, email: ids[to].email, tokenMatches: to });
  expect(packaged.child.pid, 'an account switch must keep the same app process').toBe(pid);
  expect(packaged.child.exitCode).toBeNull();
  await waitForApiEngineReadiness(API, { timeoutMs: 60_000 });
  return fresh;
}

/** Cleanup: leave identity A signed in for later specs — in-window when possible, else by a normal relaunch. */
export async function restoreIdentityA(packaged: PackagedApp): Promise<Page> {
  const ids = identities();
  try {
    if (!packaged.page.isClosed()) {
      const current = await signedInAs(packaged.page);
      if (current?.id === ids.A.userId && current.tokenMatches === 'A') return packaged.page;
      if (current) return await switchIdentity(packaged, 'A');
    }
  } catch (error) {
    console.warn(`[w4-identity] in-window restore of identity A failed; relaunching: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A launch always signs in A alone (the API drops B's session at bootstrap).
  expectOwnedEngineRestart();
  const page = await packaged.restart();
  await waitForSignedIn(page);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  expect(await signedInAs(page)).toEqual({ id: ids.A.userId, email: ids.A.email, tokenMatches: 'A' });
  return page;
}
