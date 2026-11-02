import { API } from './packaged-app';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { test as unverified } from '@playwright/test';
import { test, expect, expectColonyIpcDenial, expectedRevision } from './feature-test';
import * as packagedHarness from './feature-test';
import { profileKeyFor } from '../../../electron/src/colony-preferences.mjs';

type ColonyRecord = { id?: unknown; title?: unknown; harness?: unknown };
type ColonyInventoryPage = { generation: string; collection: string; records: ColonyRecord[]; nextCursor: string | null };
type ColonyAction = { ok: boolean; kind?: string; reason?: string };
type QualificationManifest = { fixtureRoot: string; dbPath: string; ownerUserId: number };

const fixtureManifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI Bot Crossing] a selected current Rhythm record opens its exact owned session and leaves the source store unchanged @tier:no-model';

async function sourceStoreHashes(database: string) {
  // A read must not create a previously absent SQLite sidecar in the selected fixture store.
  const files = [database, `${database}-wal`, `${database}-shm`];
  const hashes = await Promise.all(files.map(async (file) => {
    try { return [path.basename(file), createHash('sha256').update(await readFile(file)).digest('hex')] as const; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }));
  return Object.fromEntries(hashes.filter((entry): entry is readonly [string, string] => entry !== null));
}

async function readFixture(pathname: string): Promise<{ manifest: QualificationManifest }> {
  // The packaged harness imports this ESM helper without a declaration file; preserve its exact runtime validator here.
  const moduleUrl = new URL('../../../../tools/testing/qualification_fixture.mjs', import.meta.url).href;
  const fixture = await import(moduleUrl) as { readQualificationFixture(path: string, revision: string): { manifest: QualificationManifest } };
  return fixture.readQualificationFixture(pathname, expectedRevision);
}

async function currentThreadPage(page: Page): Promise<ColonyInventoryPage> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await page.evaluate(async () => {
        const colony = (window as any).rhythmShell?.colonyView;
        if (!colony) throw new Error('Bot Crossing preload bridge is unavailable');
        return colony.inventoryPage({ collection: 'threads', limit: 250 });
      }) as ColonyInventoryPage;
    } catch (error) {
      if (!/\[colony:(?:busy|oversize)\]/.test(error instanceof Error ? error.message : '') || Date.now() >= deadline) throw error;
      await page.waitForTimeout(250);
    }
  }
}

async function runCurrentAction(page: Page, kind: 'open', id: string): Promise<ColonyAction> {
  return page.evaluate(async ({ kind, id }) => {
    const colony = (window as any).rhythmShell?.colonyView;
    if (!colony) throw new Error('Bot Crossing preload bridge is unavailable');
    return colony.runAction(kind, id);
  }, { kind, id }) as Promise<ColonyAction>;
}

