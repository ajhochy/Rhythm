import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { expect, localRows, test } from './feature-test';
import {
  assertAbsent, colonyProfileDir, colonyScene, companionFixture, hostInventory, inspectorValue, observeGuestErrors,
  railRecord, storeHashes, withColonyMode, withColonySources, type CompanionManifest,
} from './helpers/w2-companions-fixture';

type HermesRow = {
  id: string; title: string; cwd: string; startedAt: number; endedAt: number | null;
  lastActivityAt: number | null; lastReadAt: number | null; leaseUntil?: number;
};

/** A disposable Hermes store in the fixture HOME, using the columns the pinned scanner reads. */
async function createHermesStore(fixture: CompanionManifest, rows: HermesRow[]) {
  const hermesHome = path.join(fixture.fixtureRoot, 'home', '.hermes');
  await assertAbsent(hermesHome);
  await mkdir(hermesHome, { mode: 0o700 });
  const database = path.join(hermesHome, 'state.db');
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, started_at REAL, ended_at REAL,
      last_activity_at REAL, last_read_at REAL, archived INTEGER DEFAULT 0);
      CREATE TABLE session_turn_leases (conversation_id TEXT, expires_at INTEGER);`);
    const insert = db.prepare('INSERT INTO sessions (id, title, cwd, started_at, ended_at, last_activity_at, last_read_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const lease = db.prepare('INSERT INTO session_turn_leases VALUES (?, ?)');
    for (const row of rows) {
      insert.run(row.id, row.title, row.cwd, row.startedAt, row.endedAt, row.lastActivityAt, row.lastReadAt);
      if (row.leaseUntil) lease.run(row.id, row.leaseUntil);
    }
  } finally { db.close(); }
  await chmod(database, 0o600);
  return { hermesHome, cleanup: () => rm(hermesHome, { recursive: true, force: true }) };
}

function colonyStatePath(fixture: CompanionManifest) {
  return path.join(colonyProfileDir(fixture), 'state', 'colony.json');
}

async function readColonyState(fixture: CompanionManifest): Promise<{ archived: string[]; archivedAt: Record<string, number>; viewedAt: Record<string, number> } | null> {
  const file = colonyStatePath(fixture);
  if (!existsSync(file)) return null;
  return JSON.parse(await readFile(file, 'utf8'));
}

function rhythmRow(id: string) {
  return localRows('SELECT id, name, cwd, owner_user_id, archived_at FROM agent_sessions WHERE id = ?', id);
}

test('[AI GAP:COLONY-04] inspector Archive, Mark viewed and Restore persist to the owned Colony state, survive a fresh worker and a list-only reload, and never touch the Rhythm source row @tier:no-model', async ({ page, sessions }) => {
  // Bug: a displayed "Archived from Colony." with no durable owned write, a write that lands in the harness
  // store (archiving the Rhythm session itself), or state that a fresh worker cannot read back.
  const fixture = companionFixture('Bot Crossing inspector actions');
  sessions.directory = await mkdtemp(path.join(fixture.fixtureRoot, 'colony-actions-'));
  await chmod(sessions.directory, 0o700);
  await sessions.open();
  const target = await sessions.create(' colony actions');
  const targetName = String(target.name);
  const recordId = `rhythm:${target.id}`;
  const sourceBefore = rhythmRow(String(target.id));
  expect(sourceBefore, 'the owned Rhythm source row must exist').toHaveLength(1);
  const startedAt = Date.now();
  let archivedLeft = false;
  try {
    await withColonyMode(page, 'list', async () => {
      const { row, id } = await railRecord(page, targetName);
      expect(id).toBe(recordId);
      await row.click();
      const inspector = page.getByRole('complementary', { name: `Inspect ${targetName}`, exact: true });
      const notice = page.locator('.colony-action-status');

      await inspector.getByRole('button', { name: 'Archive from Colony', exact: true }).click();
      archivedLeft = true;
      await expect(notice).toHaveText('Archived from Colony.');
      await expect(inspector.getByRole('button', { name: 'Restore to Colony', exact: true })).toBeEnabled();
      const archived = await readColonyState(fixture);
      expect(archived?.archived, 'the displayed archive must be a durable owned Colony write').toContain(recordId);
      expect(archived!.archivedAt[recordId]).toBeGreaterThanOrEqual(startedAt);

      await inspector.getByRole('button', { name: 'Task actions', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Mark viewed', exact: true }).click();
      await expect(notice).toHaveText('Marked viewed.');
      const viewed = await readColonyState(fixture);
      expect(viewed!.viewedAt[recordId], 'Mark viewed must persist its timestamp').toBeGreaterThanOrEqual(startedAt);
      expect(viewed!.archived).toContain(recordId);

      await inspector.getByRole('button', { name: 'Restore to Colony', exact: true }).click();
      await expect(notice).toHaveText('Restored to Colony.');
      archivedLeft = false;
      const restored = await readColonyState(fixture);
      expect(restored!.archived, 'Restore must remove the durable archive mark').not.toContain(recordId);
      expect(restored!.archivedAt[recordId]).toBeUndefined();
      expect(restored!.viewedAt[recordId], 'Restore must keep the viewed mark').toBe(viewed!.viewedAt[recordId]);

      await inspector.getByRole('button', { name: 'Archive from Colony', exact: true }).click();
      archivedLeft = true;
      await expect(notice).toHaveText('Archived from Colony.');
      expect((await readColonyState(fixture))!.archived).toContain(recordId);
    });

    // A fresh scene worker must read the same owned state the list-only host wrote.
    await withColonyMode(page, 'scene', async () => {
      const scene = await colonyScene(page);
      const state = await scene.evaluate(async id => {
        const value = await (window as any).colonyEmbedded.request('state.read', {});
        return { archived: value.archived.includes(id), viewedAt: value.viewedAt[id] ?? null };
      }, recordId);
      const disk = await readColonyState(fixture);
      expect(state, 'a fresh Colony worker must read the durable owned state').toEqual({ archived: true, viewedAt: disk!.viewedAt[recordId] });
    });
    // After a reload the list-only inspector must still show the durable archive, and Restore from it must work.
    // Regression caught: list rows took `archived` only from the harness row, so Restore was disabled after reload.
    await withColonyMode(page, 'list', async () => {
      const { row } = await railRecord(page, targetName);
      await row.click();
      const inspector = page.getByRole('complementary', { name: `Inspect ${targetName}`, exact: true });
      await expect(inspector.getByRole('button', { name: 'Archive from Colony', exact: true }), 'a durably archived row must not offer Archive again').toBeDisabled();
      await inspector.getByRole('button', { name: 'Restore to Colony', exact: true }).click();
      await expect(page.locator('.colony-action-status')).toHaveText('Restored to Colony.');
      archivedLeft = false;
    });
    expect((await readColonyState(fixture))!.archived).not.toContain(recordId);
    expect(rhythmRow(String(target.id)), 'Colony actions must not mutate the Rhythm harness row').toEqual(sourceBefore);
  } finally {
    if (archivedLeft) await restoreThroughHost(page, targetName, recordId).catch(() => undefined);
  }
});

async function restoreThroughHost(page: Page, title: string, recordId: string) {
  return withColonyMode(page, 'list', async () => {
    await railRecord(page, title);
    return page.evaluate(id => (window as any).rhythmShell.colonyView.runAction('restore', id), recordId);
  });
}

test('[AI GAP:COLONY-02][COLONY-05] working, waiting, quiet, dormant, unknown and historical Hermes activity map honestly in the rail, filter and inspector, with the store unchanged @tier:no-model', async ({ page }) => {
  // Bug: a session with no turn evidence shown as Quiet/Working, a missing folder shown as a live location,
  // the Unknown filter matching known rows, or the scan writing to the harness store.
  const fixture = companionFixture('Bot Crossing status mapping');
  const nonce = randomUUID().slice(0, 8);
  const now = Math.floor(Date.now() / 1000);
  const workspace = path.join(fixture.fixtureRoot, `colony-status-workspace-${nonce}`);
  const missing = path.join(fixture.fixtureRoot, `colony-status-gone-${nonce}`);
  await assertAbsent(workspace);
  await assertAbsent(missing);
  await mkdir(workspace, { mode: 0o700 });
  const title = (kind: string) => `[smoke] Colony status ${kind} ${nonce}`;
  const cases = [
    { kind: 'working', rail: 'Working', inspector: 'Working', row: { endedAt: null, lastActivityAt: now - 30, lastReadAt: null, leaseUntil: now + 86_400 } },
    { kind: 'waiting', rail: 'Waiting on you', inspector: 'Waiting on you', row: { endedAt: now - 60, lastActivityAt: now - 60, lastReadAt: now - 120 } },
    { kind: 'quiet', rail: 'Quiet', inspector: 'Quiet', row: { endedAt: now - 60, lastActivityAt: now - 60, lastReadAt: now - 30 } },
    { kind: 'dormant', rail: 'Dormant', inspector: 'Quiet', row: { endedAt: now - 5 * 86_400, lastActivityAt: now - 5 * 86_400, lastReadAt: now - 5 * 86_400 } },
    { kind: 'unknown', rail: 'Activity unknown', inspector: 'Activity unknown', row: { endedAt: null, lastActivityAt: now - 90, lastReadAt: null } },
  ] as const;
  const store = await createHermesStore(fixture, [
    ...cases.map(({ kind, row }) => ({ id: `status-${kind}-${nonce}`, title: title(kind), cwd: workspace, startedAt: now - 6 * 86_400, ...row })),
    { id: `status-historical-${nonce}`, title: title('historical'), cwd: missing, startedAt: now - 600, endedAt: now - 300, lastActivityAt: now - 300, lastReadAt: now - 200 },
  ]);
  try {
    const stores = [store.hermesHome, workspace];
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, ['hermes'], () => withColonyMode(page, 'list', async () => {
      for (const { kind, rail, inspector } of cases) {
        const { row, id } = await railRecord(page, title(kind));
        expect(id).toBe(`hermes:main:status-${kind}-${nonce}`);
        await expect(row, `${kind} rail status`).toContainText(rail);
        await row.click();
        await expect(inspectorValue(page, title(kind), 'Activity'), `${kind} inspector activity`).toHaveText(inspector);
        await expect(inspectorValue(page, title(kind), 'Folder')).toHaveText(workspace);
      }
      // A missing folder is historical: hidden by default, then labelled as missing, never as a live status.
      await expect(page.locator('[role="option"]').filter({ hasText: title('historical') })).toHaveCount(0);
      await page.getByRole('checkbox', { name: 'Include historical locations' }).check();
      const historical = await railRecord(page, title('historical'));
      await expect(historical.row).toContainText('Folder missing');
      await historical.row.click();
      await expect(inspectorValue(page, title('historical'), 'Folder')).toHaveText('Folder missing');

      await page.getByRole('combobox', { name: 'Status' }).selectOption('unknown');
      await expect(page.locator('[role="option"]').filter({ hasText: title('unknown') })).toHaveCount(1);
      for (const kind of ['working', 'waiting', 'quiet', 'dormant'] as const) {
        await expect(page.locator('[role="option"]').filter({ hasText: title(kind) }), `the Unknown filter must exclude ${kind}`).toHaveCount(0);
      }
      await page.getByRole('combobox', { name: 'Status' }).selectOption('');

      const inventory = await hostInventory(page);
      const record = (kind: string) => inventory.threads.find(thread => thread.id === `hermes:main:status-${kind}-${nonce}`);
      expect(record('working')).toMatchObject({ running: true, activity: 'active' });
      expect(record('unknown')).toMatchObject({ running: null, activity: 'unknown' });
      expect(record('quiet')).toMatchObject({ running: false, activity: 'quiet', unread: false });
      expect(record('historical')).toMatchObject({ checkout: expect.objectContaining({ missing: true }) });
      expect(inventory.warnings.filter(warning => /^hermes:/.test(warning)), 'a healthy Hermes store must not warn').toEqual([]);
    }));
    expect(await storeHashes(stores), 'the status scan must not write the Hermes store or its workspace').toEqual(before);
  } finally {
    await store.cleanup();
    await rm(workspace, { recursive: true, force: true });
  }
});

/** Disposable OpenCode and Kilo Code stores under the fixture HOME: valid SQLite files with no harness schema. */
async function withSchemaLessStores<T>(fixture: CompanionManifest, run: (stores: string[]) => Promise<T>): Promise<T> {
  const share = path.join(fixture.fixtureRoot, 'home', '.local', 'share');
  const roots = [path.join(share, 'opencode'), path.join(share, 'kilo')];
  for (const root of roots) await assertAbsent(root);
  const created: string[] = [];
  try {
    const stores: string[] = [];
    for (const [root, name] of [[roots[0], 'opencode.db'], [roots[1], 'kilo.db']] as const) {
      created.push((await mkdir(root, { recursive: true, mode: 0o700 })) ?? root);
      const store = path.join(root, name);
      const db = new DatabaseSync(store);
      try { db.exec('PRAGMA user_version = 7'); } finally { db.close(); }
      await chmod(store, 0o600);
      stores.push(store);
    }
    return await run(stores);
  } finally {
    for (const target of created.reverse()) await rm(target, { recursive: true, force: true });
  }
}

test('[AI GAP:COLONY-02] a non-SQLite Hermes store is named as a failed source while a hostile-titled healthy row stays literal and the store keeps its bytes @tier:no-model', async ({ page, sessions }) => {
  // Bug: a corrupt store hides healthy rows or is silently reported as empty, a read creates a -wal/-shm
  // beside a harness store, or a hostile title is parsed as markup in the rail.
  const fixture = companionFixture('Bot Crossing corrupt stores');
  const hermesHome = path.join(fixture.fixtureRoot, 'home', '.hermes');
  await assertAbsent(hermesHome);
  sessions.directory = await mkdtemp(path.join(fixture.fixtureRoot, 'colony-corrupt-'));
  await chmod(sessions.directory, 0o700);
  await sessions.open();
  const hostile = ' <img data-colony-hostile src=x onerror="window.__colonyHostile=1">';
  const healthy = await sessions.create(hostile);
  const healthyName = String(healthy.name);
  try {
    await mkdir(hermesHome, { mode: 0o700 });
    await writeFile(path.join(hermesHome, 'state.db'), 'this is not a SQLite database\n', { mode: 0o600, flag: 'wx' });
    const stores = [path.join(hermesHome, 'state.db')];
    const before = await storeHashes(stores);

    await withColonySources(page, fixture, ['hermes'], () => withColonyMode(page, 'list', async () => {
      const alert = page.getByRole('alert').filter({ hasText: 'Some sources could not be read:' });
      await expect(alert).toContainText('Hermes', { timeout: 60_000 });
      await expect(alert).not.toContainText('Rhythm');
      const { row, id } = await railRecord(page, healthyName);
      expect(id).toBe(`rhythm:${healthy.id}`);
      await expect(row, 'the hostile title must render as literal text').toContainText('<img data-colony-hostile');
      await expect(page.locator('[data-colony-hostile]')).toHaveCount(0);
      expect(await page.evaluate(() => (window as any).__colonyHostile)).toBeUndefined();

      const inventory = await hostInventory(page);
      expect(inventory.threads.map(thread => thread.id)).toContain(`rhythm:${healthy.id}`);
      expect(inventory.warnings.some(warning => /^hermes:/.test(warning)), 'the non-SQLite Hermes store must be a named warning').toBe(true);
      expect(inventory.warnings.some(warning => /^rhythm:/.test(warning))).toBe(false);
    }));
    expect(await storeHashes(stores), 'the corrupt store must keep its bytes and gain no SQLite sidecars').toEqual(before);
  } finally {
    await rm(hermesHome, { recursive: true, force: true });
  }
});

test('[AI GAP:COLONY-02] schema-less OpenCode and Kilo Code stores are reported as failed sources, not as empty ones, and keep their bytes @tier:no-model', async ({ page }) => {
  // Bug (open, pinned Bot Crossing harnesses opencode.mjs/kilocode.mjs): scanThreads catches a missing schema or
  // query failure and returns [], so a corrupt store looks like a healthy source with no sessions and no warning.
  const fixture = companionFixture('Bot Crossing schema-less stores');
  await withSchemaLessStores(fixture, async (stores) => {
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, ['opencode', 'kilocode'], () => withColonyMode(page, 'list', async () => {
      // The rail (and its Status filter) renders before the headless host attaches; the source alert only
      // appears after the page's own inventory walk, so the preload holds an attachment before hostInventory.
      const alert = page.getByRole('alert').filter({ hasText: 'Some sources could not be read:' });
      // Expected red until the pinned artifact changes: embedded-scanner.mjs only warns when scanThreads throws,
      // and opencode.mjs/kilocode.mjs return [] on a missing session/message/part table (the
      // non-SQLite Hermes case above proves the banner path itself works).
      await expect(alert, 'OPEN DEFECT (pinned Bot Crossing opencode.mjs/kilocode.mjs): a schema-less store scans as [] with no warning')
        .toContainText('OpenCode', { timeout: 60_000 });
      await expect(alert).toContainText('Kilo Code');
      const inventory = await hostInventory(page);
      expect(inventory.warnings.some(warning => /^opencode:/.test(warning)), 'a schema-less OpenCode store must be a named failed source').toBe(true);
      expect(inventory.warnings.some(warning => /^kilocode:/.test(warning)), 'a schema-less Kilo Code store must be a named failed source').toBe(true);
    }));
    expect(await storeHashes(stores), 'schema-less stores must keep their bytes and gain no SQLite sidecars').toEqual(before);
  });
});

async function waitForScene(scene: Page) {
  await expect.poll(() => scene.evaluate(() => document.querySelectorAll('.boot').length === 0 && document.querySelectorAll('.projects .repo').length > 0),
    { timeout: 60_000, message: 'Bot Crossing scene did not populate' }).toBe(true);
}

test('[AI GAP:COLONY-05][COLONY-01] with the 3D scene available a failed source is named in the scene, a hostile project name stays inert, and forged scene messages cannot steer the host @tier:no-model', async ({ page }) => {
  // Bug: partial failure is only legible in list-only mode, scene project names reach innerHTML, or a
  // compromised scene can select an id outside the current inventory or run an action kind it was never granted.
  const fixture = companionFixture('Bot Crossing scene partial failure');
  const nonce = randomUUID().slice(0, 8);
  const now = Math.floor(Date.now() / 1000);
  const codexHome = path.join(fixture.fixtureRoot, 'home', '.codex');
  const hostileProject = `colony-<img data-colony-hostile src=x onerror="window.__colonyHostile=1">-${nonce}`;
  const workspace = path.join(fixture.fixtureRoot, hostileProject);
  await assertAbsent(codexHome);
  await assertAbsent(workspace);
  await mkdir(workspace, { mode: 0o700 });
  const healthyId = `scene-healthy-${nonce}`;
  const store = await createHermesStore(fixture, [{ id: healthyId, title: `[smoke] Colony scene healthy ${nonce}`, cwd: workspace,
    startedAt: now - 120, endedAt: now - 60, lastActivityAt: now - 60, lastReadAt: now - 30 }]);
  const guests = observeGuestErrors(page, /^rhythm-colony:/);
  try {
    await writeFile(codexHome, 'not a Codex home directory\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const stores = [store.hermesHome, codexHome, workspace];
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, ['hermes', 'codex'], () => withColonyMode(page, 'scene', async () => {
      const scene = await colonyScene(page);
      await waitForScene(scene);
      const notice = scene.locator('.scan-notice');
      await expect(notice, 'the scene must name the failed source').toBeVisible({ timeout: 60_000 });
      await expect(notice).toContainText(/codex:/i);
      await expect(notice).not.toContainText('Scan unavailable.');
      await expect.poll(() => scene.evaluate(name => [...document.querySelectorAll<HTMLElement>('.projects .repo')].some(row => row.innerText.includes(name)), hostileProject),
        { timeout: 30_000, message: 'the healthy Hermes project must stay visible beside the failed source' }).toBe(true);
      expect(await scene.evaluate(() => ({ nodes: document.querySelectorAll('[data-colony-hostile]').length, flag: (window as any).__colonyHostile ?? null })))
        .toEqual({ nodes: 0, flag: null });

      const inventory = await hostInventory(page);
      const recordId = `hermes:main:${healthyId}`;
      expect(inventory.threads.map(thread => thread.id)).toContain(recordId);
      expect(inventory.warnings.some(warning => /^codex:/.test(warning))).toBe(true);

      // A forged selection outside the current inventory is dropped by main; a real one is the positive control.
      const selection = () => page.evaluate(() => window.localStorage.getItem('colony.selection'));
      const prior = await selection();
      expect(await scene.evaluate(async () => (window as any).colonyEmbedded.request('scene.select', { threadId: 'rhythm:forged-not-in-inventory' }))).toBeNull();
      await page.waitForTimeout(1_000);
      expect(await selection(), 'a forged scene selection must not reach the host').toBe(prior);
      expect(await scene.evaluate(async id => (window as any).colonyEmbedded.request('scene.select', { threadId: id }), recordId)).toBeNull();
      await expect.poll(selection, { timeout: 10_000, message: 'the in-inventory selection must reach the host' }).toBe(recordId);

      const refused = await scene.evaluate(async id => {
        const attempt = async (method: string, payload: unknown) => {
          try { await (window as any).colonyEmbedded.request(method, payload); return 'accepted'; }
          catch (error) { return error instanceof Error ? error.message : String(error); }
        };
        return {
          archive: await attempt('action.run', { kind: 'archive', id }),
          hostEvent: await attempt('host.select', { threadId: id }),
          extraField: await attempt('scene.select', { threadId: id, sessionId: 'forged' }),
        };
      }, recordId);
      expect(refused.archive).toMatch(/\[colony:invalid_request\]/);
      expect(refused.hostEvent).toMatch(/\[colony:unsupported_method\]/);
      expect(refused.extraField).toMatch(/\[colony:invalid_request\]/);
      // The scene stays usable after refused messages.
      await expect(scene.getByRole('searchbox', { name: 'Search projects and sessions', exact: true })).toBeVisible();
    }));
    expect(await storeHashes(stores), 'scene scanning must not write the Hermes, Codex or workspace stores').toEqual(before);
    expect(guests.errors, 'uncaught error in the actual Colony renderer').toEqual([]);
  } finally {
    guests.stop();
    await store.cleanup();
    await rm(codexHome, { force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
