import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { expect, OwnedRecords, test } from './feature-test';
import { companionFixture } from './helpers/w2-companions-fixture';
import { addDayflowCards, fixtureDayflowJournal, removeDayflowCards } from './helpers/w3-companions-dayflow-transport';

// Import refusals against the real packaged Dayflow management surface (Settings > Dayflow, backed by
// apps/api_server/src/integrations/dayflow/service.ts). The canonical write needs an authenticated owner/project source
// consent bound to the CURRENT configuration generation (qualification_binding.ts activeDayflowSourceConsent;
// authenticated_memory_client.ts writeCanonicalObservation): without one the create fails and the ledger keeps the card
// as a held pending create, which a later consented import completes exactly once. A journal identity/schema change after
// preview is refused before any write: the commit route revalidates the applied journal first (management_adapter.ts
// requireAppliedSelection -> service.ts revalidateAppliedJournalSelectionNow) and answers SOURCE_CHANGED, so a held
// create stays pending. (service.ts producerStillCurrent is only the backstop for a change racing the write itself.)
// All journal-binding specs share the fixture journal (see fixtureDayflowJournal); this one adds and removes its own cards.

const DATE = '2026-10-03';
const at = (hour: number) => Math.floor(Date.UTC(2026, 9, 3, hour, 0, 0) / 1000);
const OLD_ATIME = new Date('2000-01-01T00:00:00Z');

function statusValue(page: Page, term: string) {
  return page.getByTestId('dayflow-status').locator('div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${term}$`) }) }).locator('dd');
}

async function openDayflowSettings(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=dayflow');
  await expect(page.getByTestId('dayflow-settings')).toBeVisible({ timeout: 30_000 });
  await expect(statusValue(page, 'Stored observations')).toHaveText(/^\d+$/, { timeout: 30_000 });
}

async function ownedIds(page: Page) {
  return page.locator('[data-testid^="dayflow-forget-"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid')!.slice('dayflow-forget-'.length)));
}

const notice = (page: Page) => page.getByTestId('dayflow-settings').getByRole('alert');

async function atime(file: string) { return (await stat(file)).atimeMs; }

/** Select the journal through the UI, save, enable, and turn on automatic import (required for a consent binding). */
async function bind(page: Page, journal: string) {
  await page.getByTestId('dayflow-bundle-path').fill(journal);
  await page.getByTestId('dayflow-check-source').click();
  await expect(notice(page)).toHaveText('Journal verified. Save configuration before enabling.');
  await page.getByTestId('dayflow-timezone').fill('UTC');
  await page.getByTestId('dayflow-save').click();
  await expect(notice(page)).toHaveText('Dayflow configuration saved and source status refreshed.');
  await expect(statusValue(page, 'Readiness')).toHaveText('ready');
  await page.getByTestId('dayflow-enable').click();
  await expect(notice(page)).toHaveText('Manual Dayflow integration enabled.');
  await expect(statusValue(page, 'State')).toHaveText('Enabled');
  await setAutomatic(page, true);
}

async function setAutomatic(page: Page, on: boolean) {
  const box = page.getByTestId('dayflow-automatic-import');
  if (on) await box.check(); else await box.uncheck();
  await page.getByTestId('dayflow-save').click();
  await expect(notice(page)).toHaveText('Dayflow configuration saved and source status refreshed.');
  await expect(statusValue(page, 'Automatic import')).toHaveText(on ? 'On' : 'Off');
}

/** Preview DATE and import exactly the card with `title`; returns the receipt notice text. */
async function importCard(page: Page, title: string): Promise<{ candidateId: string; receipt: string }> {
  await page.getByTestId('dayflow-date').fill(DATE);
  await page.getByTestId('dayflow-preview').click();
  const results = page.getByTestId('dayflow-preview-results');
  await expect(results).toContainText(title, { timeout: 30_000 });
  const box = results.locator('label').filter({ hasText: title }).getByRole('checkbox');
  const candidateId = (await box.getAttribute('data-testid'))!.slice('dayflow-candidate-'.length);
  await box.check();
  await page.getByTestId('dayflow-import').click();
  await expect(notice(page)).toHaveText(new RegExp(`^${candidateId}: `), { timeout: 30_000 });
  return { candidateId, receipt: await notice(page).innerText() };
}

