import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { assertAbsent, companionFixture } from './helpers/w2-companions-fixture';

const UNAVAILABLE = 'OpenDesign isn’t running. Open the OpenDesign app, then select Retry.';
const TRUSTED_EXECUTABLE = '/Applications/Open Design.app/Contents/MacOS/Open Design';

/** Any guest the host attached for OpenDesign is an http://127.0.0.1 page in the shared CDP browser. */
const loopbackGuests = (page: Page) => page.context().browser()!.contexts().flatMap(context => context.pages())
  .filter(candidate => !candidate.isClosed() && /^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(candidate.url()));

test('[AI GAP:open-design-host-tool] with no verified OpenDesign service (even a forged runtime identity naming the trusted app) the tool says it is not running, offers Retry, and never attaches a guest @tier:no-model', async ({ page }) => {
  // Bug: the readiness check trusts an identity file that names the installed executable without proving the
  // process, an unavailable service renders as a blank "attached" workspace, or Retry silently succeeds with nothing.
  const fixture = companionFixture('OpenDesign readiness');
  const nonce = randomUUID().slice(0, 8);
  // discoverOpenDesignRuntime scans "<HOME>/Library/Application Support/Open Design*/namespaces/*/runtime".
  const appRoot = path.join(fixture.fixtureRoot, 'home', 'Library', 'Application Support', `Open Design qualification-${nonce}`);
  await assertAbsent(appRoot);
  const runtime = path.join(appRoot, 'namespaces', 'qualification', 'runtime');
  try {
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    // Paired identity documents naming the trusted installed executable, but owned by this test runner's pid
    // (never an OpenDesign process) and a loopback port nothing serves.
    await writeFile(path.join(runtime, 'headless-root.json'), JSON.stringify({ pid: process.pid, executablePath: TRUSTED_EXECUTABLE }), { mode: 0o600 });
    await writeFile(path.join(runtime, 'web-root.json'), JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:9' }), { mode: 0o600 });

    // Real entry: Agents → Tools → OpenDesign → Open.
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    const card = page.getByTestId('agent-tool-open-design');
    await expect(card, 'UNVERIFIED: this build does not wire the OpenDesign host').not.toContainText('Not available in this version of Rhythm.');
    await card.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page).toHaveURL(/#\/open-design$/);
    const tool = page.getByTestId('page-open-design');
    await expect(tool.getByRole('heading', { name: 'OpenDesign is unavailable' })).toBeVisible({ timeout: 30_000 });
    await expect(tool.getByRole('alert')).toHaveText(UNAVAILABLE);
    await expect(page.getByRole('region', { name: 'OpenDesign workspace' }), 'an unavailable service must not leave a blank workspace').toHaveCount(0);

    const bridge = await page.evaluate(async () => {
      const view = (window as any).rhythmShell.openDesignView;
      return { status: await view.getStatus(), attach: await view.attach(), bounds: await view.setBounds({ x: 0, y: 0, width: 400, height: 300 }) };
    });
    expect(bridge, 'readiness and attach must refuse the forged runtime with the fixed actionable copy').toEqual({
      status: { state: 'unavailable', code: 'unavailable' }, attach: { ok: false, reason: UNAVAILABLE }, bounds: false,
    });

    // Retry re-runs the real readiness check and returns to the same honest state, never a blank success.
    await tool.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(tool.getByRole('alert')).toHaveText(UNAVAILABLE, { timeout: 30_000 });
    await expect(tool.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    expect(loopbackGuests(page), 'no OpenDesign guest may be attached for an unverified runtime').toEqual([]);

    // Off the OpenDesign route the bridge has no authority at all.
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    expect(await page.evaluate(async () => (window as any).rhythmShell.openDesignView.attach())).toEqual({ ok: false, reason: UNAVAILABLE });
    expect(loopbackGuests(page)).toEqual([]);
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
});