if (!fixtureManifestPath) {
  // Catches a packaged Colony check silently falling back to a real operator profile or harness store.
  unverified(title, () => {
    throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required — requires RHYTHM_QUALIFICATION_FIXTURE_MANIFEST for this packaged run');
  });
} else {
  test(title, async ({ page, sessions }) => {
    const { manifest } = await readFixture(fixtureManifestPath);
    // The session cwd is per-test and lives inside the already isolated qualification root; OwnedRecords removes it after exact session cleanup.
    sessions.directory = await mkdtemp(path.join(manifest.fixtureRoot, 'colony-open-'));
    await chmod(sessions.directory, 0o700);
    await sessions.open();
    const decoy = await sessions.create(' colony decoy');
    const target = await sessions.create(' colony exact target');
    const targetId = String(target.id);
    const targetName = String(target.name);
    expect(targetId).not.toBe(String(decoy.id));

    const sceneUnavailable = await page.evaluate(() => window.localStorage.getItem('colony.sceneUnavailable'));
    try {
      // Force the real native service into its list-only UI without replacing its IPC or scanner.
      await page.evaluate(() => window.localStorage.setItem('colony.sceneUnavailable', '1'));
      await page.goto('rhythm://app/index.html#/colony');
      const targetRow = page.locator('[role="option"]').filter({ hasText: targetName });
      await expect(targetRow, 'the disposable Rhythm session must appear in the actual Colony rail').toHaveCount(1, { timeout: 60_000 });
      const recordId = await targetRow.getAttribute('data-item-id');
      if (!recordId) throw new Error('UNVERIFIED: Colony rendered the target row without an opaque inventory identity — requires a current renderer inventory contract');
      expect(recordId).toMatch(/^rhythm:/);

      const inventory = await currentThreadPage(page);
      expect(inventory.records).toEqual(expect.arrayContaining([expect.objectContaining({ id: recordId, title: targetName })]));
      await page.evaluate(async generation => {
        const colony = (window as any).rhythmShell?.colonyView;
        if (!colony) throw new Error('Bot Crossing preload bridge is unavailable');
        await colony.inventoryCancel(generation);
      }, inventory.generation);
      const before = await sourceStoreHashes(manifest.dbPath);
      expect(Object.keys(before), 'the disposable Rhythm source store must be hashable').not.toEqual([]);

      // Catches a missing/stale row being treated as a request to open the first visible session.
      const missing = await runCurrentAction(page, 'open', `rhythm:missing-${randomUUID()}`);
      expect(missing).toMatchObject({ ok: false });
      expect(missing.reason).toMatch(/stale|current|inventory/i);
      expect(await sourceStoreHashes(manifest.dbPath), 'a refused missing open must not rewrite the source store').toEqual(before);

      await targetRow.click();
      await expect(page.getByRole('button', { name: 'Open in Rhythm', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Open in Rhythm', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`#/agents\\?sessionId=${encodeURIComponent(targetId)}$`));
      await expect(page.getByTestId(`session-${targetId}`), 'the real owning Rhythm session must be selected, not the decoy').toHaveAttribute('aria-current', 'true');
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      expect(await sessions.read(targetId)).toMatchObject({ id: targetId, name: targetName, cwd: sessions.directory });

      // Catches a revoked Colony document retaining authority after its route has changed.
      // Electron logs the handler's deliberate throw; permit exactly that line for this probe.
      expectColonyIpcDenial('colony:action:run');
      const stale = await page.evaluate(async id => {
        try {
          const colony = (window as any).rhythmShell?.colonyView;
          await colony.runAction('open', id);
          return '';
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }, recordId);
      expect(stale).toMatch(/denied|unavailable|stale/i);
      expect(await sourceStoreHashes(manifest.dbPath), 'opening and then rejecting a stale document must leave the source bytes unchanged').toEqual(before);
    } finally {
      await page.evaluate((value) => {
        if (value === null) window.localStorage.removeItem('colony.sceneUnavailable');
        else window.localStorage.setItem('colony.sceneUnavailable', value);
      }, sceneUnavailable).catch(() => undefined);
    }
  });
}


const deniedTitle = '[AI Bot Crossing] stale or ref-mismatched current Rhythm records are denied before route selection @tier:no-model';
const hermesTitle = '[AI Bot Crossing] Hermes records open only through their real owning harness @tier:no-model';
const openCodeTitle = '[AI Bot Crossing] OpenCode records open only through their real owning harness @tier:no-model';

async function withListOnly<T>(page: Page, run: () => Promise<T>): Promise<T> {
  const prior = await page.evaluate(() => window.localStorage.getItem('colony.sceneUnavailable'));
  try {
    // Force the real native service into its list-only UI without replacing its IPC or scanner.
    await page.evaluate(() => window.localStorage.setItem('colony.sceneUnavailable', '1'));
    await page.goto('rhythm://app/index.html#/colony');
    return await run();
  } finally {
    await page.evaluate((value) => {
      if (value === null) window.localStorage.removeItem('colony.sceneUnavailable');
      else window.localStorage.setItem('colony.sceneUnavailable', value);
    }, prior).catch(() => undefined);
  }
}

async function railRecord(page: Page, name: string) {
  const row = page.locator('[role="option"]').filter({ hasText: name });
  await expect(row, `the disposable record "${name}" must appear in the actual Colony rail`).toHaveCount(1, { timeout: 60_000 });
  const id = await row.getAttribute('data-item-id');
  if (!id) throw new Error('UNVERIFIED: Colony rendered a fixture row without an opaque inventory identity — requires a current renderer inventory contract');
  return { row, id };
}

/** A real local row owned by a disposable second user: the Colony scanner lists it, so only main's owner readback can refuse it. */
function seedForeignRhythmSession(manifest: QualificationManifest, cwd: string) {
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const name = `[smoke] colony foreign ${nonce}`;
  const email = `colony-foreign-${nonce}@qualification.invalid`;
  const sessionId = `colony-foreign-${nonce}`;
  const db = new DatabaseSync(manifest.dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const user = db.prepare('INSERT INTO users (name, email, google_sub) VALUES (?, ?, ?) RETURNING id').get(name, email, `qualification-foreign:${nonce}`) as { id: number };
    expect(user.id, 'the foreign owner must differ from the synthetic actor').not.toBe(manifest.ownerUserId);
    db.prepare("INSERT INTO agent_sessions (id, agent_kind, status, cwd, name, owner_user_id) VALUES (?, 'build', 'closed', ?, ?, ?)").run(sessionId, cwd, name, user.id);
    return {
      sessionId, name, ownerUserId: user.id,
      row: () => {
        const reader = new DatabaseSync(manifest.dbPath, { readOnly: true });
        try { return reader.prepare('SELECT id, name, owner_user_id FROM agent_sessions WHERE id = ?').get(sessionId); } finally { reader.close(); }
      },
      cleanup: () => {
        const writer = new DatabaseSync(manifest.dbPath);
        try {
          writer.exec('PRAGMA busy_timeout = 10000');
          // Child before parent; each delete is bound to this nonce's exact owner and name.
          writer.prepare('DELETE FROM agent_sessions WHERE id = ? AND owner_user_id = ? AND name = ?').run(sessionId, user.id, name);
          writer.prepare('DELETE FROM users WHERE id = ? AND email = ?').run(user.id, email);
        } finally { writer.close(); }
      },
    };
  } finally { db.close(); }
}

async function assertAbsent(target: string) {
  try { await lstat(target); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`UNVERIFIED: Colony fixture path is already occupied — requires an unused disposable path at ${target}.`);
}

async function treeHash(target: string): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (entry: string, relative: string): Promise<void> => {
    const info = await lstat(entry);
    if (info.isDirectory()) {
      hash.update(`d:${relative}\n`);
      for (const child of (await readdir(entry)).sort()) await visit(path.join(entry, child), path.join(relative, child));
    } else {
      hash.update(`f:${relative}\n`);
      hash.update(await readFile(entry));
    }
  };
  await visit(target, '.');
  return hash.digest('hex');
}

/** Disposable Hermes and OpenCode harness stores in the fixture HOME, enabled through the real Colony settings IPC. */
async function withHarnessStores(page: Page, manifest: QualificationManifest, run: (stores: {
  hermes: { id: string; title: string }; parent: { id: string; title: string }; child: { id: string; title: string }; hashes: () => Promise<string[]>;
}) => Promise<void>) {
  const nonce = randomUUID().slice(0, 8);
  const home = path.join(manifest.fixtureRoot, 'home');
  const hermesHome = path.join(home, '.hermes');
  const openCodeRoot = path.join(home, '.local', 'share', 'opencode');
  const workspace = path.join(manifest.fixtureRoot, `colony-harness-workspace-${nonce}`);
  const key = profileKeyFor(API, String(manifest.ownerUserId));
  if (!key) throw new Error('UNVERIFIED: Colony fixture owner cannot derive a profile key.');
  const preferencesPath = path.join(manifest.fixtureRoot, 'electron-user-data', 'colony', 'profiles', key, 'preferences.json');
  const originalPreferences = await readFile(preferencesPath);
  await Promise.all([assertAbsent(hermesHome), assertAbsent(openCodeRoot), assertAbsent(workspace)]);
  const created: string[] = [];
  let prior: boolean | undefined;
  let failure: unknown;
  try {
    created.push(workspace, hermesHome);
    await mkdir(workspace, { mode: 0o700 });
    await mkdir(hermesHome, { mode: 0o700 });
    const firstOpenCodeDirectory = await mkdir(openCodeRoot, { recursive: true, mode: 0o700 });
    created.push(firstOpenCodeDirectory ?? openCodeRoot);
    const hermes = { sessionId: `hermes-${nonce}`, title: `[smoke] Colony Hermes record ${nonce}` };
    const hermesDb = new DatabaseSync(path.join(hermesHome, 'state.db'));
    try {
      hermesDb.prepare('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT)').run();
      hermesDb.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hermes.sessionId, hermes.title, workspace);
    } finally { hermesDb.close(); }
    const parent = { sessionId: `ses_parent${nonce}`, title: `[smoke] Colony OpenCode parent ${nonce}` };
    const child = { sessionId: `ses_child${nonce}`, title: `[smoke] Colony OpenCode SDK-only child ${nonce}` };
    const openCodeDb = new DatabaseSync(path.join(openCodeRoot, 'opencode.db'));
    try {
      openCodeDb.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, parent_id TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);`);
      const now = Date.now();
      const insert = openCodeDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?)');
      insert.run(parent.sessionId, workspace, parent.title, 'build', now - 2_000, now - 2_000, null);
      insert.run(child.sessionId, workspace, child.title, 'build', now - 1_000, now - 1_000, parent.sessionId);
    } finally { openCodeDb.close(); }
    const stores = [hermesHome, openCodeRoot, workspace];
    const hashes = () => Promise.all(stores.map(treeHash));

    await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    const status = await page.evaluate(async () => {
      const bridge = (window as any).rhythmShell?.colonyView;
      if (!bridge) throw new Error('UNVERIFIED: Colony bridge is absent — requires a packaged Rhythm build with colonyView.');
      const before = await bridge.getStatus();
      for (const id of ['hermes', 'opencode']) await bridge.setSource(id, true);
      return { prior: before.enabled as boolean, after: await bridge.setEnabled(true) };
    });
    prior = status.prior;
    expect(status.after).toMatchObject({ enabled: true, sources: expect.arrayContaining([{ id: 'hermes', enabled: true }, { id: 'opencode', enabled: true }]) });
    await run({
      hermes: { id: `hermes:main:${hermes.sessionId}`, title: hermes.title },
      parent: { id: `opencode:${parent.sessionId}`, title: parent.title },
      child: { id: `opencode:${child.sessionId}`, title: child.title },
      hashes,
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    if (prior !== undefined) await attempt(() => page.evaluate(() => (window as any).rhythmShell.colonyView.setEnabled(false)));
    await attempt(() => writeFile(preferencesPath, originalPreferences, { mode: 0o600 }));
    if (prior !== undefined && errors.length === 0) await attempt(() => page.evaluate(enabled => (window as any).rhythmShell.colonyView.setEnabled(enabled), prior));
    for (const target of created.reverse()) await attempt(() => rm(target, { recursive: true, force: true }));
    if (errors.length) throw new AggregateError(failure === undefined ? errors : [failure, ...errors], 'Colony harness fixture cleanup failed');
  }
}

if (!fixtureManifestPath) {
  for (const name of [deniedTitle, hermesTitle, openCodeTitle]) unverified(name, () => {
    throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required — requires RHYTHM_QUALIFICATION_FIXTURE_MANIFEST for this packaged run');
  });
} else {
  test(deniedTitle, async ({ page, sessions }) => {
    // Bug: a format-valid ref in the current inventory opens a session that is foreign-owned or already deleted.
    // The audit must allow exactly the NOT_FOUND line main's ownership readback produces for these two ids.
    const allowOwnershipDenial = (packagedHarness as unknown as Record<string, unknown>).expectColonyOwnershipDenial;
    if (typeof allowOwnershipDenial !== 'function') {
      throw new Error('UNVERIFIED: the packaged audit cannot distinguish the deliberate /agent-sessions/:id/ownership NOT_FOUND line of a refused open — requires feature-test.ts expectColonyOwnershipDenial(sessionId)');
    }
    const { manifest } = await readFixture(fixtureManifestPath);
    sessions.directory = await mkdtemp(path.join(manifest.fixtureRoot, 'colony-deny-'));
    await chmod(sessions.directory, 0o700);
    await sessions.open();
    const stale = await sessions.create(' colony stale target');
    const staleId = String(stale.id);
    const foreign = seedForeignRhythmSession(manifest, sessions.directory);
    try {
      await withListOnly(page, async () => {
        const foreignRecord = await railRecord(page, foreign.name);
        const staleRecord = await railRecord(page, String(stale.name));
        expect(foreignRecord.id).toMatch(/^rhythm:/);
        expect(staleRecord.id).toMatch(/^rhythm:/);
        // The stale row is captured in the current inventory, then removed from the local store before Open.
        const removed = await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(staleId)}/hard`, { method: 'DELETE' });
        expect(removed.status, 'owned stale session must be removable before the open attempt').toBe(204);
        (allowOwnershipDenial as (id: string) => void)(foreign.sessionId);
        (allowOwnershipDenial as (id: string) => void)(staleId);
        const before = await sourceStoreHashes(manifest.dbPath);

        // From the actual Colony control: the foreign row is in the rail but must never select a route.
        await foreignRecord.row.click();
        await page.getByRole('button', { name: 'Open in Rhythm', exact: true }).click();
        await expect(page.getByRole('alert').filter({ hasText: /not owned by the active local user/ })).toBeVisible();
        await expect(page).toHaveURL(/#\/colony$/);
        expect(await runCurrentAction(page, 'open', foreignRecord.id)).toEqual({ ok: false, reason: 'This Rhythm task is missing or is not owned by the active local user.' });

        const staleResult = await runCurrentAction(page, 'open', staleRecord.id);
        expect(staleResult.ok).toBe(false);
        expect(staleResult.reason).toMatch(/stale|missing|not owned/i);
        await expect(page).toHaveURL(/#\/colony$/);

        expect(await sourceStoreHashes(manifest.dbPath), 'refused opens must not rewrite the source store').toEqual(before);
        expect(foreign.row(), 'the foreign row must be left exactly as seeded').toEqual({ id: foreign.sessionId, name: foreign.name, owner_user_id: foreign.ownerUserId });
      });
    } finally {
      foreign.cleanup();
    }
    expect(foreign.row(), 'foreign fixture row leaked').toBeUndefined();
  });

  test(hermesTitle, async ({ page }) => {
    // Bug: Colony pretends an unqualified Hermes record opened, or routes it into a Rhythm session; policy is an explicit refusal.
    const { manifest } = await readFixture(fixtureManifestPath);
    await withHarnessStores(page, manifest, async ({ hermes, hashes }) => {
      const before = await hashes();
      await withListOnly(page, async () => {
        const record = await railRecord(page, hermes.title);
        expect(record.id).toBe(hermes.id);
        await record.row.click();
        await expect(page.getByRole('button', { name: 'Open unavailable', exact: true })).toBeDisabled();
        expect(await runCurrentAction(page, 'open', record.id)).toEqual({ ok: false, reason: 'This harness does not support exact native opening.' });
        await expect(page).toHaveURL(/#\/colony$/);
      });
      expect(await hashes(), 'a refused Hermes open must not touch the Hermes store').toEqual(before);
    });
  });

  test(openCodeTitle, async ({ page }) => {
    // Bug: an SDK-only OpenCode child substitutes its SDK id, its parent, or the first task for an exact open.
    const { manifest } = await readFixture(fixtureManifestPath);
    await withHarnessStores(page, manifest, async ({ parent, child, hashes }) => {
      const before = await hashes();
      await withListOnly(page, async () => {
        await railRecord(page, parent.title);
        const record = await railRecord(page, child.title);
        expect(record.id).toBe(child.id);
        await record.row.click();
        await expect(page.getByRole('button', { name: 'Open unavailable', exact: true })).toBeDisabled();
        expect(await runCurrentAction(page, 'open', record.id)).toEqual({ ok: false, reason: 'This SDK-only task is unavailable in Rhythm. Show its parent task instead.' });
        await expect(page).toHaveURL(/#\/colony$/);
        // The offered alternative resolves the exact recorded parent, not the first visible task.
        await page.getByRole('button', { name: 'Show parent task', exact: true }).click();
        await expect(page.getByRole('complementary', { name: `Inspect ${parent.title}` })).toBeVisible();
        await expect(page).toHaveURL(/#\/colony$/);
      });
      expect(await hashes(), 'refused and parent actions must not touch the OpenCode or Hermes stores').toEqual(before);
    });
  });
}
