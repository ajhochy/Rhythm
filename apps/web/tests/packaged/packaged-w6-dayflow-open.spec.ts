import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { API, expect, expectOwnedEngineRestart, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn, type PackagedApp } from './packaged-app';
import { assertAbsent, companionFixture } from './helpers/w2-companions-fixture';

// Explicit Open, relaunch, launch failure and a vanished installed app, through the real Settings button, preload and
// main validator (apps/electron/src/dayflow-desktop.mjs). Only the final OS launcher is replaced: main runs
// execFile('open', ['-a', <validated root>]) through its own PATH, and this test relaunches Rhythm with a fixture-owned
// `open` first on PATH that records the request (the owned launch receipt) and exits 0, or 1 when told to fail.
// The real Dayflow is never started, deliberately: LaunchServices does not hand the app the fixture HOME and Dayflow's
// NSHomeDirectory() ignores HOME anyway, so any launched copy would open the operator's real Dayflow data; the only
// copies that pass validation are 2.6.0 builds older than the operator's own install (a downgrade of that data); and
// while the operator's Dayflow runs, `open -a` only focuses it, so a new pid could never be attributed to Rhythm.

const STATUS = () => (window as any).rhythmShell.dayflowDesktop.getDayflowDesktopStatus();
const OPEN = () => (window as any).rhythmShell.dayflowDesktop.openDayflowDesktop();
const READY = { status: 'ready', version: '2.6.0', build: '133', identifier: 'teleportlabs.com.Dayflow' };
const INVALID = { status: 'unavailable', code: 'ARTIFACT_INVALID' };
const LAUNCH_FAILED = { status: 'unavailable', code: 'LAUNCH_FAILED' };

/** Pids of any running Dayflow.app main executable (the operator's own copy included, so only a NEW pid counts). */
function dayflowPids(): number[] {
  const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  return table.split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    return match && /Dayflow\.app\/Contents\/MacOS\//.test(match[2]) ? [Number(match[1])] : [];
  });
}

async function relaunch(packaged: PackagedApp): Promise<Page> {
  const page = await packaged.restart();
  await waitForSignedIn(page);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  return page;
}

async function settingsReadiness(page: Page) {
  // A fresh mount is what reads status: goto of the URL the page is already on is a same-document hash navigation that
  // keeps the mounted panel (and its last Open result) on screen, so reload in that case (seen at 120ff97d53: the vanished
  // app's IPC status was already ARTIFACT_INVALID while the never-remounted panel still showed "Native app ready").
  const target = 'rhythm://app/index.html#/settings?settingsSection=dayflow';
  if (page.url() === target) await page.reload(); else await page.goto(target);
  await expect(page.getByTestId('dayflow-native-settings')).toBeVisible({ timeout: 30_000 });
  const readiness = page.getByTestId('dayflow-native-readiness');
  await expect(readiness).not.toHaveText('Checking native app…', { timeout: 60_000 });
  return readiness;
}

/** One real click on Settings' Open button, waiting for the request to settle. */
async function clickOpen(page: Page) {
  const button = page.getByTestId('dayflow-open-native');
  await expect(button).toHaveText('Open Dayflow');
  await button.click();
  await expect(button).toHaveText('Open Dayflow', { timeout: 60_000 });
}

