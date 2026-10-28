import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { API, expect, expectOwnedEngineRestart, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn, type PackagedApp } from './packaged-app';
import { assertAbsent, companionFixture } from './helpers/w2-companions-fixture';

// The Dayflow desktop opener has exactly two main-owned candidates (apps/electron/src/main.mjs ~545):
// $HOME/Applications/Dayflow.app (recorded at launch when present) and the copy bundled in Rhythm.app. A packaged
// launch uses HOME=<fixtureRoot>/home (packaged-app.ts packagedLaunchEnvironment), so a test can plant the installed
// candidate. An installed candidate that fails validation is refused WITHOUT falling through to the bundled copy
// (dayflow-desktop.mjs resolveCandidate), and both status and Open revalidate on every call — so once the installed
// path exists at launch, its contents can be swapped between variants without another relaunch, and Open on a refused
// variant can never launch any Dayflow.

/** Pids of any running Dayflow.app main executable (the operator's own copy included, so only a NEW pid counts). */
function dayflowPids(): number[] {
  const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  return table.split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    return match && /Dayflow\.app\/Contents\/MacOS\//.test(match[2]) ? [Number(match[1])] : [];
  });
}

type Variant = 'valid' | 'badSignature' | 'wrongBundleId' | 'wrongArchitecture';

/**
 * Each variant is an APFS clone of the bundled, signed Dayflow (cp -c: no extra space, exact bytes, symlinks and modes
 * kept) with exactly one defect, verified against apps/electron/src/dayflow-desktop-artifact.mjs to fail at its own
 * check and nowhere earlier:
 * - badSignature: one sealed resource gains a byte → `codesign --verify --deep --strict -R` fails.
 * - wrongBundleId: Info.plist CFBundleIdentifier rewritten → the identifier check fails before any codesign call.
 * - wrongArchitecture: an x86_64 slice is added beside the untouched signed arm64 slice → codesign -d still reports
 *   Dayflow's identifier and team (the native slice), and only `lipo -archs` ("x86_64 arm64") refuses it.
 */
function buildVariant(source: string, destination: string, variant: Variant, scratch: string) {
  execFileSync('/bin/cp', ['-Rpc', source, destination]);
  if (variant === 'badSignature') return appendFile(path.join(destination, 'Contents/Resources/AnalyticsEventDictionary.md'), '\n');
  if (variant === 'wrongBundleId') {
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'com.example.not-dayflow', path.join(destination, 'Contents/Info.plist')]);
    return;
  }
  if (variant === 'wrongArchitecture') {
    const executable = path.join(destination, 'Contents/MacOS/Dayflow');
    const foreign = path.join(scratch, 'x86_64-slice');
    const fat = path.join(scratch, 'fat-dayflow');
    execFileSync('/usr/bin/lipo', ['/bin/ls', '-thin', 'x86_64', '-output', foreign]);
    execFileSync('/usr/bin/lipo', ['-create', executable, foreign, '-output', fat]);
    execFileSync('/bin/mv', [fat, executable]);
    return chmod(executable, 0o755);
  }
}

const STATUS = () => (window as any).rhythmShell.dayflowDesktop.getDayflowDesktopStatus();
const INVALID = { status: 'unavailable', code: 'ARTIFACT_INVALID' };
const UNAUTHORIZED = { status: 'unavailable', code: 'UNAUTHORIZED' };

async function relaunch(packaged: PackagedApp): Promise<Page> {
  const page = await packaged.restart();
  await waitForSignedIn(page);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  return page;
}

async function settingsReadiness(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=dayflow');
  await expect(page.getByTestId('dayflow-native-settings')).toBeVisible({ timeout: 30_000 });
  const readiness = page.getByTestId('dayflow-native-readiness');
  await expect(readiness).not.toHaveText('Checking native app…', { timeout: 60_000 });
  return readiness;
}

