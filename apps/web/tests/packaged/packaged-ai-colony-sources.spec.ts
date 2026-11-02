import { API } from './packaged-app';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, expectedRevision, test } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { profileKeyFor } from '../../../electron/src/colony-preferences.mjs';

type QualificationFixture = { root: string; home: string; userDataPath: string; ownerUserId: number };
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
  const { manifest, userDataPath } = readQualificationFixture(manifestPath, expectedRevision);
  const root = manifest.fixtureRoot;
  if (!/^\/private\/tmp\/rhythm-ai-fixture-[A-Za-z0-9]+$/.test(root)) {
    throw new Error('UNVERIFIED: Colony multi-source package fixture is not the exact disposable build fixture — requires a current private /private/tmp/rhythm-ai-fixture-* manifest.');
  }
  const home = path.join(root, 'home');
  const info = await lstat(home);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('UNVERIFIED: Colony synthetic home is not a private fixture directory — requires the qualification fixture home directory.');
  }
  return { root, home, userDataPath, ownerUserId: manifest.ownerUserId };
}

function colonyPreferencesPath(fixture: QualificationFixture) {
  const key = profileKeyFor(API, String(fixture.ownerUserId));
  if (!key) throw new Error('UNVERIFIED: Colony fixture owner cannot derive a profile key.');
  return path.join(fixture.userDataPath, 'colony', 'profiles', key, 'preferences.json');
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
  const workspace = path.join(fixture.root, `colony-sources-workspace-${nonce}`);
  await Promise.all([assertAbsent(hermesHome), assertAbsent(corruptCodexHome), assertAbsent(workspace)]);
  try {
    await Promise.all([
      mkdir(hermesHome, { recursive: true, mode: 0o700 }),
      mkdir(workspace, { recursive: true, mode: 0o700 }),
    ]);
    const database = new DatabaseSync(hermesDatabase);
    try {
      database.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT); INSERT INTO sessions VALUES ('${sessionId}', '${healthyTitle}', '${workspace}');`);
    } finally {
      database.close();
    }
    await chmod(hermesDatabase, 0o600);
    // A regular file at the Codex home path is a safely reproducible malformed source.
    await writeFile(corruptCodexHome, 'not a Codex home directory\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const stores = [hermesHome, corruptCodexHome, workspace];
    return {
      healthyTitle,
      healthyId: `hermes:main:${sessionId}`,
      stores,
      before: await hashes(stores),
      async cleanup() {
        await Promise.all([
          rm(hermesHome, { recursive: true, force: true }),
          rm(corruptCodexHome, { force: true }),
          rm(workspace, { recursive: true, force: true }),
        ]);
      },
    };
  } catch (error) {
    const cleanup = await Promise.allSettled([
      rm(hermesHome, { recursive: true, force: true }),
      rm(corruptCodexHome, { force: true }),
      rm(workspace, { recursive: true, force: true }),
    ]);
    const cleanupErrors = cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], 'Colony multi-source fixture setup failed and cleanup was incomplete');
    throw error;
  }
}

test('[AI Bot Crossing] corrupt sources stay honest while healthy fixture rows remain readable and untouched @tier:no-model', async ({ page }) => {
  // Regression caught: a malformed source hid a healthy row when its fixture cwd was silently classified as historical.
  const fixture = await requireDisposableFixture();
  const preferencesPath = colonyPreferencesPath(fixture);
  const originalPreferences = await readFile(preferencesPath);
  const sources = await createMultiSourceFixture(fixture);
  let priorEnabled = false;
  let preferencesMutated = false;
  let testError: unknown;
  try {
    await page.goto('rhythm://app/index.html#/settings');
    const configured = await page.evaluate(async () => {
      const bridge = (window as any).rhythmShell?.colonyView;
      if (!bridge) throw new Error('UNVERIFIED: Colony bridge is absent — requires a packaged Rhythm build with colonyView.');
      const [status, discovered] = await Promise.all([bridge.getStatus(), bridge.discoverSources()]);
      return { status, discovered } as { status: { enabled: boolean; sources: ColonySource[] }; discovered: ColonySource[] };
    });
    priorEnabled = configured.status.enabled;
    const discoveredIds = configured.discovered.map((source) => source.id);
    expect(configured.discovered.find((source) => source.id === 'hermes')?.state,
      'UNVERIFIED: disposable Hermes fixture was not discovered').toBe('present');
    expect(configured.discovered.find((source) => source.id === 'codex')?.state,
      'UNVERIFIED: corrupt disposable Codex fixture was not discovered').toBe('present');

    preferencesMutated = true;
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
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (preferencesMutated) {
      try {
        await page.evaluate(async () => {
          const bridge = (window as any).rhythmShell?.colonyView;
          if (!bridge) throw new Error('Colony bridge disappeared before fixture preferences could be restored.');
          await bridge.setEnabled(false);
        });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      await writeFile(preferencesPath, originalPreferences, { mode: 0o600 });
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (preferencesMutated && cleanupErrors.length === 0) {
      try {
        await page.evaluate(async (enabled) => {
          const bridge = (window as any).rhythmShell?.colonyView;
          if (!bridge) throw new Error('Colony bridge disappeared before restored preferences could be reloaded.');
          await bridge.setEnabled(enabled);
        }, priorEnabled);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      await page.evaluate(() => window.localStorage.removeItem('colony.sceneUnavailable'));
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await sources.cleanup();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length) {
      throw new AggregateError(testError === undefined ? cleanupErrors : [testError, ...cleanupErrors], 'Colony source fixture cleanup failed');
    }
  }
});
