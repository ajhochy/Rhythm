// HERMES-01 / HERMES-04: an in-app account switch tears down the prior identity's Hermes child and backend, and
// the next identity gets a fresh one with no carried credential access.
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, expectHermesStartSupersededAtSignOut } from './feature-test';
import { alive, hermesBackendPids, hermesDesktop, observeGuestErrors, waitForHermesUsable } from './helpers/w2-companions-fixture';
import { identities, restoreIdentityA, switchIdentity } from './helpers/w4-identity-switch';

const title = '[AI GAP:HERMES-01][HERMES-04] an account switch disposes the signed-out identity\'s Hermes child and backend, and the next identity gets a fresh usable Hermes with no carried credential access @tier:no-model';
const HERMES_GUEST = /^file:.*hermes-desktop/;

const accounts = (page: Page) => page.evaluate(async () => await (window as any).rhythmShell.aiAccounts.getStatus()) as
  Promise<{ availability: string; childMayRetainCredential: boolean }>;

/** Open the embedded Hermes for the signed-in identity; returns its child and the backend pids it owns. */
async function openHermes(page: Page, rootPid: number) {
  const desktop = await hermesDesktop(page);
  await waitForHermesUsable(desktop);
  let pids: number[] = [];
  await expect.poll(() => (pids = hermesBackendPids(rootPid)).length,
    { timeout: 60_000, message: 'UNVERIFIED: the embedded Hermes started no owned backend process' }).toBeGreaterThan(0);
  return { desktop, pids };
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: logout leaves the signed-out identity's Hermes child attached or its backend (and anything it was
  // handed) running into the next identity's session, the next identity silently reuses that backend, or the
  // credential-sharing surface carries over to the new identity.
  test.setTimeout(480_000);
  identities();
  const rootPid = packaged.child.pid!;
  const guests: Array<ReturnType<typeof observeGuestErrors>> = [observeGuestErrors(page, HERMES_GUEST)];
  try {
    const first = await openHermes(page, rootPid);
    expect(await accounts(page)).toMatchObject({ availability: 'unavailable', childMayRetainCredential: false });

    // Signing out while A's backend may still be starting cancels its dead renderer's boot calls (see the audit helper).
    expect(first.desktop.isClosed(), 'the switch must sign out of a live Hermes child').toBe(false);
    expectHermesStartSupersededAtSignOut();
    let live = await switchIdentity(packaged, 'B');
    guests.push(observeGuestErrors(live, HERMES_GUEST));
    await expect.poll(() => first.desktop.isClosed(), { timeout: 30_000, message: 'A\'s Hermes child must close at sign-out' }).toBe(true);
    await expect.poll(() => first.pids.filter(alive), { timeout: 30_000, message: 'A\'s Hermes backend must exit at sign-out' }).toEqual([]);
    expect(await accounts(live), 'no Hermes credential access carries into identity B')
      .toMatchObject({ availability: 'unavailable', childMayRetainCredential: false });
    // A's backend is gone (above), so every live Hermes backend now is one started for B.
    const second = await openHermes(live, rootPid);

    expect(second.desktop.isClosed(), 'the switch must sign out of a live Hermes child').toBe(false);
    live = await switchIdentity(packaged, 'A');
    guests.push(observeGuestErrors(live, HERMES_GUEST));
    await expect.poll(() => second.desktop.isClosed(), { timeout: 30_000, message: 'B\'s Hermes child must close at sign-out' }).toBe(true);
    await expect.poll(() => second.pids.filter(alive), { timeout: 30_000, message: 'B\'s Hermes backend must exit at sign-out' }).toEqual([]);
    await openHermes(live, rootPid);
    await live.goto('rhythm://app/index.html#/tools/agent-tools');
    expect(guests.flatMap(guest => guest.errors), 'uncaught error in an actual Hermes renderer').toEqual([]);
  } finally {
    guests.forEach(guest => guest.stop());
    await restoreIdentityA(packaged);
  }
});