test('[AI GAP:DAYFLOW-01] an installed Dayflow candidate is shown ready without being launched on render, while bad-signature, wrong-bundle-id and wrong-architecture copies are each refused by status and Open, never launched, never replaced by the bundled copy, and no renderer-supplied path or command is honoured @tier:no-model', async ({ packaged }) => {
  // Bug: rendering Settings or the Agent tools catalog launches Dayflow (no explicit click); the validator drops one
  // of its checks (sealed-resource signature, bundle identifier, exact architecture) so a tampered copy reports ready
  // or is launched by Open; an invalid installed candidate silently falls through to the bundled copy; or a path or
  // command passed to the preload bridge reaches main (status would then report the renderer's valid path as ready,
  // or the command would create its marker file).
  test.setTimeout(420_000);
  const fixture = companionFixture('Dayflow installed-candidate variants');
  const applications = path.join(fixture.fixtureRoot, 'home', 'Applications');
  const installed = path.join(applications, 'Dayflow.app');
  await assertAbsent(installed);
  const bundled = path.join(packaged.appPath, 'Contents/Resources/dayflow-desktop/Dayflow.app');
  if (!(await stat(bundled).catch(() => null))?.isDirectory()) throw new Error('UNVERIFIED: this candidate bundles no Dayflow.app — requires a build with Resources/dayflow-desktop/Dayflow.app to clone variants from');
  const nonce = randomUUID().slice(0, 8);
  const scratch = await mkdtemp(path.join(fixture.fixtureRoot, `w5-dayflow-variants-${nonce}-`));
  const createdApplications = !(await stat(applications).catch(() => null));
  const parked = (variant: Variant) => path.join(scratch, variant, 'Dayflow.app');
  const variants: Variant[] = ['valid', 'badSignature', 'wrongBundleId', 'wrongArchitecture'];
  let planted = false;
  let failure: unknown;
  expectOwnedEngineRestart(); // two deliberate relaunches: plant the candidate, then restore the launch without it
  try {
    for (const variant of variants) {
      await mkdir(path.dirname(parked(variant)), { recursive: true });
      await buildVariant(bundled, parked(variant), variant, scratch);
    }
    await mkdir(applications, { recursive: true, mode: 0o700 });
    await rename(parked('valid'), installed);
    planted = true;
    let page = await relaunch(packaged);
    // Swap the installed candidate's contents: `from` goes back to its parking slot, `to` takes the installed path.
    let current: Variant = 'valid';
    const install = async (to: Variant) => {
      await rename(installed, parked(current));
      await rename(parked(to), installed);
      current = to;
    };

    // Positive control: the untampered clone must validate, or every refusal below could be the environment's.
    const ready = await page.evaluate(STATUS);
    if (ready?.status !== 'ready') {
      throw new Error(`UNVERIFIED: an untampered APFS clone of the bundled Dayflow is not ready inside the app (${JSON.stringify(ready)}) — the same in-app validation rejection that fails packaged-ai-companions.spec.ts "original signed application artifact is ready"; variant refusals cannot be attributed to their defects until the unmodified artifact validates in-run`);
    }
    expect(ready, 'the installed candidate reports its own validated metadata').toEqual({ status: 'ready', version: '2.6.0', build: '133', identifier: 'teleportlabs.com.Dayflow' });

    // No launch on render: Settings shows ready and the catalog lists Dayflow, yet nothing is launched without a click.
    const beforeRender = dayflowPids();
    await expect(await settingsReadiness(page)).toHaveText('Native app ready');
    await expect(page.getByTestId('dayflow-open-native')).toHaveText('Open Dayflow');
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await expect(page.getByTestId('agent-tool-dayflow')).toContainText('Dayflow', { timeout: 30_000 });
    await page.waitForTimeout(3_000);
    expect(dayflowPids().filter(pid => !beforeRender.includes(pid)), 'rendering a ready Dayflow must never launch it').toEqual([]);

    for (const variant of ['badSignature', 'wrongBundleId', 'wrongArchitecture'] as const) {
      await install(variant);
      const before = dayflowPids();
      expect(await page.evaluate(STATUS), `${variant}: status must refuse the tampered installed candidate, not fall back to the bundled copy`).toEqual(INVALID);
      const readiness = await settingsReadiness(page);
      await expect(readiness, `${variant}: Settings must not promise a ready app`).toHaveText('Native app unavailable');
      await page.getByTestId('dayflow-open-native').click();
      await expect(page.getByTestId('dayflow-open-native')).toHaveText('Open Dayflow', { timeout: 60_000 });
      await expect(readiness, `${variant}: Open must revalidate and keep it unavailable`).toHaveText('Native app unavailable');
      expect(await page.evaluate(() => (window as any).rhythmShell.dayflowDesktop.openDayflowDesktop()), `${variant}: Open must refuse`).toEqual(INVALID);
      await page.waitForTimeout(2_000);
      expect(dayflowPids().filter(pid => !before.includes(pid)), `${variant}: a refused artifact must never be launched`).toEqual([]);
    }

    // Renderer-supplied path or command: the installed candidate is refused, the valid clone sits at a known path, and
    // a command would leave a marker. Honouring the path would turn status ready; honouring the command makes the marker.
    const validPath = parked('valid');
    const marker = path.join(scratch, 'renderer-command-ran');
    const before = dayflowPids();
    const forged = await page.evaluate(async ({ validPath, marker }) => {
      const bridge = (window as any).rhythmShell.dayflowDesktop;
      const command = { command: '/usr/bin/touch', args: [marker], path: validPath, appRoot: validPath };
      return {
        statusPath: await bridge.getDayflowDesktopStatus(validPath),
        statusObject: await bridge.getDayflowDesktopStatus(command),
        openPath: await bridge.openDayflowDesktop(validPath),
        openCommand: await bridge.openDayflowDesktop(command),
        openShell: await bridge.openDayflowDesktop(`/usr/bin/touch ${marker}`),
      };
    }, { validPath, marker });
    for (const [call, result] of Object.entries(forged)) {
      expect([INVALID, UNAUTHORIZED], `${call}: a renderer argument must be dropped or denied, never used as the candidate`).toContainEqual(result);
    }
    await page.waitForTimeout(2_000);
    expect(await stat(marker).then(() => true, () => false), 'a renderer-supplied command must never run').toBe(false);
    expect(dayflowPids().filter(pid => !before.includes(pid)), 'a renderer-supplied path must never be launched').toEqual([]);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    // Only this test's own planted candidate and scratch tree (created by it under the disposable fixture).
    if (planted) await attempt(() => rm(installed, { recursive: true }));
    if (createdApplications) await attempt(() => rmdir(applications));
    await attempt(() => rm(scratch, { recursive: true, force: true }));
    // main records the installed path at launch; relaunch so later specs see the normal candidate set again.
    if (planted) await attempt(() => relaunch(packaged));
    if (errors.length && failure === undefined) throw new AggregateError(errors, 'Dayflow installed-candidate cleanup failed');
  }
});
