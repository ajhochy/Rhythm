import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { API, expect, expectHermesStartSupersededAtSignOut, expectOwnedEngineRestart, test as base, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { descendantPids, hermesFailureDiagnostics } from './helpers/hermes-failure-diagnostics';
import {
  alive, assertAbsent, colonyScene, companionFixture, hermesGuests, hermesBackendPids, hermesDesktop, hermesHistoryIds, observeGuestErrors, sendHermesIntent, waitForHermesUsable,
} from './helpers/w2-companions-fixture';

// Declared last so it tears down first, while the app is still running.
const test = base.extend<{ hermesFailureDiagnostics: void }>({ hermesFailureDiagnostics });
const HERMES_GUEST = /^file:.*hermes-desktop/;

async function expectAllExited(pids: number[], message: string) {
  await expect.poll(() => pids.filter(alive), { timeout: 30_000, message }).toEqual([]);
}

test('[AI GAP:HERMES-01][CROSS-01] a crashed Hermes renderer tears down its owned backend, refuses its stale attachment, and a route return restarts a usable child with the same history @tier:no-model', async ({ page, packaged }) => {
  // Bug: a renderer crash leaves the old backend running (orphaned ownership), the dead attachment still
  // accepts intents, or the Hermes route can never attach a fresh child again without an app relaunch.
  companionFixture('Hermes crash/restart');
  const guests = observeGuestErrors(page, HERMES_GUEST);
  try {
    const desktop = await hermesDesktop(page);
    await waitForHermesUsable(desktop);
    const history = await hermesHistoryIds(desktop);
    expect(history.length, 'UNVERIFIED: the seeded Hermes history fixture is empty').toBeGreaterThan(0);
    const before = hermesBackendPids(packaged.child.pid!);
    expect(before.length, 'UNVERIFIED: no Hermes backend process descends from the packaged app').toBeGreaterThan(0);

    const cdp = await desktop.context().newCDPSession(desktop);
    void cdp.send('Page.crash').catch(() => undefined);
    await expect.poll(() => desktop.isClosed(), { timeout: 30_000, message: 'the crashed Hermes renderer must be closed by its owner' }).toBe(true);
    await expectAllExited(before, 'every backend owned by the crashed Hermes view must exit');

    const stale = await sendHermesIntent(page, { v: 1, type: 'new-chat', context: `[smoke] stale ${randomUUID().slice(0, 8)}` });
    expect(stale, 'a crashed attachment must not accept intents').toEqual({ ok: false, reason: 'unavailable' });

    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    const restarted = await hermesDesktop(page);
    expect(restarted).not.toBe(desktop);
    await waitForHermesUsable(restarted);
    expect(await hermesHistoryIds(restarted), 'the restarted child must read the same owned history').toEqual(history);
    const after = hermesBackendPids(packaged.child.pid!);
    expect(after.length, 'the restarted child must own a live backend').toBeGreaterThan(0);
    expect(after.filter(pid => before.includes(pid)), 'no backend from the crashed view may be reused').toEqual([]);
    const host = await page.getByRole('region', { name: 'Hermes Desktop workspace' }).boundingBox();
    expect(host!.width).toBeGreaterThan(300);
    expect(host!.height).toBeGreaterThan(160);
    expect(guests.errors, 'uncaught error in an actual Hermes renderer').toEqual([]);
  } finally { guests.stop(); }
});

test('[AI GAP:CROSS-01] forged, malformed and off-route Hermes intents are refused without touching the child draft or history @tier:no-model', async ({ page }) => {
  // Bug: the typed bridge forwards an unknown intent type, extra fields, control characters or an oversized
  // context, or a document that no longer shows Hermes can still inject a draft into the retained child.
  companionFixture('Hermes forged intents');
  const desktop = await hermesDesktop(page);
  await waitForHermesUsable(desktop);
  const history = await hermesHistoryIds(desktop);
  await desktop.getByRole('button', { name: /^New session/ }).first().click();
  const composer = desktop.getByRole('textbox', { name: 'Message', exact: true });
  await expect(composer).toBeVisible();
  expect((await composer.innerText()).trim(), 'refuse to overwrite an existing Hermes draft').toBe('');
  const nonce = randomUUID().slice(0, 8);
  const forged: Array<[string, unknown]> = [
    ['future version', { v: 2, type: 'new-chat', context: `[smoke] ${nonce}` }],
    ['extra field', { v: 1, type: 'new-chat', context: `[smoke] ${nonce}`, sessionId: 'x' }],
    ['unknown type', { v: 1, type: 'open-url', url: 'https://example.invalid/' }],
    ['path-like session id', { v: 1, type: 'navigate-session', sessionId: '../../etc/passwd' }],
    ['control characters', { v: 1, type: 'new-chat', context: `[smoke] ${nonce}\u0007` }],
    ['blank context', { v: 1, type: 'new-chat', context: '   ' }],
    ['oversized context', { v: 1, type: 'new-chat', context: `[smoke] ${nonce} ${'x'.repeat(65 * 1024)}` }],
    ['array', [1, 'new-chat']],
    ['string', 'new-chat'],
    ['null', null],
  ];
  for (const [label, intent] of forged) {
    expect(await sendHermesIntent(page, intent), `${label} must be refused by main's closed DTO`).toEqual({ ok: false, reason: 'invalid-intent' });
  }
  await expect(composer, 'a refused intent must not inject a draft').toHaveText('');

  // Off-route: the child stays retained, but this document no longer owns the Hermes route.
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  expect(desktop.isClosed()).toBe(false);
  expect(await sendHermesIntent(page, { v: 1, type: 'new-chat', context: `[smoke] ${nonce} off-route` }), 'an off-route document must not steer Hermes')
    .toEqual({ ok: false, reason: 'unavailable' });
  const returned = await hermesDesktop(page);
  expect(returned, 'the same retained child must resume').toBe(desktop);
  await expect(composer, 'an off-route intent must not inject a draft').toHaveText('');
  expect(await hermesHistoryIds(desktop), 'refused intents must not create Hermes history').toEqual(history);
  await expect(desktop.getByRole('textbox', { name: 'Search sessions', exact: true })).toBeVisible();
});

test('[AI GAP:CROSS-01][HERMES-01] logout revokes Hermes and Bot Crossing in the shell, ends every owned Hermes backend, and a quit leaves no descendant behind @tier:no-model', async ({ page, packaged }) => {
  // Bug: logout leaves the embedded Hermes child or its backend alive for the next identity, Bot Crossing stays
  // enabled for a revoked profile, or quitting the app orphans a Hermes backend or any other child process.
  test.setTimeout(480_000);
  companionFixture('Hermes logout and quit teardown');
  // Logout and the relaunch below restart the owned engine; permit only its transient bridge-reattach lines.
  expectOwnedEngineRestart();
  expectHermesStartSupersededAtSignOut(); // logout disposes the Hermes child; only its dead renderer's boot calls may reject
  const desktop = await hermesDesktop(page);
  await waitForHermesUsable(desktop);
  const history = await hermesHistoryIds(desktop);
  const backends = hermesBackendPids(packaged.child.pid!);
  expect(backends.length, 'UNVERIFIED: no Hermes backend process descends from the packaged app').toBeGreaterThan(0);
  // Retain both companions: Hermes stays attached off-route while the Bot Crossing scene attaches.
  const sceneUnavailable = await page.evaluate(() => window.localStorage.getItem('colony.sceneUnavailable'));
  await page.evaluate(() => window.localStorage.removeItem('colony.sceneUnavailable'));
  await page.goto('rhythm://app/index.html#/colony');
  const scene = await colonyScene(page);
  expect(await page.evaluate(async () => (await (window as any).rhythmShell.colonyView.getStatus()).enabled), 'UNVERIFIED: the fixture profile has Bot Crossing disabled').toBe(true);
  expect(desktop.isClosed(), 'Hermes must stay retained off-route before logout').toBe(false);
  const context = page.context();

  void page.evaluate(() => (window as any).rhythmShell.auth.logout()).catch(() => undefined);
  await expect.poll(() => desktop.isClosed(), { timeout: 30_000, message: 'logout must close the embedded Hermes child' }).toBe(true);
  await expect.poll(() => scene.isClosed(), { timeout: 30_000, message: 'logout must close the Bot Crossing scene child' }).toBe(true);
  await expectAllExited(backends, 'logout must end every Hermes backend owned by the revoked identity');
  await expect.poll(() => page.isClosed(), { timeout: 30_000, message: 'logout must replace the signed-in window' }).toBe(true);
  const findShell = () => context.pages().find(candidate => !candidate.isClosed() && candidate !== page && candidate.url().startsWith('rhythm://app'));
  await expect.poll(() => Boolean(findShell()), { timeout: 60_000, message: 'logout must open a fresh shell window' }).toBe(true);
  const signedOut = findShell()!;
  await expect(signedOut.getByRole('heading', { name: 'Sign in to Rhythm' })).toBeVisible({ timeout: 60_000 });
  await expect(signedOut.locator('#main-content')).toHaveCount(0);
  expect(await signedOut.evaluate(async () => (window as any).rhythmShell.auth.currentSession()), 'the revoked shell must hold no session').toBeNull();
  expect(context.pages().filter(candidate => !candidate.isClosed() && (HERMES_GUEST.test(candidate.url()) || candidate.url().startsWith('rhythm-colony:'))),
    'no companion child may survive logout').toEqual([]);

  // Quit: every descendant of the revoked app must exit; the relaunch restores the fixture actor.
  const root = packaged.child.pid!;
  const descendants = descendantPids(execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }), root);
  const live = await packaged.restart();
  await expectAllExited(descendants, 'quitting must leave no descendant of the old app running');
  await waitForSignedIn(live);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  const relaunched = await hermesDesktop(live);
  await waitForHermesUsable(relaunched);
  expect(await hermesHistoryIds(relaunched), 'the relaunched owner must read the same Hermes history').toEqual(history);
  await live.goto('rhythm://app/index.html#/colony');
  expect(await live.evaluate(async () => (await (window as any).rhythmShell.colonyView.getStatus()).enabled), 'the relaunched owner must regain its Bot Crossing profile').toBe(true);
  if (sceneUnavailable !== null) await live.evaluate(value => window.localStorage.setItem('colony.sceneUnavailable', value), sceneUnavailable);
  await live.goto('rhythm://app/index.html#/tools/agent-tools');
});

