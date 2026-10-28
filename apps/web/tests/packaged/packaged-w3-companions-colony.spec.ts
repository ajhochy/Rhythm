import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import {
  assertAbsent, companionFixture, hostInventory, inspectorValue, railRecord, storeHashes, withColonyMode, withColonySources,
  type CompanionManifest,
} from './helpers/w2-companions-fixture';

// Disposable stores for the Claude Code, Cursor, Antigravity, Codex and OpenCode harnesses, written in the exact
// shapes the pinned Bot Crossing adapters (colony-desktop/server/harnesses/*.mjs) read, under the fixture HOME.

type Layout = 'healthy' | 'missing-store' | 'wrong-type';
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

function homePaths(fixture: CompanionManifest) {
  const home = path.join(fixture.fixtureRoot, 'home');
  return {
    claudeHome: path.join(home, '.claude'),
    // Colony discovery (colony-sources.mjs) names this exact desktop store under the fixture HOME.
    claudeApp: path.join(home, 'Library', 'Application Support', 'Claude'),
    cursorHome: path.join(home, '.cursor'),
    geminiHome: path.join(home, '.gemini'),
    codexHome: path.join(home, '.codex'),
    openCodeRoot: path.join(home, '.local', 'share', 'opencode'),
  };
}

/**
 * Owns every root it creates (each asserted absent first) and removes exactly those, whatever the outcome.
 * ponytail: an empty `Library/Application Support` ancestor created for the Claude desktop store is left in the
 * disposable fixture HOME (scrubbed with the fixture); it is not nonce-owned, so it is never deleted here.
 */
async function withStores<T>(roots: string[], run: (created: string[]) => Promise<T>): Promise<T> {
  await Promise.all(roots.map(assertAbsent));
  const created: string[] = [];
  try { return await run(created); } finally {
    for (const target of created.reverse()) await rm(target, { recursive: true, force: true });
  }
}

/**
 * Claude Code (CLI transcript + desktop record), Cursor and Antigravity stores. `missing-store` leaves each harness
 * home present with its session store absent; `wrong-type` puts a regular file where each session store must be a directory.
 */
