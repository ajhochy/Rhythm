// COLONY-01: a corrupted colony-desktop artifact is refused. Needs the harness patch
// w6-patches/B-harness-restart-app-path.patch (packaged.restart({ appPath })).
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFile, copyFile, constants, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { API, expect, expectOwnedEngineRestart, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn, type PackagedApp } from './packaged-app';
import { colonyScene, companionFixture, withColonyMode } from './helpers/w2-companions-fixture';

// The packaged artifact root is main-owned (Resources/colony-desktop inside the signed app; colony-host.mjs
// resolveColonyRuntimeConfig), so the purpose-built corrupted candidate is an APFS clone of the candidate under test
// inside the disposable fixture (cp -c: no extra space, the original's bytes never change). The artifact is resolved on
// every attach (colony-service.mjs start and colony-view.mjs attach), so one clone launch can show the untouched
// artifact attaching (positive control) and each defect refused, toggled between attaches.
// A fresh attach is what verifies: leaving #/colony by a hash navigation only SUSPENDS the verified attachment
// (colony-view.mjs did-navigate-in-page -> suspendCurrent) and returning in the same mode RESUMES it without resolving
// the artifact again (attach: current.headless === headless -> resumeCurrent). That is safe, not a bypass: the resumed
// scene was verified when it attached and every asset it requests is re-hashed against the seal per request
// (createColonyAssetHandler -> 404 on a changed asset). So each variant first reloads the host document, which disposes
// the attachment (did-start-navigation, main frame, not same-document -> disposeCurrent), and proves it is gone.
// Seen at 120ff97d53 without this: the first variant's scene check found the resumed "Bot Crossing scene" (status Ready).

const COULD_NOT_OPEN = 'Bot Crossing could not open';
const refusal = (reason: string) => `Colony artifact ${reason}. Rebuild the pinned Colony artifact.`;

type Variant = { name: string; reason: string; apply: () => Promise<void>; revert: () => Promise<void> };

function scenePages(page: Page) {
  return page.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    if (candidate.isClosed()) return false;
    try { return new URL(candidate.url()).protocol === 'rhythm-colony:'; } catch { return false; }
  });
}

/** Live Colony workers started from `artifact` (its own embedded-worker.mjs on the command line). */
function workers(artifact: string): number[] {
  const worker = path.join(artifact, 'server', 'embedded-worker.mjs');
  return execFileSync('/bin/ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    return match && match[2].includes(worker) ? [Number(match[1])] : [];
  });
}

async function relaunch(packaged: PackagedApp, appPath?: string): Promise<Page> {
  // Typed loosely so this spec also compiles before the harness patch lands; the appPath check below catches its absence.
  const restart = packaged.restart as (options?: { appPath?: string }) => Promise<Page>;
  const page = await restart(appPath ? { appPath } : undefined);
  if (appPath && packaged.appPath !== appPath) throw new Error('UNVERIFIED: packaged.restart ignored the alternate bundle — requires w6-patches/B-harness-restart-app-path.patch');
  await waitForSignedIn(page);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  return page;
}

/** The current mode's attach is refused with exactly `reason`: no scene document, no worker, and Retry revalidates. */
async function expectRefused(page: Page, artifact: string, reason: string, label: string) {
  await expect(page.getByRole('heading', { name: COULD_NOT_OPEN, exact: true }), `${label}: Bot Crossing must say it could not open`).toBeVisible({ timeout: 60_000 });
  const alert = page.locator('.colony-error').getByRole('alert');
  await expect(alert, `${label}: the refusal must name the artifact defect`).toHaveText(refusal(reason));
  expect(scenePages(page), `${label}: no scene document may load from a refused artifact`).toEqual([]);
  expect(workers(artifact), `${label}: no Colony worker may start from a refused artifact`).toEqual([]);
  await page.locator('.colony-error').getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(alert, `${label}: Retry must revalidate and refuse again, never load a cached or fallback artifact`).toHaveText(refusal(reason), { timeout: 60_000 });
  await page.waitForTimeout(1_000);
  expect(scenePages(page)).toEqual([]);
  expect(workers(artifact)).toEqual([]);
}

/** Dispose any live (possibly suspended) attachment so the next attach is fresh and must verify the artifact. */
async function detach(page: Page, artifact: string, label: string) {
  await page.reload();
  await waitForSignedIn(page);
  await expect.poll(() => scenePages(page).length, { timeout: 30_000, message: `${label}: a host reload must dispose the scene` }).toBe(0);
  await expect.poll(() => workers(artifact).length, { timeout: 30_000, message: `${label}: a host reload must stop the worker` }).toBe(0);
}

