import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, expectedRevision } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type ImportFixture = {
  root: string;
  valid: string;
  malformed: string;
  harnessStore: string;
  control: string;
  marker: string;
};

async function sha256(file: string) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function sourceHashes(files: string[]) {
  // SQLite can create WAL/SHM siblings during a read; include absent-and-later-created sidecars in the digest.
  const entries = await Promise.all(files.flatMap(file => [file, `${file}-wal`, `${file}-shm`]).map(async (file) => {
    if (!existsSync(file)) return [file, null] as const;
    return [file, await sha256(file)] as const;
  }));
  return Object.fromEntries(entries);
}

async function createImportFixture(fixtureRoot: string): Promise<ImportFixture> {
  const root = await mkdtemp(path.join(fixtureRoot, 'colony-import-'));
  const nonce = randomUUID().replaceAll('-', '');
  const marker = `codex:00000000-0000-4000-8000-${nonce.slice(0, 12)}`;
  const valid = path.join(root, 'state-v3.json');
  const malformed = path.join(root, 'malformed-state.json');
  const harnessStore = path.join(root, 'harness-store.json');
  const control = path.join(fixtureRoot, 'colony-import-control.json');
  const archived = [marker, ...Array.from({ length: 6_999 }, (_, index) =>
    `codex:00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)];

  await writeFile(valid, JSON.stringify({
    version: 3, archived, archivedAt: {}, opened: [], plots: {}, seen: {}, hiddenProjects: [], viewedAt: {},
    projectOverrides: { 'project:qualification': 'group-a' }, projectAliases: {}, projectMigrations: {}, sessionMigrations: {}, settings: null, updatedAt: 10,
  }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await writeFile(malformed, '{broken', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await writeFile(harnessStore, JSON.stringify({ harness: 'qualification-only', nonce }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  // The qualification-only dialog controller consumes these two paths in order; the renderer never supplies either path.
  await writeFile(control, JSON.stringify({ v: 1, selections: [valid, malformed] }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return { root, valid, malformed, harnessStore, control, marker };
}

async function openColonySettings(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
  await expect(page.getByRole('button', { name: 'Choose state file' })).toBeVisible();
}

async function colonyScene(page: Page): Promise<Page> {
  await page.goto('rhythm://app/index.html#/colony');
  const find = () => page.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    const url = new URL(candidate.url());
    return url.protocol === 'rhythm-colony:' && url.pathname === '/index.html';
  });
  await expect.poll(() => find().length, { timeout: 60_000, message: 'actual Colony child did not attach for durable state readback' }).toBe(1);
  return find()[0];
}

async function importedState(scene: Page, marker: string) {
  return scene.evaluate(async expectedMarker => {
    const state = await (window as any).colonyEmbedded.request('state.read', {});
    return {
      hasMarker: Array.isArray(state.archived) && state.archived.includes(expectedMarker),
      archivedCount: Array.isArray(state.archived) ? state.archived.length : -1,
    };
  }, marker);
}

test('[AI Bot Crossing] packaged import previews, confirms, survives a fresh worker, and rejects malformed state @tier:no-model', async ({ page }) => {
  // Catches #1532: mocked success masks a native dialog/import that loses state or replaces valid state after malformed input.
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (!manifestPath) {
    throw new Error('UNVERIFIED: packaged Colony import has no disposable qualification fixture — requires RHYTHM_QUALIFICATION_FIXTURE_MANIFEST');
  }
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const fixture = await createImportFixture(manifest.fixtureRoot);
  try {
    await openColonySettings(page);
    const status = await page.evaluate(async () => (window as any).rhythmShell?.colonyView?.getStatus());
    expect(status).toMatchObject({ available: true, enabled: true });
    if (manifest.syntheticActor?.colonyImportDialog !== true) {
      throw new Error('UNVERIFIED: packaged Colony import cannot select a disposable state file — requires a qualification-fixture-gated native dialog control and durable state readback');
    }

    const stores = [fixture.valid, fixture.malformed, fixture.harnessStore, ...(existsSync(manifest.dbPath) ? [manifest.dbPath] : [])];
    const before = await sourceHashes(stores);
    await page.getByRole('button', { name: 'Choose state file' }).click();
    await expect(page.getByLabel('Import preview')).toContainText('7,000 archived');
    await expect(page.getByLabel('Import preview')).toContainText('0 viewed');
    await page.getByRole('button', { name: 'Import this state' }).click();
    await expect(page.locator('.colony-settings').getByRole('status')).toContainText('Imported 7,000 archived');
    expect(await sourceHashes(stores), 'import must not mutate any disposable source or harness store').toEqual(before);

    const afterImport = await importedState(await colonyScene(page), fixture.marker);
    expect(afterImport.hasMarker, 'fresh Colony worker did not read the confirmed import from its owned state store').toBe(true);
    expect(afterImport.archivedCount).toBeGreaterThanOrEqual(7_000);

    await openColonySettings(page);
    await page.getByRole('button', { name: 'Choose state file' }).click();
    await expect(page.locator('.colony-settings').getByRole('alert')).toContainText(/could not be previewed|malformed|invalid/i);
    await expect(page.getByLabel('Import preview')).toHaveCount(0);
    expect(await sourceHashes(stores), 'malformed import must not mutate source or harness stores').toEqual(before);

    const afterMalformed = await importedState(await colonyScene(page), fixture.marker);
    expect(afterMalformed).toEqual(afterImport);
  } finally {
    await rm(fixture.control, { force: true });
    await rm(fixture.root, { recursive: true, force: true });
  }
});