async function createThreeHarnesses(fixture: CompanionManifest, layout: Layout, created: string[], nonce: string) {
  const { claudeHome, claudeApp, cursorHome, geminiHome } = homePaths(fixture);
  const workspace = path.join(fixture.fixtureRoot, `colony-w3-workspace-${nonce}`);
  created.push(workspace, claudeHome, claudeApp, cursorHome, geminiHome);
  await mkdir(workspace, { mode: 0o700 });
  for (const home of [claudeHome, cursorHome, geminiHome]) await mkdir(home, { mode: 0o700 });
  // A sentinel in each home makes a write anywhere in it visible to the tree hash.
  for (const home of [claudeHome, cursorHome, geminiHome]) await writeFile(path.join(home, 'qualification-sentinel.txt'), `${nonce}\n`, { mode: 0o600 });
  const antigravityHome = path.join(geminiHome, 'antigravity-cli');
  await mkdir(antigravityHome, { mode: 0o700 });
  const titles = {
    claudeCli: `[smoke] Colony Claude Code CLI ${nonce}`,
    claudeDesktop: `[smoke] Colony Claude Code desktop ${nonce}`,
    cursor: `[smoke] Colony Cursor ${nonce}`,
    antigravity: `[smoke] Colony Antigravity ${nonce}`,
  };
  const ids = { claudeCli: randomUUID(), claudeDesktop: `local_${randomUUID()}`, cursor: randomUUID(), antigravity: randomUUID() };
  if (layout === 'wrong-type') {
    await writeFile(path.join(claudeHome, 'projects'), 'not a Claude Code projects directory\n', { mode: 0o600 });
    await writeFile(path.join(cursorHome, 'projects'), 'not a Cursor projects directory\n', { mode: 0o600 });
    await writeFile(path.join(antigravityHome, 'brain'), 'not an Antigravity brain directory\n', { mode: 0o600 });
  }
  if (layout === 'healthy') {
    const iso = new Date(Date.now() - 60_000).toISOString();
    const encoded = workspace.replaceAll('/', '-');
    const claudeProject = path.join(claudeHome, 'projects', encoded);
    await mkdir(claudeProject, { recursive: true, mode: 0o700 });
    await writeFile(path.join(claudeProject, `${ids.claudeCli}.jsonl`), jsonl(
      { type: 'user', sessionId: ids.claudeCli, cwd: workspace, timestamp: iso, message: { role: 'user', content: titles.claudeCli } },
      { type: 'assistant', sessionId: ids.claudeCli, cwd: workspace, timestamp: iso, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '[smoke] done' }] } },
    ), { mode: 0o600 });
    const org = path.join(claudeApp, 'claude-code-sessions', 'qualification-account', 'qualification-org');
    await mkdir(org, { recursive: true, mode: 0o700 });
    const at = Date.now() - 60_000;
    await writeFile(path.join(org, `${ids.claudeDesktop}.json`), JSON.stringify({
      sessionId: ids.claudeDesktop, cliSessionId: '', title: titles.claudeDesktop, cwd: workspace, createdAt: at, lastActivityAt: at, lastFocusedAt: at,
    }), { mode: 0o600 });
    const cursorSession = path.join(cursorHome, 'projects', encoded.slice(1), 'agent-transcripts', ids.cursor);
    await mkdir(cursorSession, { recursive: true, mode: 0o700 });
    await writeFile(path.join(cursorSession, `${ids.cursor}.jsonl`), jsonl(
      { role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${titles.cursor}\n</user_query>` }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: '[smoke] done' }] } },
      { type: 'turn_ended', status: 'success' },
    ), { mode: 0o600 });
    const brain = path.join(antigravityHome, 'brain', ids.antigravity);
    await mkdir(brain, { recursive: true, mode: 0o700 });
    await writeFile(path.join(brain, 'transcript.jsonl'), jsonl(
      { type: 'USER_INPUT', content: `<USER_REQUEST>${titles.antigravity}</USER_REQUEST>`, cwd: workspace, created_at: iso },
      { type: 'DONE', status: 'DONE' },
    ), { mode: 0o600 });
  }
  return { titles, ids, stores: [claudeHome, claudeApp, cursorHome, geminiHome] };
}

const runAction = (page: Page, kind: 'open' | 'showParent', id: string) =>
  page.evaluate(({ kind, id }) => (window as any).rhythmShell.colonyView.runAction(kind, id), { kind, id }) as Promise<{ ok: boolean; reason?: string }>;

const SOURCES = ['claude-code', 'cursor', 'antigravity'];

test('[AI GAP:COLONY-02] healthy Claude Code, Cursor and Antigravity stores are listed with their harness provenance and keep their bytes @tier:no-model', async ({ page }) => {
  // Bug: an enabled Claude Code (CLI or desktop), Cursor or Antigravity store is not discovered, rows carry the wrong
  // harness, a healthy store is reported as failed, or a scan writes into a harness store.
  const fixture = companionFixture('Bot Crossing three-harness discovery');
  const nonce = randomUUID().slice(0, 8);
  const { claudeHome, claudeApp, cursorHome, geminiHome } = homePaths(fixture);
  await withStores([claudeHome, claudeApp, cursorHome, geminiHome], async (created) => {
    const { titles, ids, stores } = await createThreeHarnesses(fixture, 'healthy', created, nonce);
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, SOURCES, () => withColonyMode(page, 'list', async () => {
      const expected: Array<[string, string, string]> = [
        [titles.claudeCli, `claude-code:${ids.claudeCli}`, 'Claude Code'],
        [titles.claudeDesktop, `claude-code:${ids.claudeDesktop}`, 'Claude Code'],
        [titles.cursor, `cursor:${ids.cursor}`, 'Cursor'],
        [titles.antigravity, `antigravity:${ids.antigravity}`, 'Antigravity CLI'],
      ];
      for (const [title, id, harness] of expected) {
        const record = await railRecord(page, title);
        expect(record.id, `${title} must carry its adapter's opaque identity`).toBe(id);
        await record.row.click();
        await expect(inspectorValue(page, title, 'Harness')).toHaveText(harness);
      }
      const inventory = await hostInventory(page);
      expect(inventory.threads.map(thread => thread.id)).toEqual(expect.arrayContaining(expected.map(([, id]) => id)));
      expect(inventory.warnings.filter(warning => /^(claude-code|cursor|antigravity):/.test(warning)), 'a healthy store must not be reported as failed').toEqual([]);
    }));
    expect(await storeHashes(stores), 'discovery must leave every Claude Code, Cursor and Antigravity store byte-identical').toEqual(before);
  });
});