const HELD = /^[a-f0-9]{64}: pending \((IMPORT_UNCERTAIN|SELECTION_CONFLICT)\)$/;

test('[AI GAP:DAYFLOW-03] mounting Dayflow never reads the journal; an import is held, not committed, without consent, after a revoke, after a configuration change made the consent stale, and after the journal changed since preview; a wrong-schema SQLite journal is refused; the held card completes exactly once under fresh consent and a re-import is skipped @tier:no-model', async ({ page }) => {
  // Bug: the Settings mount (or a reload) opens the selected journal; a commit writes a stored observation with no
  // consent, a revoked consent, or a consent minted for an older configuration generation; a commit whose source changed
  // between preview and import is reported imported; a SQLite file without Dayflow's columns is accepted; a held
  // pending create is duplicated instead of completed; or importing an already-imported card adds a second observation.
  test.setTimeout(300_000);
  const fixture = companionFixture('Dayflow import refusals');
  const nonce = randomUUID().slice(0, 8);
  const titleX = `[smoke] Dayflow refusal X ${nonce}`;
  const titleY = `[smoke] Dayflow refusal Y ${nonce}`;
  const journal = await fixtureDayflowJournal(fixture.fixtureRoot);
  const cards = addDayflowCards(journal, [
    { start: at(10), title: titleX, summary: titleX },
    { start: at(11), title: titleY, summary: titleY },
  ]);
  const scratch = await mkdtemp(path.join(fixture.fixtureRoot, `w5-dayflow-refusals-${nonce}-`));
  await chmod(scratch, 0o700);
  const wrongSchema = path.join(scratch, 'chunks.sqlite');
  const wrong = new DatabaseSync(wrongSchema);
  try { wrong.exec('CREATE TABLE timeline_cards (id INTEGER PRIMARY KEY, start_ts INTEGER, title TEXT, summary TEXT)'); } finally { wrong.close(); }

  const consentRecords = new OwnedRecords(page, 'sessions', 'dayflow-refusal');
  const projectName = consentRecords.prefix;
  const projectDir = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-refusal-consent-'));
  await chmod(projectDir, 0o700);
  let projectId: string | undefined;
  let scope: { sessionId: string; projectId: string } | undefined;
  let enabled = false;
  let consented = false;
  let probeColumn = false;
  const toForget: string[] = [];
  let failure: unknown;
  const consent = async (action: 'grant' | 'revoke') => {
    const response = await consentRecords.api!.fetch('/dayflow-agent/source-consent', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ schemaVersion: 1, action, ...scope! }),
    });
    expect(response.status, `Dayflow source consent ${action}`).toBe(202);
    consented = action === 'grant';
  };
  const alterJournal = (sql: string) => { const db = new DatabaseSync(journal); try { db.exec(sql); } finally { db.close(); } };
  try {
    await consentRecords.open();
    const created = await consentRecords.api!.fetch('/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: projectName, cwd: projectDir }),
    });
    const project = await created.json() as { id?: string; name?: string; cwd?: string };
    if (project.id && project.name === projectName && project.cwd === projectDir) projectId = project.id;
    expect(created.status, 'owned consent project').toBe(201);
    consentRecords.directory = projectDir;
    const chat = await consentRecords.create(' chat');
    expect(chat.projectId).toBe(projectId);
    scope = { sessionId: String(chat.id), projectId: projectId! };

    await openDayflowSettings(page);
    await expect(statusValue(page, 'State'), 'UNVERIFIED: Dayflow is already enabled in this fixture').toHaveText('Off');
    const ownedBefore = await ownedIds(page);
    const countBefore = Number(await statusValue(page, 'Stored observations').innerText());
    const count = () => expect(statusValue(page, 'Stored observations'));
    enabled = true;
    await bind(page, journal);

    // 1. No source access on mount: a fresh document over an enabled, bound journal must not open it.
    await utimes(journal, OLD_ATIME, (await stat(journal)).mtime);
    expect(await atime(journal)).toBe(OLD_ATIME.getTime());
    await page.reload();
    await openDayflowSettings(page);
    await expect(statusValue(page, 'State')).toHaveText('Enabled');
    await expect(statusValue(page, 'Readiness')).toHaveText('ready');
    await page.waitForTimeout(3_000);
    expect(await atime(journal), 'mounting Dayflow Settings must not read the selected journal').toBe(OLD_ATIME.getTime());

    // 2. No consent: the import is held as a pending create, nothing is stored. (Previewing reads the journal: that
    // atime change is the positive control proving the mount observation above could see a read.)
    const noConsent = await importCard(page, titleX);
    expect(await atime(journal), 'positive control: a preview must read the journal').not.toBe(OLD_ATIME.getTime());
    expect(noConsent.receipt, 'an import without consent must be held, not imported').toMatch(HELD);
    await count().toHaveText(String(countBefore));
    const heldX = (await ownedIds(page)).filter(id => !ownedBefore.includes(id));
    expect(heldX, 'exactly one held pending create for X').toHaveLength(1);
    toForget.push(heldX[0]);
    await expect(page.getByTestId(`dayflow-forget-${heldX[0]}`), 'a held create is not a stored observation').toBeDisabled();
    await expect(page.locator('.settings-row', { has: page.getByTestId(`dayflow-forget-${heldX[0]}`) })).toContainText('pending_create');

    // 3. Fresh consent completes the held create exactly once.
    await consent('grant');
    const granted = await importCard(page, titleX);
    expect(granted.receipt, 'a consented import completes the held card').toBe(`${granted.candidateId}: imported`);
    await count().toHaveText(String(countBefore + 1));
    expect((await ownedIds(page)).filter(id => !ownedBefore.includes(id)), 'completion reuses the held row, never a second one').toEqual(heldX);
    await expect(page.getByTestId(`dayflow-forget-${heldX[0]}`)).toBeEnabled();

    // 4. Duplicate import of the same card is skipped.
    const duplicate = await importCard(page, titleX);
    expect(duplicate.receipt, 'a re-import of an imported card must be skipped').toBe(`${duplicate.candidateId}: skipped`);
    await count().toHaveText(String(countBefore + 1));
    expect((await ownedIds(page)).filter(id => !ownedBefore.includes(id))).toEqual(heldX);

    // 5. Revoked consent: Y is held.
    await consent('revoke');
    const revoked = await importCard(page, titleY);
    expect(revoked.receipt, 'an import after revocation must be held').toMatch(HELD);
    await count().toHaveText(String(countBefore + 1));
    const heldY = (await ownedIds(page)).filter(id => !ownedBefore.includes(id) && !heldX.includes(id));
    expect(heldY, 'exactly one held pending create for Y').toHaveLength(1);
    toForget.push(heldY[0]);

    // 6. Stale qualification: consent granted, then a configuration save mints a new generation the consent is not for.
    await consent('grant');
    await setAutomatic(page, false);
    await setAutomatic(page, true);
    const stale = await importCard(page, titleY);
    expect(stale.receipt, 'an import under a consent for an older configuration generation must be held').toMatch(HELD);
    await count().toHaveText(String(countBefore + 1));

    // 7. Source changed since preview: fresh consent, preview, then the journal's schema changes before Import.
    await consent('grant');
    await page.getByTestId('dayflow-date').fill(DATE);
    await page.getByTestId('dayflow-preview').click();
    const results = page.getByTestId('dayflow-preview-results');
    await expect(results).toContainText(titleY);
    const boxY = results.locator('label').filter({ hasText: titleY }).getByRole('checkbox');
    await boxY.check();
    alterJournal('ALTER TABLE timeline_cards ADD COLUMN w5_probe TEXT');
    probeColumn = true;
    await page.getByTestId('dayflow-import').click();
    // The real contract is a whole-commit refusal (HTTP SOURCE_CHANGED, gateway/dayflow.ts dayflowErrorMessages), not a
    // per-candidate receipt: nothing is written, so Y must still be the same held pending create afterwards.
    await expect(notice(page), 'an import whose journal changed since preview must be refused')
      .toHaveText('The selected Dayflow source changed.', { timeout: 30_000 });
    // The refusal leaves the status pane as it was; a fresh mount reads the server's readiness and ledger. The failed
    // revalidation drops the applied journal, so the server reports "changed" (service.ts readiness, readerSourceInvalidated).
    // Regression caught (120ff97d53): the still-bound reader's hasVerifiedBinding() kept reporting "ready".
    await page.reload();
    await openDayflowSettings(page);
    await count().toHaveText(String(countBefore + 1));
    await expect(statusValue(page, 'Readiness'), 'a changed journal must drop out of ready, visibly').toHaveText('changed');
    expect((await ownedIds(page)).filter(id => !ownedBefore.includes(id)).sort(), 'the refused import must not add a row').toEqual([...heldX, ...heldY].sort());
    await expect(page.getByTestId(`dayflow-forget-${heldY[0]}`), 'Y must still be held, not stored').toBeDisabled();
    await expect(page.locator('.settings-row', { has: page.getByTestId(`dayflow-forget-${heldY[0]}`) })).toContainText('pending_create');

    // 8. Wrong-schema SQLite is refused at selection; the restored journal (same file, same columns) rebinds.
    alterJournal('ALTER TABLE timeline_cards DROP COLUMN w5_probe');
    probeColumn = false;
    await page.getByTestId('dayflow-bundle-path').fill(wrongSchema);
    await page.getByTestId('dayflow-check-source').click();
    await expect(notice(page), 'a SQLite file without the Dayflow columns must never be verified').toHaveText('Source is unverified.');
    await bind(page, journal);

    // 9. Fresh consent on the rebound journal completes held Y exactly once.
    await consent('grant');
    const completed = await importCard(page, titleY);
    expect(completed.receipt).toBe(`${completed.candidateId}: imported`);
    await count().toHaveText(String(countBefore + 2));
    expect((await ownedIds(page)).filter(id => !ownedBefore.includes(id)).sort()).toEqual([...heldX, ...heldY].sort());

    for (const id of [...toForget]) { await forget(page, id); toForget.splice(toForget.indexOf(id), 1); }
    await count().toHaveText(String(countBefore));
    await consent('revoke');
    await disable(page);
    enabled = false;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    if (probeColumn) await attempt(async () => alterJournal('ALTER TABLE timeline_cards DROP COLUMN w5_probe'));
    // A held card that never completed stays a pending create the UI cannot forget; name it rather than hide it.
    for (const id of toForget) await attempt(() => forget(page, id));
    if (consented) await attempt(() => consent('revoke'));
    if (enabled) await attempt(() => disable(page));
    removeDayflowCards(journal, cards);
    await attempt(() => rm(scratch, { recursive: true, force: true }));
    await attempt(() => consentRecords.cleanup({ keepDirectory: true }));
    if (consentRecords.api) {
      await attempt(async () => {
        type Project = { id: string; name: string; cwd: string };
        const owned = (await consentRecords.api!.json<Project[]>('/projects?includeArchived=true')).filter(row => row.name === projectName && row.cwd === projectDir);
        if (projectId) expect(owned.map(row => row.id)).toContain(projectId);
        for (const row of owned) expect((await consentRecords.api!.fetch(`/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' })).status).toBe(204);
      });
    }
    await attempt(() => rm(projectDir, { recursive: true, force: true }));
    if (errors.length && failure === undefined) throw new AggregateError(errors, 'Dayflow refusal cleanup failed');
  }
});

async function forget(page: Page, memoryId: string) {
  await openDayflowSettings(page);
  const button = page.getByTestId(`dayflow-forget-${memoryId}`);
  await expect(button).toBeEnabled();
  page.once('dialog', dialog => void dialog.accept());
  await button.click();
  await expect(button).toHaveCount(0, { timeout: 30_000 });
}

async function disable(page: Page) {
  await page.getByTestId('dayflow-disable').click();
  await expect(notice(page)).toHaveText('Dayflow disabled. Existing observations remain available to forget.');
  await expect(statusValue(page, 'State')).toHaveText('Off');
}