test('[AI GAP:DAYFLOW-01] explicit Open asks the OS to launch exactly the validated installed Dayflow once per click and can relaunch it, a failed launch is shown unavailable and recovers, and an installed app that vanished after startup is refused without falling back to the bundled copy @tier:no-model', async ({ packaged }) => {
  // Bug: Open launches the bundled copy (or any path other than the validated installed root), issues more than one
  // launch per click or one on render/status, a second Open is swallowed (no relaunch), a launch the OS refused is
  // reported ready, a failed launch leaves Open stuck, or an installed app removed after startup silently falls through
  // to the bundled copy and launches it.
  test.setTimeout(420_000);
  const fixture = companionFixture('Dayflow explicit launch');
  const applications = path.join(fixture.fixtureRoot, 'home', 'Applications');
  const installed = path.join(applications, 'Dayflow.app');
  await assertAbsent(installed);
  const bundled = path.join(packaged.appPath, 'Contents/Resources/dayflow-desktop/Dayflow.app');
  if (!(await stat(bundled).catch(() => null))?.isDirectory()) throw new Error('UNVERIFIED: this candidate bundles no Dayflow.app — requires a build with Resources/dayflow-desktop/Dayflow.app to clone the installed candidate from');
  const nonce = randomUUID().slice(0, 8);
  const scratch = await mkdtemp(path.join(fixture.fixtureRoot, `w6-dayflow-open-${nonce}-`));
  const bin = path.join(scratch, 'bin');
  const receipts = path.join(scratch, 'open-receipts.log');
  const mode = path.join(scratch, 'open-mode');
  const vanished = path.join(scratch, 'vanished', 'Dayflow.app');
  const createdApplications = !(await stat(applications).catch(() => null));
  const originalPath = process.env.PATH;
  let planted = false;
  let stubbed = false;
  let failure: unknown;
  /** Every launch request main made, as its exact argv. */
  const launches = async () => (await readFile(receipts, 'utf8').catch(() => ''))
    .split('--end--\n').filter(Boolean).map(entry => entry.replace(/\n$/, '').split('\n'));
  expectOwnedEngineRestart(); // two deliberate relaunches: with the stub launcher and planted app, then without them
  try {
    await mkdir(bin, { mode: 0o700 });
    await writeFile(path.join(bin, 'open'), [
      '#!/bin/sh',
      '# w6 qualification stand-in for /usr/bin/open: records the launch request, never launches anything.',
      `{ printf '%s\\n' "$@"; printf '%s\\n' '--end--'; } >> '${receipts}'`,
      `[ "$(cat '${mode}' 2>/dev/null)" = fail ] && exit 1`,
      'exit 0',
      '',
    ].join('\n'), { mode: 0o700, flag: 'wx' });
    await chmod(path.join(bin, 'open'), 0o700);
    await mkdir(path.dirname(vanished), { mode: 0o700 });
    await mkdir(applications, { recursive: true, mode: 0o700 });
    execFileSync('/bin/cp', ['-Rpc', bundled, installed]);
    planted = true;
    // Only `open` is shadowed: plutil/codesign/lipo/spctl still resolve to the real tools, so validation is real.
    process.env.PATH = `${bin}:${originalPath ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`;
    stubbed = true;
    const page = await relaunch(packaged);
    const operatorDayflow = dayflowPids();

    // Positive control: the untampered installed clone validates, so every outcome below is the launcher's.
    const ready = await page.evaluate(STATUS);
    if (ready?.status !== 'ready') {
      throw new Error(`UNVERIFIED: an untampered APFS clone of the bundled Dayflow is not ready inside the app (${JSON.stringify(ready)}) — the same in-app validation rejection packaged-w5-dayflow-artifact.spec.ts reports; launch behaviour needs a candidate whose installed copy validates in-run`);
    }
    expect(ready).toEqual(READY);

    // Render and status alone never ask the OS to launch anything.
    const readiness = await settingsReadiness(page);
    await expect(readiness).toHaveText('Native app ready');
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await expect(page.getByTestId('agent-tool-dayflow')).toContainText('Dayflow', { timeout: 30_000 });
    await page.waitForTimeout(3_000);
    expect(await launches(), 'rendering Settings or the catalog, or reading status, must never launch Dayflow').toEqual([]);

    // One click = exactly one launch request, for exactly the validated installed root (not the bundled copy).
    await settingsReadiness(page);
    await clickOpen(page);
    await expect(readiness, 'a launched app stays ready').toHaveText('Native app ready');
    const launch = ['-a', installed];
    expect(await launches(), 'one explicit Open must ask the OS to launch the validated installed Dayflow once').toEqual([launch]);
    // Relaunch: a second explicit Open asks again (open -a relaunches a quit app or focuses a running one).
    await clickOpen(page);
    expect(await launches(), 'a second explicit Open must issue its own launch request').toEqual([launch, launch]);

    // Launch failure: the OS refuses; the panel must say unavailable and the IPC result must name the failure.
    await writeFile(mode, 'fail', { mode: 0o600 });
    await clickOpen(page);
    await expect(readiness, 'a refused launch must not be reported ready').toHaveText('Native app unavailable');
    expect(await page.evaluate(OPEN), 'Open must report the failed launch, not success').toEqual(LAUNCH_FAILED);
    expect(await launches(), 'a failed launch is still exactly one request per Open').toEqual([launch, launch, launch, launch]);
    // Recovery: the next explicit Open after the OS accepts again launches and shows ready.
    await writeFile(mode, 'ok', { mode: 0o600 });
    await clickOpen(page);
    await expect(readiness, 'Open must recover after a failed launch').toHaveText('Native app ready');
    expect(await launches()).toHaveLength(5);

    // Missing app: the installed Dayflow disappears after Rhythm started. Status and Open must refuse it, never fall
    // through to the bundled copy (which would report ready and be launched).
    await rename(installed, vanished);
    expect(await page.evaluate(STATUS), 'a vanished installed app must be refused, not replaced by the bundled copy').toEqual(INVALID);
    const missing = await settingsReadiness(page);
    await expect(missing).toHaveText('Native app unavailable');
    await clickOpen(page);
    await expect(missing, 'Open must revalidate and keep a vanished app unavailable').toHaveText('Native app unavailable');
    expect(await page.evaluate(OPEN)).toEqual(INVALID);
    await page.waitForTimeout(2_000);
    expect(await launches(), 'a vanished app must never be launched, nor the bundled copy instead').toHaveLength(5);
    expect(dayflowPids().filter(pid => !operatorDayflow.includes(pid)), 'no Dayflow process may start during this test').toEqual([]);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    // Only this test's planted clone and scratch tree (created by it under the disposable fixture).
    if (planted) await attempt(() => rm(installed, { recursive: true, force: true }));
    if (createdApplications) await attempt(() => rmdir(applications));
    await attempt(() => rm(scratch, { recursive: true, force: true }));
    // The stub launcher is in the app's environment and main records the installed path at launch: relaunch clean.
    if (stubbed || planted) await attempt(() => relaunch(packaged));
    if (errors.length && failure === undefined) throw new AggregateError(errors, 'Dayflow explicit-launch cleanup failed');
  }
});