test('[AI GAP:COLONY-02] Claude Code, Cursor and Antigravity homes whose session stores are missing are named as failed sources while a healthy Rhythm row stays listed @tier:no-model', async ({ page, sessions }) => {
  // Bug: an enabled harness whose session store cannot be read is shown as an empty healthy source, the failure
  // hides healthy rows from another source, or the scan creates the missing store inside the harness home.
  const fixture = companionFixture('Bot Crossing missing harness stores');
  sessions.directory = await mkdtemp(path.join(fixture.fixtureRoot, 'colony-w3-missing-'));
  await chmod(sessions.directory, 0o700);
  await sessions.open();
  const healthy = await sessions.create(' colony healthy beside missing stores');
  const nonce = randomUUID().slice(0, 8);
  const { claudeHome, claudeApp, cursorHome, geminiHome } = homePaths(fixture);
  await withStores([claudeHome, claudeApp, cursorHome, geminiHome], async (created) => {
    const { stores } = await createThreeHarnesses(fixture, 'missing-store', created, nonce);
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, SOURCES, () => withColonyMode(page, 'list', async () => {
      const alert = page.getByRole('alert').filter({ hasText: 'Some sources could not be read:' });
      await expect(alert).toContainText('Claude Code', { timeout: 60_000 });
      await expect(alert).toContainText('Cursor');
      await expect(alert).toContainText('Antigravity');
      await expect(alert).not.toContainText('Rhythm');
      const { id } = await railRecord(page, String(healthy.name));
      expect(id).toBe(`rhythm:${healthy.id}`);
      const inventory = await hostInventory(page);
      for (const source of SOURCES) expect(inventory.warnings.some(warning => warning.startsWith(`${source}:`)), `${source} must be a named failed source`).toBe(true);
      expect(inventory.warnings.some(warning => warning.startsWith('rhythm:'))).toBe(false);
      expect(inventory.threads.map(thread => thread.id)).toContain(`rhythm:${healthy.id}`);
    }));
    expect(await storeHashes(stores), 'a failed scan must not create or rewrite anything in a harness home').toEqual(before);
  });
});

test('[AI GAP:COLONY-02] a Claude Code, Cursor or Antigravity session store that is a file instead of a directory is named as a failed source, not listed as empty @tier:no-model', async ({ page }) => {
  // Bug (open, pinned Bot Crossing claude-code.mjs/cursor.mjs/antigravity.mjs): detect() only checks that the store
  // path exists and listDirs() swallows ENOTDIR, so a corrupt store scans as [] with no warning, i.e. a
  // healthy-looking empty source. The missing-store case above proves the warning path itself works.
  const fixture = companionFixture('Bot Crossing wrong-type harness stores');
  const nonce = randomUUID().slice(0, 8);
  const { claudeHome, claudeApp, cursorHome, geminiHome } = homePaths(fixture);
  await withStores([claudeHome, claudeApp, cursorHome, geminiHome], async (created) => {
    const { stores } = await createThreeHarnesses(fixture, 'wrong-type', created, nonce);
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, SOURCES, () => withColonyMode(page, 'list', async () => {
      const alert = page.getByRole('alert').filter({ hasText: 'Some sources could not be read:' });
      await expect(alert, 'OPEN DEFECT (pinned Bot Crossing claude-code.mjs/cursor.mjs/antigravity.mjs): a non-directory session store scans as [] with no warning')
        .toContainText('Claude Code', { timeout: 60_000 });
      await expect(alert).toContainText('Cursor');
      await expect(alert).toContainText('Antigravity');
      const inventory = await hostInventory(page);
      for (const source of SOURCES) expect(inventory.warnings.some(warning => warning.startsWith(`${source}:`)), `${source} must be a named failed source`).toBe(true);
    }));
    expect(await storeHashes(stores), 'corrupt stores must keep their bytes').toEqual(before);
  });
});