async function expectAttached(page: Page, artifact: string, label: string) {
  await withColonyMode(page, 'scene', async () => {
    const scene = await colonyScene(page);
    expect(new URL(scene.url()).host, `${label}: the pinned scene document`).toBe('app');
    await expect.poll(() => workers(artifact).length, { timeout: 30_000, message: `${label}: the clone's own worker serves the scene` }).toBe(1);
  });
}

test('[AI GAP:COLONY-01] a corrupted, incomplete or unsealed colony-desktop artifact in a purpose-built candidate is refused in scene and list mode with an explicit reason, never loads a scene or starts a worker, and Retry revalidates, while the same untouched artifact attaches @tier:no-model', async ({ packaged }) => {
  // Bug: a sealed artifact file whose bytes changed, a sealed file that is missing, or an extra file the seal does not
  // cover is still loaded (the scene document appears or a worker starts); list-only mode falls back to loading the
  // unverified artifact; the refusal is cached so the check never runs again, or a refused artifact is hidden behind a
  // generic message instead of the artifact defect.
  test.setTimeout(480_000);
  const fixture = companionFixture('Colony corrupted artifact');
  const original = packaged.appPath;
  const nonce = randomUUID().slice(0, 8);
  const scratch = await mkdtemp(path.join(fixture.fixtureRoot, `w6-colony-candidate-${nonce}-`));
  const clone = path.join(scratch, 'Rhythm.app');
  const artifact = path.join(clone, 'Contents/Resources/colony-desktop');
  const sealed = 'renderer/assets/CREDITS.md';
  const removable = 'renderer/assets/lighting/README.md';
  const extra = 'renderer/assets/w6-unsealed.js';
  const originalArtifact = path.join(original, 'Contents/Resources/colony-desktop');
  const digest = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
  const before = { sealed: await digest(path.join(originalArtifact, sealed)), removable: await digest(path.join(originalArtifact, removable)) };
  const park = (name: string) => path.join(scratch, `parked-${name}`);
  const variants: Variant[] = [
    {
      name: 'corrupted', reason: `integrity check failed for ${sealed}`,
      apply: async () => { await copyFile(path.join(artifact, sealed), park('sealed'), constants.COPYFILE_FICLONE); await appendFile(path.join(artifact, sealed), '\n'); },
      revert: () => rename(park('sealed'), path.join(artifact, sealed)),
    },
    {
      name: 'missing asset', reason: `integrity entry is missing or not a regular file: ${removable}`,
      apply: () => rename(path.join(artifact, removable), park('removable')),
      revert: () => rename(park('removable'), path.join(artifact, removable)),
    },
    {
      name: 'unsealed file', reason: `unverified file is missing from integrity: ${extra}`,
      apply: () => writeFile(path.join(artifact, extra), 'globalThis.w6 = 1;\n', { mode: 0o644, flag: 'wx' }),
      revert: () => rm(path.join(artifact, extra)),
    },
  ];
  let launchedClone = false;
  let failure: unknown;
  expectOwnedEngineRestart(); // two deliberate relaunches: into the clone, then back to the candidate
  try {
    execFileSync('/bin/cp', ['-Rpc', original, clone]);
    if (!(await stat(path.join(artifact, 'manifest.json')).catch(() => null))?.isFile()) throw new Error('UNVERIFIED: this candidate ships no Resources/colony-desktop artifact to corrupt');
    launchedClone = true;
    const page = await relaunch(packaged, clone);
    await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    expect(await page.evaluate(async () => (await (window as any).rhythmShell.colonyView.getStatus()).enabled), 'UNVERIFIED: the fixture must enable Bot Crossing for identity A').toBe(true);

    // Positive control: the clone's untouched artifact attaches, so each refusal below is its defect's.
    await expectAttached(page, artifact, 'untouched clone');
    for (const variant of variants) {
      await detach(page, artifact, variant.name);
      await variant.apply();
      try {
        await withColonyMode(page, 'scene', () => expectRefused(page, artifact, variant.reason, `${variant.name} (scene)`));
        await withColonyMode(page, 'list', () => expectRefused(page, artifact, variant.reason, `${variant.name} (list-only)`));
      } finally { await variant.revert(); }
    }
    // Refusal is not sticky: the repaired artifact attaches again on the next attach.
    await expectAttached(page, artifact, 'repaired clone');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    // Back to the candidate under test first (this quits the clone), then remove only this test's clone tree.
    if (launchedClone) await attempt(() => relaunch(packaged));
    await attempt(async () => expect(packaged.appPath, 'the worker must be back on the candidate under test').toBe(original));
    await attempt(() => rm(scratch, { recursive: true, force: true }));
    await attempt(async () => expect({ sealed: await digest(path.join(originalArtifact, sealed)), removable: await digest(path.join(originalArtifact, removable)) },
      'the candidate under test must be byte-for-byte untouched').toEqual(before));
    if (errors.length && failure === undefined) throw new AggregateError(errors, 'Colony corrupted-candidate cleanup failed');
  }
});
