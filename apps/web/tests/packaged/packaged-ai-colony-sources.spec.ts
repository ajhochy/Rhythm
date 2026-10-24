import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, expectedRevision, test } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type QualificationFixture = { root: string; home: string };
type ColonySource = { id: string; enabled: boolean; state?: 'present' | 'missing' };

async function sourceHash(source: string) {
  const hash = createHash('sha256');
  const visit = async (target: string, relative: string): Promise<void> => {
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new Error(`UNVERIFIED: fixture source became a symlink — requires a regular private source at ${target}.`);
    if (info.isDirectory()) {
      hash.update(`directory:${relative}\n`);
      for (const child of (await readdir(target)).sort()) await visit(path.join(target, child), path.join(relative, child));
      return;
    }
    if (info.isFile()) {
      hash.update(`file:${relative}\n`);
      hash.update(await readFile(target));
      return;
    }
    throw new Error(`UNVERIFIED: fixture source has an unsupported entry — requires a regular file tree at ${target}.`);
  };
  await visit(source, '.');
  return hash.digest('hex');
}

async function hashes(paths: string[]) {
  return Object.fromEntries(await Promise.all(paths.map(async (source) => [source, await sourceHash(source)])));
}

async function requireDisposableFixture(): Promise<QualificationFixture> {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (!manifestPath) {
    throw new Error('UNVERIFIED: Colony multi-source package fixture is unavailable — requires RHYTHM_QUALIFICATION_FIXTURE_MANIFEST for a disposable synthetic actor.');
  }
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const root = manifest.fixtureRoot;
  if (!/^\/private\/tmp\/rhythm-ai-fixture-[A-Za-z0-9]+$/.test(root)) {
    throw new Error('UNVERIFIED: Colony multi-source package fixture is not the exact disposable build fixture — requires a current private /private/tmp/rhythm-ai-fixture-* manifest.');
  }
  const home = path.join(root, 'home');
  const info = await lstat(home);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('UNVERIFIED: Colony synthetic home is not a private fixture directory — requires the qualification fixture home directory.');
  }
  return { root, home };
}

async function assertAbsent(target: string) {
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`UNVERIFIED: Colony fixture path is already occupied — requires an unused disposable path at ${target}.`);
}

async function createMultiSourceFixture(fixture: QualificationFixture) {
  const nonce = randomUUID().slice(0, 8);
  const healthyTitle = `[smoke] Colony healthy source ${nonce}`;
  const sessionId = `healthy-${nonce}`;
  const hermesHome = path.join(fixture.home, '.hermes');
  const hermesDatabase = path.join(hermesHome, 'state.db');
  const corruptCodexHome = path.join(fixture.home, '.codex');
  await Promise.all([assertAbsent(hermesHome), assertAbsent(corruptCodexHome)]);
  await mkdir(hermesHome, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(hermesDatabase);
  try {
    database.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT); INSERT INTO sessions VALUES ('${sessionId}', '${healthyTitle}', '${path.join(fixture.root, 'workspace')}');`);
  } finally {
    database.close();
  }
  await chmod(hermesDatabase, 0o600);
  // A regular file at the Codex home path is a safely reproducible malformed source.
  await writeFile(corruptCodexHome, 'not a Codex home directory\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  const stores = [hermesHome, corruptCodexHome];
  return {
    healthyTitle,
    healthyId: `hermes:main:${sessionId}`,
    stores,
    before: await hashes(stores),
    async cleanup() {
      await Promise.all([
        rm(hermesHome, { recursive: true, force: true }),
        rm(corruptCodexHome, { force: true }),
      ]);
    },
  };
}

test('[AI Bot Crossing] corrupt sources stay honest while healthy fixture rows remain readable and untouched @tier:no-model', async ({ page }) => {
  // Regression caught: one malformed local harness hid healthy rows or rewrote a selected harness store.
  const fixture = await requireDisposableFixture();
  const sources = await createMultiSourceFixture(fixture);
  let priorEnabled = false;
  let priorSources: Record<string, boolean> = {};
  let discoveredIds: string[] = [];
  try {
    await page.goto('rhythm://app/index.html#/settings');
    const configured = await page.evaluate(async () => {
      const bridge = (window as any).rhythmShell?.colonyView;
      if (!bridge) throw new Error('UNVERIFIED: Colony bridge is absent — requires a packaged Rhythm build with colonyView.');
      const [status, discovered] = await Promise.all([bridge.getStatus(), bridge.discoverSources()]);
      return { status, discovered } as { status: { enabled: boolean; sources: ColonySource[] }; discovered: ColonySource[] };
    });
    priorEnabled = configured.status.enabled;
    priorSources = Object.fromEntries(configured.status.sources.map((source) => [source.id, source.enabled]));
    discoveredIds = configured.discovered.map((source) => source.id);
    expect(configured.discovered.find((source) => source.id === 'hermes')?.state,
      'UNVERIFIED: disposable Hermes fixture was not discovered').toBe('present');
    expect(configured.discovered.find((source) => source.id === 'codex')?.state,
      'UNVERIFIED: corrupt disposable Codex fixture was not discovered').toBe('present');

    const status = await page.evaluate(async (sourceIds) => {
      const bridge = (window as any).rhythmShell.colonyView;
      for (const id of sourceIds) await bridge.setSource(id, id === 'hermes' || id === 'codex');
      return bridge.setEnabled(true);
    }, discoveredIds);
    expect(status).toMatchObject({ enabled: true, sources: expect.arrayContaining([
      { id: 'hermes', enabled: true },
      { id: 'codex', enabled: true },
    ]) });

    // List-only uses the real worker and host IPC without needing a rendered WebGL scene.
    await page.evaluate(() => window.localStorage.setItem('colony.sceneUnavailable', '1'));
    await page.goto('rhythm://app/index.html#/colony');
    await expect(page.getByRole('alert')).toContainText('Some sources could not be read: Codex. Showing their last known results.', { timeout: 60_000 });
    await expect(page.getByText(sources.healthyTitle, { exact: true })).toBeVisible({ timeout: 60_000 });

    const readback = await page.evaluate(async () => {
      const bridge = (window as any).rhythmShell.colonyView;
      const threads = await bridge.inventoryPage({ collection: 'threads', limit: 250 });
      try {
        const warnings = await bridge.inventoryPage({ collection: 'warnings', generation: threads.generation, limit: 250 });
        return {
          threadIds: threads.records.map((row: { id?: unknown }) => row.id),
          warnings: warnings.records,
        };
      } finally {
        await bridge.inventoryCancel(threads.generation).catch(() => undefined);
      }
    }) as { threadIds: unknown[]; warnings: unknown[] };
    expect(readback.threadIds).toContain(sources.healthyId);
    expect(readback.warnings.some((warning) => typeof warning === 'string' && /^codex:/i.test(warning))).toBe(true);
    expect(await hashes(sources.stores)).toEqual(sources.before);
  } finally {
    await page.evaluate(async ({ enabled, sourceStates, sourceIds }) => {
      const bridge = (window as any).rhythmShell?.colonyView;
      try {
        if (!bridge) return;
        for (const id of sourceIds) await bridge.setSource(id, sourceStates[id] === true);
        await bridge.setEnabled(enabled);
      } finally {
        window.localStorage.removeItem('colony.sceneUnavailable');
      }
    }, { enabled: priorEnabled, sourceStates: priorSources, sourceIds: discoveredIds }).catch(() => undefined);
    await sources.cleanup();
  }
});