test('[AI GAP:HERMES-01][HERMES-05] an installed Hermes update with a forged signature is rejected at launch, recorded bad, and the bundled copy runs with a visible fallback notice @tier:no-model', async ({ page }) => {
  // Bug: an unsigned or forged installed artifact is imported into main, a rejected update is retried on every
  // launch, or the bundled fallback runs silently with no statement of which copy is live and why.
  const fixture = companionFixture('Hermes installed-update rejection');
  // Revoke the previous document before the new forged update can be considered.
  // Reloading an already-mounting Hermes page can spend its one pending attempt
  // on the revoked renderer and leave the measured attach without the notice.
  const revoked = hermesGuests(page);
  await page.goto('rhythm://app/index.html#/settings');
  await page.reload();
  await waitForSignedIn(page);
  await expect.poll(() => revoked.every(guest => guest.isClosed()), {
    timeout: 60_000, message: 'The previous Hermes attachment must retire before the forged update is staged',
  }).toBe(true);
  const version = `99.0.${Date.now() % 100_000}-qualification`;
  const ledgerPath = path.join(fixture.userDataPath, 'hermes-desktop-updates.json');
  const versionRoot = path.join(fixture.userDataPath, 'hermes-desktop-versions', version);
  await assertAbsent(versionRoot);
  const originalLedger = existsSync(ledgerPath) ? await readFile(ledgerPath) : null;
  const ledger = originalLedger ? JSON.parse(originalLedger.toString('utf8')) : { schemaVersion: 1, versions: {} };
  expect(ledger.versions?.[version], 'UNVERIFIED: the fixture ledger already names this disposable version').toBeUndefined();
  const createdVersionsRoot = !existsSync(path.dirname(versionRoot));
  try {
    await mkdir(versionRoot, { recursive: true, mode: 0o700 });
    await writeFile(path.join(versionRoot, 'manifest.json'), JSON.stringify({ product: 'hermes-desktop', hermesVersion: version, sequence: 99_999 }), { mode: 0o600 });
    // A well-formed Ed25519-sized signature that no trusted key produced.
    await writeFile(path.join(versionRoot, 'manifest.sig'), Buffer.alloc(64).toString('base64'), { mode: 0o600 });
    await writeFile(ledgerPath, `${JSON.stringify({ schemaVersion: 1, versions: { ...ledger.versions, [version]: { attempts: 0, sequence: 99_999, state: 'pending' } } }, null, 2)}\n`, { mode: 0o600 });

    // The first Hermes attachment in the new document must select the staged update.
    const desktop = await hermesDesktop(page);
    await waitForHermesUsable(desktop);
    await expect(page.locator('.hermes-fallback-notice'), 'the shell must say the bundled copy is running and why')
      .toHaveText(`Hermes ${version} failed to start; running the bundled copy.`);
    const recorded = JSON.parse(await readFile(ledgerPath, 'utf8'));
    expect(recorded.versions[version], 'the forged update must be recorded bad so it is never retried').toMatchObject({ state: 'bad', reason: 'validation-or-import-failed' });
    expect(await hermesHistoryIds(desktop), 'the bundled fallback must serve the owned history').not.toEqual([]);
  } finally {
    if (originalLedger) await writeFile(ledgerPath, originalLedger, { mode: 0o600 });
    else await rm(ledgerPath, { force: true });
    await rm(createdVersionsRoot ? path.dirname(versionRoot) : versionRoot, { recursive: true, force: true });
  }
});