test('[AI GAP:DAYFLOW-01] status and Settings refuse a vanished fixture-owned installed Dayflow without bundled fallback, then recover when the same clone returns; no Open action is requested @tier:no-model', async ({ packaged }) => {
  // Bug: main forgets the installed candidate after it vanishes and silently validates the bundled copy,
  // or a fresh Settings mount still promises Ready after status has rejected the recorded installed path.
  // This is status/disappearance coverage only; the separate positive Open case above remains unchanged.
  test.setTimeout(420_000);
  const fixture = companionFixture('Dayflow installed-candidate disappearance');
  const { lstat } = await import('node:fs/promises');
  const applications = path.join(fixture.fixtureRoot, 'home', 'Applications');
  const installed = path.join(applications, 'Dayflow.app');
  await assertAbsent(installed);
  const bundled = path.join(packaged.appPath, 'Contents/Resources/dayflow-desktop/Dayflow.app');
  if (!(await lstat(bundled)).isDirectory()) throw new Error('UNVERIFIED: the signed candidate has no real bundled Dayflow.app directory to clone');
  const scratch = await mkdtemp(path.join(fixture.fixtureRoot, 'w6-dayflow-disappearance-'));
  const scratchIdentity = await lstat(scratch);
  const staged = path.join(scratch, 'Dayflow.app');
  const vanished = path.join(scratch, 'vanished', 'Dayflow.app');
  let createdApplications = false;
  let planted = false;
  let current: string | undefined;
  let cloneIdentity: { dev: number; ino: number } | undefined;
  let failure: unknown;
  const assertOwnedClone = async (target: string) => {
    expect([installed, staged, vanished], 'only this test\'s three clone locations are owned').toContain(target);
    const info = await lstat(target);
    expect(info.isDirectory() && !info.isSymbolicLink(), 'the owned clone must stay a real directory').toBe(true);
    expect({ dev: info.dev, ino: info.ino }, 'never move or remove a replacement directory').toEqual(cloneIdentity);
  };
  expectOwnedEngineRestart(); // capture the planted path, then restore the original candidate selection
  try {
    await chmod(scratch, 0o700);
    await mkdir(path.dirname(vanished), { mode: 0o700 });
    const appDirectory = await lstat(applications).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (appDirectory) expect(appDirectory.isDirectory() && !appDirectory.isSymbolicLink()).toBe(true);
    else { await mkdir(applications, { mode: 0o700 }); createdApplications = true; }
    execFileSync('/bin/cp', ['-Rpc', bundled, staged]);
    current = staged;
    const copied = await lstat(staged);
    cloneIdentity = { dev: copied.dev, ino: copied.ino };
    await assertOwnedClone(staged);
    await assertAbsent(installed);
    await rename(staged, installed);
    current = installed;
    planted = true;
    const before = dayflowPids(); // observation only: never signal any discovered process
    const page = await relaunch(packaged);

    // The real validator must accept this exact installed clone before disappearance is meaningful.
    expect(await page.evaluate(STATUS), 'untouched installed clone must validate in this signed candidate').toEqual(READY);
    await expect(await settingsReadiness(page)).toHaveText('Native app ready');
    await assertOwnedClone(installed);
    await rename(installed, vanished);
    current = vanished;
    await assertAbsent(installed);
    expect(await page.evaluate(STATUS), 'the recorded installed path is invalid; the valid bundle is not a fallback').toEqual(INVALID);
    await expect(await settingsReadiness(page), 'a fresh Settings mount must expose the rejected installed path').toHaveText('Native app unavailable');

    // Return the very same inode as a recovery control; no Open IPC, button click or PATH shim is used.
    await assertOwnedClone(vanished);
    await assertAbsent(installed);
    await rename(vanished, installed);
    current = installed;
    expect(await page.evaluate(STATUS), 'restoring the unchanged clone must recover validation').toEqual(READY);
    await expect(await settingsReadiness(page)).toHaveText('Native app ready');
    expect(dayflowPids().filter(pid => !before.includes(pid)), 'no new Dayflow process was observed during status-only checks').toEqual([]);
  } catch (error) {
    failure = error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    if (current) await attempt(async () => { await assertOwnedClone(current!); await rm(current!, { recursive: true }); });
    // Preserve uncertain state on ownership failure; never delete an unproved replacement tree.
    if (errors.length === 0) await attempt(async () => {
      const info = await lstat(scratch);
      expect(info.isDirectory() && !info.isSymbolicLink()).toBe(true);
      expect({ dev: info.dev, ino: info.ino }).toEqual({ dev: scratchIdentity.dev, ino: scratchIdentity.ino });
      await rm(scratch, { recursive: true });
    });
    if (createdApplications && errors.length === 0) await attempt(() => rmdir(applications));
    if (planted && errors.length === 0) await attempt(() => relaunch(packaged));
    if (errors.length) throw new AggregateError(failure === undefined ? errors : [failure, ...errors], 'Dayflow status-only clone cleanup failed');
    if (failure !== undefined) throw failure;
  }
});
