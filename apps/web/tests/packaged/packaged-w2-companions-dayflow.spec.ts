import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, lstat, mkdir, mkdtemp, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { API, expect, expectOwnedEngineRestart, OwnedRecords, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { assertAbsent, companionFixture, storeHashes } from './helpers/w2-companions-fixture';
import { assertOwnedPath } from './helpers/w2-research-owned';
import { addDayflowCards, fixtureDayflowJournal, removeDayflowCards } from './helpers/w3-companions-dayflow-transport';

/** Pids of any running Dayflow.app main executable (the operator's own copy included, so only a NEW pid counts). */
function dayflowPids(): number[] {
  const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  return table.split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    return match && /Dayflow\.app\/Contents\/MacOS\//.test(match[2]) ? [Number(match[1])] : [];
  });
}

async function openDayflowSettings(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=dayflow');
  await expect(page.getByTestId('dayflow-native-settings')).toBeVisible({ timeout: 30_000 });
}

test('[AI GAP:DAYFLOW-01] a Dayflow artifact that fails validation is shown unavailable and Open never launches it @tier:no-model', async ({ packaged }) => {
  // Bug: an invalid (unsigned, unnotarized or altered) Dayflow bundle is still launched by Open, or the
  // settings row promises a ready app that the main-process validator rejected.
  test.setTimeout(420_000);
  const fixture = companionFixture('Dayflow invalid artifact');
  const home = path.join(fixture.fixtureRoot, 'home');
  const applications = path.join(home, 'Applications');
  const installed = path.join(applications, 'Dayflow.app');
  assertOwnedPath(home, fixture.fixtureRoot, 'directory');
  await assertAbsent(installed);
  const bundled = path.join(packaged.appPath, 'Contents/Resources/dayflow-desktop/Dayflow.app');
  expect((await lstat(bundled)).isDirectory(), 'the signed candidate must supply the Dayflow clone').toBe(true);
  const scratch = await mkdtemp(path.join(fixture.fixtureRoot, 'w2-dayflow-invalid-'));
  const clone = path.join(scratch, 'Dayflow.app');
  let createdApplications = false;
  let planted = false;
  let cloneIdentity: Awaited<ReturnType<typeof lstat>> | undefined;
  const errors: unknown[] = [];
  expectOwnedEngineRestart(); // discover the private installed candidate, then restore the original candidate set
  try {
    try { await mkdir(applications, { mode: 0o700 }); createdApplications = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    assertOwnedPath(applications, fixture.fixtureRoot, 'directory');
    assertOwnedPath(scratch, fixture.fixtureRoot, 'directory');
    // APFS clone preserves the reviewed artifact's bytes; only this private copy is ever altered.
    execFileSync('/bin/cp', ['-Rpc', bundled, clone]);
    assertOwnedPath(clone, scratch, 'directory');
    cloneIdentity = await lstat(clone);
    await assertAbsent(installed);
    await rename(clone, installed);
    planted = true;
    const page = await packaged.restart();
    await waitForSignedIn(page);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    // Positive control: an environmental validation failure must not masquerade as this defect's refusal.
    expect(await page.evaluate(async () => (window as any).rhythmShell.dayflowDesktop.getDayflowDesktopStatus()))
      .toEqual({ status: 'ready', version: '2.6.0', build: '133', identifier: 'teleportlabs.com.Dayflow' });
    const resource = path.join(installed, 'Contents/Resources/AnalyticsEventDictionary.md');
    assertOwnedPath(resource, installed, 'file');
    await appendFile(resource, '\n'); // one sealed resource changed: codesign must now reject the private clone

    const status = await page.evaluate(async () => (window as any).rhythmShell.dayflowDesktop.getDayflowDesktopStatus());
    expect(status, 'a rejected artifact must be reported as invalid, not missing or ready').toEqual({ status: 'unavailable', code: 'ARTIFACT_INVALID' });
    const before = dayflowPids();
    await openDayflowSettings(page);
    const readiness = page.getByTestId('dayflow-native-readiness');
    await expect(readiness).toHaveText('Native app unavailable', { timeout: 60_000 });
    await page.getByTestId('dayflow-open-native').click();
    await expect(page.getByTestId('dayflow-open-native')).toHaveText('Open Dayflow', { timeout: 60_000 });
    await expect(readiness).toHaveText('Native app unavailable');
    expect(await page.evaluate(async () => (window as any).rhythmShell.dayflowDesktop.openDayflowDesktop()), 'Open must revalidate and refuse the invalid artifact')
      .toEqual({ status: 'unavailable', code: 'ARTIFACT_INVALID' });
    await page.waitForTimeout(3_000);
    expect(dayflowPids().filter(pid => !before.includes(pid)), 'Open must never launch a rejected Dayflow artifact').toEqual([]);
  } catch (error) { errors.push(error); } finally {
    try {
      if (planted) {
        assertOwnedPath(installed, fixture.fixtureRoot, 'directory');
        const current = await lstat(installed);
        expect([current.dev, current.ino], 'delete only the exact private clone this test installed')
          .toEqual([cloneIdentity!.dev, cloneIdentity!.ino]);
        await rm(installed, { recursive: true });
      }
      if (createdApplications) {
        assertOwnedPath(applications, fixture.fixtureRoot, 'directory');
        await rmdir(applications);
      }
      assertOwnedPath(scratch, fixture.fixtureRoot, 'directory');
      await rm(scratch, { recursive: true });
    } catch (error) { errors.push(error); }
    // main records installed-candidate presence at launch; later cases must rediscover the normal bundle.
    if (planted) try {
      const page = await packaged.restart();
      await waitForSignedIn(page);
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Dayflow invalid-artifact qualification failed');
});

const DATE = '2026-10-01';
const at = (hour: number) => Math.floor(Date.UTC(2026, 9, 1, hour, 0, 0) / 1000);

/** This test's cards in the fixture's shared journal: after any import in a fixture the product refuses every other
 * journal identity (SOURCE_CHANGED), so all journal-binding specs share one file (see fixtureDayflowJournal). */
async function createJournal(fixtureRoot: string, nonce: string) {
  const journal = await fixtureDayflowJournal(fixtureRoot);
  const cards = addDayflowCards(journal, [
    { start: at(10), title: `[smoke] Dayflow card A ${nonce}`, summary: `[smoke] Dayflow card A ${nonce}` },
    { start: at(11), title: `[smoke] Dayflow card B ${nonce}`, summary: `[smoke] Dayflow card B ${nonce} https://example.invalid/notes?token=qualification-only` },
    // A synthetic credential-shaped summary: never a real secret, but it must be withheld from preview.
    { start: at(12), title: `[smoke] Dayflow card C ${nonce}`, summary: `[smoke] Dayflow card C ${nonce} api_key= qualification-not-a-secret` },
    { start: at(13), title: `[smoke] Dayflow card D ${nonce}`, summary: `[smoke] Dayflow card D ${nonce}`, deleted: true },
  ]);
  return { journal, cards };
}

function statusValue(page: Page, term: string) {
  return page.getByTestId('dayflow-status').locator('div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${term}$`) }) }).locator('dd');
}

async function ownedIds(page: Page) {
  return page.locator('[data-testid^="dayflow-forget-"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid')!.slice('dayflow-forget-'.length)));
}

test('[AI GAP:DAYFLOW-03] a sanitized read-only journal is checked, consented, previewed with redaction, selectively imported into a durable owned observation, then forgotten and disabled, with its bytes unchanged @tier:no-model', async ({ page }) => {
  // Bug: a malformed journal reported ready, a preview that shows a credential-shaped or deleted card or a URL
  // query, an import of unselected cards, an owned observation that does not survive a reload or cannot be
  // forgotten, or any write to the selected journal.
  test.setTimeout(240_000);
  const fixture = companionFixture('Dayflow journal import');
  const nonce = randomUUID().slice(0, 8);
  const root = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-journal-'));
  await chmod(root, 0o700);
  const { journal, cards } = await createJournal(fixture.fixtureRoot, nonce);
  const malformed = path.join(root, 'malformed.sqlite');
  await writeFile(malformed, 'not a Dayflow journal\n', { mode: 0o600, flag: 'wx' });
  const before = await storeHashes([journal, malformed]);
  const section = page.getByTestId('dayflow-settings');
  const notice = section.getByRole('alert');
  // The canonical write is attributed only through an authenticated owner/project source consent bound to the
  // final configuration (DayflowPersistedQualificationAuthority.activeScope); a local selection alone cannot
  // manufacture one, so without it every import is IMPORT_UNCERTAIN. Consent comes from an owned chat in an owned project.
  const consentRecords = new OwnedRecords(page, 'sessions', 'dayflow-consent');
  const projectName = consentRecords.prefix;
  const projectDir = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-consent-'));
  await chmod(projectDir, 0o700);
  let projectId: string | undefined;
  let consentScope: { sessionId: string; projectId: string } | undefined;
  let enabled = false;
  let consented = false;
  let imported: string | undefined;
  let failure: unknown;
  const consent = (action: 'grant' | 'revoke') => consentRecords.api!.fetch('/dayflow-agent/source-consent', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, action, ...consentScope! }),
  });
  try {
    await consentRecords.open();
    const createdProject = await consentRecords.api!.fetch('/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: projectName, cwd: projectDir }),
    });
    const project = await createdProject.json() as { id?: string; name?: string; cwd?: string };
    if (project.id && project.name === projectName && project.cwd === projectDir) projectId = project.id;
    expect(createdProject.status, 'owned consent project').toBe(201);
    consentRecords.directory = projectDir;
    const chat = await consentRecords.create(' chat');
    expect(chat.projectId, 'the consenting chat must belong to the owned project').toBe(projectId);
    consentScope = { sessionId: String(chat.id), projectId: projectId! };

    await openDayflowSettings(page);
    await expect(statusValue(page, 'State'), 'UNVERIFIED: Dayflow is already enabled in this fixture').toHaveText('Off', { timeout: 30_000 });
    const ownedBefore = await ownedIds(page);
    const countBefore = Number(await statusValue(page, 'Stored observations').innerText());

    await page.getByTestId('dayflow-bundle-path').fill(malformed);
    await page.getByTestId('dayflow-check-source').click();
    await expect(notice, 'a malformed journal must never be reported ready').toHaveText('Source is unverified.');

    await page.getByTestId('dayflow-bundle-path').fill(journal);
    await page.getByTestId('dayflow-check-source').click();
    await expect(notice).toHaveText('Journal verified. Save configuration before enabling.');
    await page.getByTestId('dayflow-timezone').fill('UTC');
    await page.getByTestId('dayflow-save').click();
    await expect(notice).toHaveText('Dayflow configuration saved and source status refreshed.');
    await expect(statusValue(page, 'Readiness')).toHaveText('ready');
    await page.getByTestId('dayflow-enable').click();
    enabled = true;
    await expect(notice).toHaveText('Manual Dayflow integration enabled.');
    await expect(statusValue(page, 'State')).toHaveText('Enabled');
    // deriveDayflowQualificationBinding has no binding (so a grant is SOURCE_UNVERIFIED → 403) unless automatic
    // import is on, as in the qualification fixture's own consent setup. The real scheduler waits 15 minutes and
    // only scans the current-plus-two-prior days, so it cannot import this test's 2026-10-01 cards.
    await page.getByTestId('dayflow-automatic-import').check();
    await page.getByTestId('dayflow-save').click();
    await expect(notice).toHaveText('Dayflow configuration saved and source status refreshed.');
    await expect(statusValue(page, 'Automatic import')).toHaveText('On');
    // Every config update mints a new qualification generation, so consent is granted after the final one (Save).
    // Bug: an authenticated grant for the owner's own chat/project refused, or accepted without authorizing the import below.
    expect((await consent('grant')).status, 'authenticated Dayflow source consent').toBe(202);
    consented = true;

    await page.getByTestId('dayflow-date').fill(DATE);
    await page.getByTestId('dayflow-preview').click();
    const results = page.getByTestId('dayflow-preview-results');
    await expect(results).toContainText(`[smoke] Dayflow card A ${nonce}`);
    await expect(results).toContainText(`[smoke] Dayflow card B ${nonce} https://example.invalid/notes`);
    await expect(results, 'a URL query must be redacted from the preview').not.toContainText('token=qualification-only');
    await expect(results, 'a credential-shaped card must be withheld').not.toContainText(`card C ${nonce}`);
    await expect(results, 'a deleted card must not be offered').not.toContainText(`card D ${nonce}`);
    await expect(results.getByRole('checkbox')).toHaveCount(2);

    const cardA = results.locator('label').filter({ hasText: `[smoke] Dayflow card A ${nonce}` }).getByRole('checkbox');
    const candidateId = (await cardA.getAttribute('data-testid'))!.slice('dayflow-candidate-'.length);
    await cardA.check();
    await page.getByTestId('dayflow-import').click();
    await expect(notice, 'only the selected card may be imported').toHaveText(`${candidateId}: imported`);
    await expect(statusValue(page, 'Stored observations')).toHaveText(String(countBefore + 1));
    const added = (await ownedIds(page)).filter(id => !ownedBefore.includes(id));
    expect(added, 'exactly one new owned observation').toHaveLength(1);
    imported = added[0];

    // Durable: a fresh document reads the same owned observation back from the API ledger.
    await page.reload();
    await openDayflowSettings(page);
    await expect(page.getByTestId(`dayflow-forget-${imported}`)).toBeVisible({ timeout: 30_000 });
    await expect(statusValue(page, 'Stored observations')).toHaveText(String(countBefore + 1));
    expect(await storeHashes([journal, malformed]), 'check, preview and import must not write the journal').toEqual(before);

    await forget(page, imported);
    imported = undefined;
    await expect(statusValue(page, 'Stored observations')).toHaveText(String(countBefore));
    expect((await consent('revoke')).status, 'consent revocation').toBe(202);
    consented = false;
    await disable(page);
    enabled = false;
    expect(await storeHashes([journal, malformed]), 'forget and disable must not write the journal').toEqual(before);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Best-effort cleanup only when an assertion above failed first.
    if (imported) await forget(page, imported).catch(() => undefined);
    if (consented) await consent('revoke').catch(() => undefined);
    if (enabled) await disable(page).catch(() => undefined);
    // Only this test's cards; the journal file (its bound identity) stays for the next spec in the fixture.
    removeDayflowCards(journal, cards);
    await rm(root, { recursive: true, force: true });
    const cleanupErrors: unknown[] = [];
    try { await consentRecords.cleanup({ keepDirectory: true }); } catch (error) { cleanupErrors.push(error); }
    if (consentRecords.api) {
      try {
        // Adopt only this test's exact name and cwd (a POST may commit with its response lost); sessions go first.
        type Project = { id: string; name: string; cwd: string };
        const owned = (await consentRecords.api.json<Project[]>('/projects?includeArchived=true')).filter(row => row.name === projectName && row.cwd === projectDir);
        if (projectId) expect(owned.map(row => row.id)).toContain(projectId);
        for (const row of owned) expect((await consentRecords.api.fetch(`/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' })).status, 'owned project deletion').toBe(204);
      } catch (error) { cleanupErrors.push(error); }
    }
    await rm(projectDir, { recursive: true, force: true });
    if (cleanupErrors.length && failure === undefined) throw new AggregateError(cleanupErrors, 'Dayflow consent cleanup failed');
  }
});

async function forget(page: Page, memoryId: string) {
  const button = page.getByTestId(`dayflow-forget-${memoryId}`);
  await expect(button).toBeEnabled();
  page.once('dialog', dialog => void dialog.accept());
  await button.click();
  await expect(button, 'a forgotten observation must leave the owned list').toHaveCount(0, { timeout: 30_000 });
}

async function disable(page: Page) {
  await page.getByTestId('dayflow-disable').click();
  await expect(page.getByTestId('dayflow-settings').getByRole('alert')).toHaveText('Dayflow disabled. Existing observations remain available to forget.');
  await expect(statusValue(page, 'State')).toHaveText('Off');
}
