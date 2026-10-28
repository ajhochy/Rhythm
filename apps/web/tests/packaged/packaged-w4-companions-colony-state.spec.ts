import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { colonyProfileDir, colonyScene, companionFixture, withColonyMode, type CompanionManifest } from './helpers/w2-companions-fixture';
import { readSceneState, removeOwnedStateKeys, writeSceneState, type ColonyState } from './helpers/w4-companions-colony-state';

const statePath = (fixture: CompanionManifest) => path.join(colonyProfileDir(fixture), 'state', 'colony.json');
const stateBytes = async (fixture: CompanionManifest) => existsSync(statePath(fixture)) ? readFile(statePath(fixture)) : null;
const sha = (bytes: Buffer | null) => bytes && createHash('sha256').update(bytes).digest('hex');

/** A private import file plus the qualification dialog control that hands main its selections in order. */
async function importFixture(fixture: CompanionManifest, nonce: string, selections: (file: string) => string[]) {
  const control = path.join(fixture.fixtureRoot, 'colony-import-control.json');
  if (existsSync(control)) throw new Error('UNVERIFIED: a Colony import control is already armed in this fixture — requires an idle import dialog.');
  const root = await mkdtemp(path.join(fixture.fixtureRoot, 'w4-colony-import-'));
  await chmod(root, 0o700);
  const ids = [0, 1, 2].map(index => `codex:00000000-0000-4000-8000-${nonce.slice(0, 11)}${index}`);
  const project = `project:w4-${nonce}`;
  const file = path.join(root, 'state-v3.json');
  await writeFile(file, JSON.stringify({
    version: 3, archived: ids, archivedAt: {}, opened: [], plots: {}, seen: {}, hiddenProjects: [], viewedAt: { [ids[0]]: 1_700_000_000_000 },
    projectOverrides: { [project]: 'group-w4' }, projectAliases: {}, projectMigrations: {}, sessionMigrations: {}, settings: null, updatedAt: 10,
  }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  // Written only after the file exists, so the control never names a path this test does not own.
  await writeFile(control, JSON.stringify({ v: 1, selections: selections(file) }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return {
    file, ids, project,
    async cleanup() { await rm(control, { force: true }); await rm(root, { recursive: true, force: true }); },
  };
}

async function openSettings(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
  await expect(page.getByRole('button', { name: 'Choose state file' })).toBeEnabled({ timeout: 30_000 });
}

/** Remove the nonce rows a test imported, through the actual scene's owned writer. */
async function removeImported(page: Page, owned: { ids: string[]; project: string }) {
  await withColonyMode(page, 'scene', async () => {
    const scene = await colonyScene(page);
    await removeOwnedStateKeys(scene, { archived: owned.ids, viewedAt: owned.ids, projectOverrides: [owned.project] });
  });
}

test('[AI GAP:COLONY-04] a Colony save against a stale baseUpdatedAt is refused as a state conflict, the winning save stays durable, and the scene channel keeps serving @tier:no-model', async ({ page }) => {
  // Bug: the owned store accepts a whole-state write whose base no longer matches (a second tab pastes over the
  // first one's work — the standalone server's HTTP 409 path), the conflict is reported as success or a generic
  // failure, or the refusal tears down the scene's channel.
  const fixture = companionFixture('Bot Crossing state conflict');
  const nonce = randomUUID().slice(0, 8);
  const winner = `rhythm:w4-conflict-${nonce}-winner`;
  const loser = `rhythm:w4-conflict-${nonce}-stale`;
  await withColonyMode(page, 'scene', async () => {
    const scene = await colonyScene(page);
    let wrote = false;
    try {
      // The scene may save on its own between our read and write; retry only the winner, never the stale save.
      let base: ColonyState | null = null;
      let saved: { updatedAt: number } | { error: string } = { error: 'not attempted' };
      for (let attempt = 0; attempt < 5 && !('updatedAt' in saved); attempt++) {
        base = await readSceneState(scene);
        saved = await writeSceneState(scene, { ...base, viewedAt: { ...base.viewedAt, [winner]: 1_700_000_000_001 } }, base.updatedAt);
        if ('error' in saved) expect(saved.error, 'only a concurrent scene save may refuse the first write').toMatch(/^\[colony:state_conflict\] /);
      }
      expect(saved, 'the up-to-date save must be accepted').toHaveProperty('updatedAt');
      wrote = true;
      const winnerAt = (saved as { updatedAt: number }).updatedAt;
      expect(winnerAt, 'every accepted save must advance updatedAt').toBeGreaterThan(base!.updatedAt);

      const stale = await writeSceneState(scene, { ...base!, viewedAt: { ...base!.viewedAt, [loser]: 1_700_000_000_002 } }, base!.updatedAt);
      expect(stale, 'a save whose base the winner replaced must be refused as a conflict').toEqual({ error: '[colony:state_conflict] Saved colony changed; reload before saving' });

      const after = await readSceneState(scene);
      expect(after.viewedAt[winner], 'the winning save must stay durable').toBe(1_700_000_000_001);
      expect(after.viewedAt[loser], 'the refused save must not land').toBeUndefined();
      const disk = JSON.parse((await stateBytes(fixture))!.toString('utf8')) as ColonyState;
      expect({ winner: disk.viewedAt[winner], loser: disk.viewedAt[loser] ?? null }, 'the owned file must match the scene readback')
        .toEqual({ winner: 1_700_000_000_001, loser: null });
      // A future-dated base (a restored or hand-edited file moving backwards) is a conflict too, not a pass.
      const ahead = await writeSceneState(scene, { ...after, viewedAt: { ...after.viewedAt, [loser]: 1 } }, after.updatedAt + 60_000);
      expect(ahead).toEqual({ error: '[colony:state_conflict] Saved colony changed; reload before saving' });
      expect((await readSceneState(scene)).viewedAt[loser], 'the scene channel must keep serving after conflicts').toBeUndefined();
    } finally {
      if (wrote) await removeOwnedStateKeys(scene, { viewedAt: [winner, loser] });
    }
  });
});

test('[AI GAP:COLONY-04] importing the same state file twice merges once: the second import previews the same counts and leaves the owned state byte-for-byte unchanged @tier:no-model', async ({ page }) => {
  // Bug: a repeated import duplicates archived ids, rewrites the state (bumping updatedAt and a backup) for no
  // change, drops unrelated current state, or mutates the source file it read.
  const fixture = companionFixture('Bot Crossing duplicate import');
  const nonce = randomUUID().replaceAll('-', '');
  const imported = await importFixture(fixture, nonce, file => [file, file]);
  let committed = false;
  try {
    const sourceHash = sha(await readFile(imported.file));
    const before = await stateBytes(fixture);
    const prior = before ? JSON.parse(before.toString('utf8')) as ColonyState : null;
    const preview = page.getByLabel('Import preview');
    const status = page.locator('.colony-settings').getByRole('status');

    await openSettings(page);
    await page.getByRole('button', { name: 'Choose state file' }).click();
    await expect(preview).toContainText('3 archived · 1 viewed · 1 groups');
    await page.getByRole('button', { name: 'Import this state' }).click();
    committed = true;
    await expect(status).toContainText(/^Imported /);
    const once = await stateBytes(fixture);
    const merged = JSON.parse(once!.toString('utf8')) as ColonyState;
    expect(merged.archived.filter(id => imported.ids.includes(id)).sort(), 'the first import must merge every archived id').toEqual([...imported.ids].sort());
    expect(merged.viewedAt[imported.ids[0]]).toBe(1_700_000_000_000);
    expect(merged.projectOverrides[imported.project]).toBe('group-w4');
    if (prior) expect(prior.archived.filter(id => !merged.archived.includes(id)), 'import must preserve unrelated current state').toEqual([]);

    await openSettings(page);
    await page.getByRole('button', { name: 'Choose state file' }).click();
    await expect(preview, 'the repeated file previews the same counts').toContainText('3 archived · 1 viewed · 1 groups');
    await page.getByRole('button', { name: 'Import this state' }).click();
    await expect(status).toContainText(/^Imported /);
    await expect(preview).toHaveCount(0);
    expect(sha(await stateBytes(fixture)), 'a repeated import must be idempotent: no rewrite of the owned state').toBe(sha(once));
    expect(merged.archived.filter(id => id === imported.ids[0]), 'no archived id may be duplicated').toHaveLength(1);
    expect(sha(await readFile(imported.file)), 'import must leave the source file byte-for-byte unchanged').toBe(sourceHash);
  } finally {
    if (committed) await removeImported(page, imported);
    await imported.cleanup();
  }
  const final = await stateBytes(fixture);
  expect(final?.toString('utf8') ?? '', 'cleanup must remove every nonce-owned import row').not.toContain(nonce.slice(0, 11));
});

test('[AI GAP:COLONY-04] cancelling the state-file chooser imports nothing — including after an earlier preview, whose armed file must not stay committable @tier:no-model', async ({ page }) => {
  // Bug: a cancelled chooser shows an error or merges something, or (product defect fixed by
  // COMPANIONS-colony-import-cancel.patch) preview A then cancel a reselection hides A's preview while main keeps A
  // armed, so a later commit merges the file the user backed out of.
  const fixture = companionFixture('Bot Crossing import cancel');
  const nonce = randomUUID().replaceAll('-', '');
  // Selections: A for the preview, then an exhausted control — the qualification dialog's cancel.
  const imported = await importFixture(fixture, nonce, file => [file]);
  let leaked = false;
  try {
    const before = sha(await stateBytes(fixture));
    const preview = page.getByLabel('Import preview');
    const commit = () => page.evaluate(() => (window as any).rhythmShell.colonyView.commitImport());
    await openSettings(page);
    expect(await commit(), 'nothing previewed: commit must be refused').toEqual({ ok: false, reason: 'Choose and preview a Bot Crossing state file first.' });

    await page.getByRole('button', { name: 'Choose state file' }).click();
    await expect(preview).toContainText('3 archived · 1 viewed · 1 groups');
    await page.getByRole('button', { name: 'Choose state file' }).click();
    await expect(preview, 'a cancelled reselection must clear the earlier preview').toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Choose state file' })).toBeEnabled();
    await expect(page.locator('.colony-settings').getByRole('alert'), 'a cancel is not an error').toHaveCount(0);
    await expect(page.locator('.colony-settings').getByRole('status'), 'a cancel reports no import').toHaveCount(0);

    const late = await commit();
    leaked = late?.ok === true;
    expect(late, 'a cancelled reselection must retire the earlier preview').toEqual({ ok: false, reason: 'Choose and preview a Bot Crossing state file first.' });
    expect(sha(await stateBytes(fixture)), 'cancel must leave the owned state byte-for-byte unchanged').toBe(before);
  } finally {
    if (leaked) await removeImported(page, imported);
    await imported.cleanup();
  }
});
