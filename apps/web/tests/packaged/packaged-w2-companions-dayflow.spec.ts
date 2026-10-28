import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { companionFixture, storeHashes } from './helpers/w2-companions-fixture';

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

test('[AI GAP:DAYFLOW-01] a Dayflow artifact that fails validation is shown unavailable and Open never launches it @tier:no-model', async ({ page }) => {
  // Bug: an invalid (unsigned, unnotarized or altered) Dayflow bundle is still launched by Open, or the
  // settings row promises a ready app that the main-process validator rejected.
  companionFixture('Dayflow invalid artifact');
  const status = await page.evaluate(async () => (window as any).rhythmShell.dayflowDesktop.getDayflowDesktopStatus());
  if (status?.status === 'ready') {
    throw new Error('UNVERIFIED: this candidate\'s Dayflow artifact validated, so the invalid-artifact path cannot be observed without altering a signed bundle — requires a candidate whose bundled Dayflow fails codesign/spctl validation');
  }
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
});

const DATE = '2026-10-01';
const at = (hour: number) => Math.floor(Date.UTC(2026, 9, 1, hour, 0, 0) / 1000);

async function createJournal(root: string, nonce: string) {
  const journal = path.join(root, 'chunks.sqlite');
  const db = new DatabaseSync(journal);
  try {
    db.exec(`CREATE TABLE timeline_cards (id INTEGER PRIMARY KEY, start_ts INTEGER, end_ts INTEGER, title TEXT, summary TEXT,
      detailed_summary TEXT, category TEXT, subcategory TEXT, metadata TEXT, is_deleted INTEGER DEFAULT 0)`);
    const insert = db.prepare('INSERT INTO timeline_cards VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)');
    insert.run(1, at(10), at(10) + 1_800, `[smoke] Dayflow card A ${nonce}`, `[smoke] Dayflow card A ${nonce}`, 'Work', 0);
    insert.run(2, at(11), at(11) + 1_800, `[smoke] Dayflow card B ${nonce}`, `[smoke] Dayflow card B ${nonce} https://example.invalid/notes?token=qualification-only`, 'Work', 0);
    // A synthetic credential-shaped summary: never a real secret, but it must be withheld from preview.
    insert.run(3, at(12), at(12) + 1_800, `[smoke] Dayflow card C ${nonce}`, `[smoke] Dayflow card C ${nonce} api_key= qualification-not-a-secret`, 'Work', 0);
    insert.run(4, at(13), at(13) + 1_800, `[smoke] Dayflow card D ${nonce}`, `[smoke] Dayflow card D ${nonce}`, 'Work', 1);
  } finally { db.close(); }
  await chmod(journal, 0o600);
  return journal;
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
  const journal = await createJournal(root, nonce);
  const malformed = path.join(root, 'malformed.sqlite');
  await writeFile(malformed, 'not a Dayflow journal\n', { mode: 0o600, flag: 'wx' });
  const before = await storeHashes([journal, malformed]);
  const section = page.getByTestId('dayflow-settings');
  const notice = section.getByRole('alert');
  let enabled = false;
  let imported: string | undefined;
  try {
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
    await disable(page);
    enabled = false;
    expect(await storeHashes([journal, malformed]), 'forget and disable must not write the journal').toEqual(before);
  } finally {
    // Best-effort cleanup only when an assertion above failed first.
    if (imported) await forget(page, imported).catch(() => undefined);
    if (enabled) await disable(page).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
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