test('[AI GAP:COLONY-03] a Codex thread without a UUID and a Claude Code record without a verified session id are refused with no dispatch, and an OpenCode worker whose parent was deleted reports a stale parent @tier:no-model', async ({ page }) => {
  // Bug: a record with no verifiable native id is dispatched to codex:// / claude:// (or to the first thread), or
  // "Show parent task" for a deleted parent selects another task instead of reporting the stale parent.
  const fixture = companionFixture('Bot Crossing missing ids and stale parent');
  const nonce = randomUUID().slice(0, 8);
  const { claudeHome, claudeApp, codexHome, openCodeRoot } = homePaths(fixture);
  await withStores([claudeHome, claudeApp, codexHome, openCodeRoot], async (created) => {
    const workspace = path.join(fixture.fixtureRoot, `colony-w3-ids-${nonce}`);
    created.push(workspace, claudeHome, claudeApp, codexHome);
    await mkdir(workspace, { mode: 0o700 });

    // Codex: a rollout and index row whose session id is not a UUID (the only id Codex can open).
    const codexId = `not-a-uuid-${nonce}`;
    const codexTitle = `[smoke] Colony Codex non-UUID ${nonce}`;
    const day = path.join(codexHome, 'sessions', '2026', '10', '01');
    await mkdir(day, { recursive: true, mode: 0o700 });
    await writeFile(path.join(day, `rollout-2026-10-01T10-00-00-${codexId}.jsonl`), jsonl(
      { type: 'session_meta', payload: { id: codexId, cwd: workspace, timestamp: '2026-10-01T10:00:00Z' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: codexTitle }] } },
    ), { mode: 0o600 });
    await writeFile(path.join(codexHome, 'session_index.jsonl'), jsonl({ id: codexId, thread_name: codexTitle }), { mode: 0o600 });

    // Claude Code: a titled desktop record whose session id is not a verified desktop id and that has no CLI id.
    const claudeId = `local_not-a-session-${nonce}`;
    const claudeTitle = `[smoke] Colony Claude Code no session id ${nonce}`;
    await mkdir(claudeHome, { mode: 0o700 });
    const org = path.join(claudeApp, 'claude-code-sessions', 'qualification-account', 'qualification-org');
    await mkdir(org, { recursive: true, mode: 0o700 });
    const at = Date.now() - 60_000;
    await writeFile(path.join(org, `${claudeId}.json`), JSON.stringify({ sessionId: claudeId, cliSessionId: '', title: claudeTitle, cwd: workspace, createdAt: at, lastActivityAt: at }), { mode: 0o600 });

    // OpenCode: a worker whose parent row is deleted before Bot Crossing scans.
    created.push((await mkdir(openCodeRoot, { recursive: true, mode: 0o700 })) ?? openCodeRoot);
    const parentId = `ses_parent${nonce}`;
    const child = { id: `ses_child${nonce}`, title: `[smoke] Colony OpenCode orphaned worker ${nonce}` };
    const db = new DatabaseSync(path.join(openCodeRoot, 'opencode.db'));
    try {
      db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, parent_id TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT);`);
      const insert = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?)');
      insert.run(parentId, workspace, `[smoke] Colony OpenCode deleted parent ${nonce}`, 'build', at, at, null);
      insert.run(child.id, workspace, child.title, 'build', at + 1_000, at + 1_000, parentId);
      db.prepare('DELETE FROM session WHERE id = ?').run(parentId);
    } finally { db.close(); }
    const stores = [codexHome, claudeHome, claudeApp, openCodeRoot, workspace];
    const before = await storeHashes(stores);

    await withColonySources(page, fixture, ['codex', 'claude-code', 'opencode'], () => withColonyMode(page, 'list', async () => {
      const worker = await railRecord(page, child.title);
      expect(worker.id).toBe(`opencode:${child.id}`);
      await worker.row.click();
      const inspector = page.getByRole('complementary', { name: `Inspect ${child.title}`, exact: true });
      await expect(inspectorValue(page, child.title, 'Harness')).toHaveText('OpenCode');
      await inspector.getByRole('button', { name: 'Show parent task', exact: true }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'The parent task is stale or unavailable.' })).toBeVisible();
      await expect(inspector, 'a stale parent must not move the selection').toBeVisible();
      expect(await runAction(page, 'showParent', worker.id)).toEqual({ ok: false, reason: 'The parent task is stale or unavailable.' });

      const claude = await railRecord(page, claudeTitle);
      expect(claude.id).toBe(`claude-code:${claudeId}`);
      await claude.row.click();
      await expect(page.getByRole('complementary', { name: `Inspect ${claudeTitle}`, exact: true }).getByRole('button', { name: 'Open unavailable', exact: true })).toBeDisabled();
      expect(await runAction(page, 'open', claude.id), 'no claude:// link may be built without a verified id').toEqual({ ok: false, reason: 'This task has no verified Claude Code session ID.' });

      const inventory = await hostInventory(page);
      expect(inventory.threads.filter(thread => String(thread.title ?? '').includes(codexTitle) || String(thread.id).includes(codexId)),
        'a Codex thread without a UUID must never become an openable record').toEqual([]);
      expect(await runAction(page, 'open', `codex:${codexId}`), 'a forged non-UUID Codex ref must not reach codex://').toEqual({ ok: false, reason: 'This task is stale or is not in the current Bot Crossing inventory.' });
      expect(inventory.warnings.filter(warning => /^(codex|claude-code|opencode):/.test(warning)), 'refusals must not be reported as failed sources').toEqual([]);
      await expect(page).toHaveURL(/#\/colony$/);
    }));
    expect(await storeHashes(stores), 'refused opens and the stale-parent lookup must leave every store unchanged').toEqual(before);
  });
});
