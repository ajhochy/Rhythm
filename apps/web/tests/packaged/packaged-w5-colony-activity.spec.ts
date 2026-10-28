import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from './feature-test';
import {
  assertAbsent, companionFixture, hostInventory, inspectorValue, railRecord, storeHashes, withColonyMode, withColonySources,
  type CompanionManifest,
} from './helpers/w2-companions-fixture';

// Disposable Claude Code, Cursor, Antigravity, Codex, OpenCode and Kilo Code stores under the fixture HOME, written in
// the exact shapes the pinned Bot Crossing adapters (colony-desktop/server/harnesses/*.mjs) read, with records whose
// turn evidence and timestamps put them in different activity buckets.
//
// What each adapter reports (pinned artifact):
//   claude-code.mjs:611-618  running = live pid && fresh && !handed-back; handed-back or unread desktop record -> unread
//   cursor.mjs:191-193       running = modern transcript && !turn_ended && fresh; hasError = last turn_ended != success
//   antigravity.mjs:155-157  running = !DONE && fresh; hasError = last status ERROR
//   kilocode.mjs:179-199     running = open turn && fresh; hasError = assistant error
//   codex.mjs:528-536        activity running|quiet|unknown (stale task_started -> unknown, running null)
//   opencode.mjs:200-219     activity running|quiet|unknown (stale open turn -> unknown, running null)
// Only codex/opencode set an `activity` string. The pinned scene treats a missing `activity` as known evidence, and so do
// the inspector and the Status filter; the list-only rail label must agree with them.

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const DAY = 86_400_000;

type Expected = { title: string; id: string; harness: string; rail: string; inspector: string; facts: Record<string, unknown> };

function homePaths(fixture: CompanionManifest) {
  const home = path.join(fixture.fixtureRoot, 'home');
  const share = path.join(home, '.local', 'share');
  return {
    claudeHome: path.join(home, '.claude'),
    claudeApp: path.join(home, 'Library', 'Application Support', 'Claude'),
    cursorHome: path.join(home, '.cursor'),
    geminiHome: path.join(home, '.gemini'),
    codexHome: path.join(home, '.codex'),
    openCodeRoot: path.join(share, 'opencode'),
    kiloRoot: path.join(share, 'kilo'),
  };
}

async function backdate(file: string, ageMs: number) {
  const at = new Date(Date.now() - ageMs);
  await utimes(file, at, at);
}

/** OpenCode/Kilo Code schema (the columns both adapters probe), one message list per session. */
function writeEngineStore(file: string, sessions: Array<{ id: string; title: string; updated: number; messages: unknown[] }>, workspace: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, agent TEXT, model TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, parent_id TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);`);
    const session = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, NULL)');
    const message = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    for (const row of sessions) {
      session.run(row.id, workspace, row.title, 'build', row.updated - 60_000, row.updated);
      row.messages.forEach((data, index) => message.run(`msg_${row.id}_${index}`, row.id, row.updated - 60_000 + index, JSON.stringify(data)));
    }
  } finally { db.close(); }
}

/** Every store, each root asserted absent first; returns the expectations and the roots it created (for cleanup). */
async function createStores(fixture: CompanionManifest, created: string[], nonce: string): Promise<{ expected: Expected[]; stores: string[] }> {
  const p = homePaths(fixture);
  const now = Date.now();
  const iso = new Date(now - 60_000).toISOString();
  const workspace = path.join(fixture.fixtureRoot, `colony-w5-activity-${nonce}`);
  for (const root of [workspace, ...Object.values(p)]) await assertAbsent(root);
  await mkdir(workspace, { mode: 0o700 });
  created.push(workspace);
  const title = (harness: string, kind: string) => `[smoke] W5 ${harness} ${kind} ${nonce}`;
  const expected: Expected[] = [];
  const expect_ = (harness: string, kind: string, id: string, harnessName: string, rail: string, inspector: string, facts: Record<string, unknown>) =>
    expected.push({ title: title(harness, kind), id, harness: harnessName, rail, inspector, facts });

  // Claude Code: CLI transcripts (live pid files name this Playwright worker, alive for the test) and a desktop record.
  created.push(p.claudeHome);
  await mkdir(p.claudeHome, { mode: 0o700 });
  const encoded = workspace.replaceAll('/', '-');
  const claudeProject = path.join(p.claudeHome, 'projects', encoded);
  const claudeLive = path.join(p.claudeHome, 'sessions');
  await mkdir(claudeProject, { recursive: true, mode: 0o700 });
  await mkdir(claudeLive, { mode: 0o700 });
  const claudeCli = async (kind: string, lastAssistant: Record<string, unknown>, live: boolean) => {
    const id = randomUUID();
    const file = path.join(claudeProject, `${id}.jsonl`);
    await writeFile(file, jsonl(
      { type: 'user', sessionId: id, cwd: workspace, timestamp: iso, message: { role: 'user', content: title('claude-code', kind) } },
      { type: 'assistant', sessionId: id, cwd: workspace, timestamp: iso, message: { role: 'assistant', ...lastAssistant } },
    ), { mode: 0o600 });
    if (live) await writeFile(path.join(claudeLive, `${id}.json`), JSON.stringify({ pid: process.pid, sessionId: id, cwd: workspace }), { mode: 0o600 });
    return { id, file };
  };
  const midTurn = { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `toolu_${nonce}`, name: 'Bash', input: { command: 'true' } }] };
  const handedBack = { stop_reason: 'end_turn', content: [{ type: 'text', text: '[smoke] your turn' }] };
  const working = await claudeCli('busy', midTurn, true);
  expect_('claude-code', 'busy', `claude-code:${working.id}`, 'Claude Code', 'Working', 'Working', { running: true, hasError: false });
  const waiting = await claudeCli('handed-back', handedBack, true);
  expect_('claude-code', 'handed-back', `claude-code:${waiting.id}`, 'Claude Code', 'Waiting on you', 'Waiting on you', { running: false, unread: true });
  const old = await claudeCli('old', handedBack, false);
  await backdate(old.file, 5 * DAY);
  expect_('claude-code', 'old', `claude-code:${old.id}`, 'Claude Code', 'Dormant', 'Quiet', { running: false, unread: false, hasError: false });
  // ponytail: an empty `Library/Application Support` ancestor stays in the disposable fixture HOME (as in w3); only the leaf is owned.
  created.push(p.claudeApp);
  const org = path.join(p.claudeApp, 'claude-code-sessions', 'qualification-account', 'qualification-org');
  await mkdir(org, { recursive: true, mode: 0o700 });
  const desktopId = `local_${randomUUID()}`;
  const focusedAt = now - 60_000;
  await writeFile(path.join(org, `${desktopId}.json`), JSON.stringify({
    sessionId: desktopId, cliSessionId: '', title: title('claude-code', 'focused'), cwd: workspace, createdAt: focusedAt, lastActivityAt: focusedAt, lastFocusedAt: focusedAt,
  }), { mode: 0o600 });
  expect_('claude-code', 'focused', `claude-code:${desktopId}`, 'Claude Code', 'Quiet', 'Quiet', { running: false, unread: false });

  // Cursor: agent-transcripts; `turn_ended` marks a closed (modern) turn.
  created.push(p.cursorHome);
  await mkdir(p.cursorHome, { mode: 0o700 });
  const cursor = async (kind: string, tail: unknown[], ageMs = 0) => {
    const id = randomUUID();
    const dir = path.join(p.cursorHome, 'projects', encoded.slice(1), 'agent-transcripts', id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${id}.jsonl`);
    await writeFile(file, jsonl(
      { role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${title('cursor', kind)}\n</user_query>` }] } },
      { role: 'assistant', message: { content: [{ type: 'text', text: '[smoke] done' }] } },
      ...tail,
    ), { mode: 0o600 });
    if (ageMs) await backdate(file, ageMs);
    return `cursor:${id}`;
  };
  const ok = { type: 'turn_ended', status: 'success' };
  expect_('cursor', 'busy', await cursor('busy', [ok, { role: 'user', message: { content: [{ type: 'text', text: '<user_query>\n[smoke] follow-up\n</user_query>' }] } }]),
    'Cursor', 'Working', 'Working', { running: true, hasError: false });
  expect_('cursor', 'closed', await cursor('closed', [ok]), 'Cursor', 'Quiet', 'Quiet', { running: false, hasError: false });
  expect_('cursor', 'failed', await cursor('failed', [{ type: 'turn_ended', status: 'error' }]), 'Cursor', 'Blocked', 'Blocked', { running: false, hasError: true });
  expect_('cursor', 'old', await cursor('old', [ok], 5 * DAY), 'Cursor', 'Dormant', 'Quiet', { running: false, hasError: false });

  // Antigravity: brain/<uuid>/transcript.jsonl; a DONE record closes the turn.
  created.push(p.geminiHome);
  await mkdir(path.join(p.geminiHome, 'antigravity-cli'), { recursive: true, mode: 0o700 });
  const antigravity = async (kind: string, tail: unknown[]) => {
    const id = randomUUID();
    const dir = path.join(p.geminiHome, 'antigravity-cli', 'brain', id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, 'transcript.jsonl'), jsonl(
      { type: 'USER_INPUT', content: `<USER_REQUEST>${title('antigravity', kind)}</USER_REQUEST>`, cwd: workspace, created_at: iso },
      ...tail,
    ), { mode: 0o600 });
    return `antigravity:${id}`;
  };
  expect_('antigravity', 'busy', await antigravity('busy', []), 'Antigravity CLI', 'Working', 'Working', { running: true, hasError: false });
  expect_('antigravity', 'closed', await antigravity('closed', [{ type: 'DONE', status: 'DONE' }]), 'Antigravity CLI', 'Quiet', 'Quiet', { running: false, hasError: false });
  expect_('antigravity', 'failed', await antigravity('failed', [{ type: 'DONE', status: 'ERROR' }]), 'Antigravity CLI', 'Blocked', 'Blocked', { running: false, hasError: true });

  // Codex: rollouts with event_msg lifecycle records; a task_started older than the 30 min window is unknown.
  created.push(p.codexHome);
  const day = path.join(p.codexHome, 'sessions', '2026', '10', '01');
  await mkdir(day, { recursive: true, mode: 0o700 });
  const index: unknown[] = [];
  const codex = async (kind: string, lifecycle: unknown[], ageMs = 0) => {
    const id = randomUUID();
    const file = path.join(day, `rollout-2026-10-01T10-00-00-${id}.jsonl`);
    await writeFile(file, jsonl(
      { type: 'session_meta', payload: { id, cwd: workspace, timestamp: iso } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: title('codex', kind) }] } },
      ...lifecycle.map(payload => ({ type: 'event_msg', payload })),
    ), { mode: 0o600 });
    if (ageMs) await backdate(file, ageMs);
    index.push({ id, thread_name: title('codex', kind) });
    return `codex:${id}`;
  };
  const started = { type: 'task_started' };
  expect_('codex', 'busy', await codex('busy', [started]), 'Codex', 'Working', 'Working', { activity: 'running', running: true });
  expect_('codex', 'closed', await codex('closed', [started, { type: 'task_complete' }]), 'Codex', 'Quiet', 'Quiet', { activity: 'quiet', running: false });
  expect_('codex', 'failed', await codex('failed', [started, { type: 'task_complete', error: { message: '[smoke] failed' } }]), 'Codex', 'Blocked', 'Blocked', { activity: 'quiet', hasError: true });
  expect_('codex', 'stale', await codex('stale', [started], 2 * 60 * 60_000), 'Codex', 'Activity unknown', 'Activity unknown', { activity: 'unknown', running: null });
  await writeFile(path.join(p.codexHome, 'session_index.jsonl'), jsonl(...index), { mode: 0o600 });

  // OpenCode and Kilo Code: SQLite stores; the last message decides the turn, time_updated its freshness.
  const userTurn = { role: 'user', time: { created: now } };
  const completed = { role: 'assistant', time: { created: now, completed: now }, finish: 'stop' };
  const failed = { role: 'assistant', time: { created: now }, error: { name: 'ProviderAuthError' } };
  for (const [root, file, harness, name] of [[p.openCodeRoot, 'opencode.db', 'opencode', 'OpenCode'], [p.kiloRoot, 'kilo.db', 'kilocode', 'Kilo Code']] as const) {
    created.push((await mkdir(root, { recursive: true, mode: 0o700 })) ?? root);
    const rows = [
      { kind: 'busy', updated: now, messages: [userTurn], rail: 'Working', facts: { running: true, hasError: false } },
      { kind: 'closed', updated: now, messages: [userTurn, completed], rail: 'Quiet', facts: { running: false, hasError: false } },
      { kind: 'failed', updated: now, messages: [userTurn, failed], rail: 'Blocked', facts: { running: false, hasError: true } },
      // Kilo Code has no unknown state: a stale open turn is simply not running.
      ...(harness === 'opencode' ? [{ kind: 'stale', updated: now - 2 * 60 * 60_000, messages: [userTurn], rail: 'Activity unknown', facts: { activity: 'unknown', running: null } }] : []),
    ].map(row => ({ ...row, id: `ses_w5${row.kind}${nonce}`, title: title(harness, row.kind) }));
    writeEngineStore(path.join(root, file), rows, workspace);
    await chmod(path.join(root, file), 0o600);
    for (const row of rows) {
      const facts = harness === 'opencode' && row.kind !== 'stale'
        ? { ...row.facts, activity: row.kind === 'busy' ? 'running' : 'quiet' } : row.facts;
      expect_(harness, row.kind, `${harness}:${row.id}`, name, row.rail, row.rail, facts);
    }
  }
  return { expected, stores: [p.claudeHome, p.claudeApp, p.cursorHome, p.geminiHome, p.codexHome, p.openCodeRoot, p.kiloRoot, workspace] };
}

const SOURCES = ['claude-code', 'cursor', 'antigravity', 'codex', 'opencode', 'kilocode'];

test('[AI GAP:COLONY-02] working, waiting, blocked, quiet, dormant and unknown activity from Claude Code, Cursor, Antigravity, Codex, OpenCode and Kilo Code map honestly and identically in the rail, filter and inspector, with every store unchanged @tier:no-model', async ({ page }) => {
  // Bug: a non-Hermes record whose adapter reports turn evidence (running/hasError/unread) without an `activity`
  // string is labelled "Activity unknown" in the rail while the inspector, the Status filter and the pinned scene call
  // it Working/Quiet/Blocked; a stale Codex/OpenCode turn shown as Working/Quiet; the Unknown filter matching known
  // rows; or a scan writing into a harness store.
  const fixture = companionFixture('Bot Crossing non-Hermes activity mapping');
  const nonce = randomUUID().slice(0, 8);
  const created: string[] = [];
  try {
    const { expected, stores } = await createStores(fixture, created, nonce);
    const before = await storeHashes(stores);
    await withColonySources(page, fixture, SOURCES, () => withColonyMode(page, 'list', async () => {
      // One scan collects every enabled source, so once a row of the last-written store is listed the inventory is complete.
      await railRecord(page, expected[expected.length - 1].title);
      const inventory = await hostInventory(page);
      expect(inventory.warnings.filter(warning => /^(claude-code|cursor|antigravity|codex|opencode|kilocode):/.test(warning)),
        'healthy harness stores must not be reported as failed').toEqual([]);
      for (const record of expected) {
        // Bug: the adapter's own facts drift (e.g. a stale task_started reported as running, a closed turn as running).
        expect(inventory.threads.find(thread => thread.id === record.id), `${record.title} adapter facts`).toMatchObject(record.facts);
      }
      for (const record of expected) {
        const { row, id } = await railRecord(page, record.title);
        expect(id, `${record.title} must carry its adapter's opaque identity`).toBe(record.id);
        // Bug (OPEN DEFECT until scratchpad/w5-patches/C-colony-activity-known.patch ships: model.ts required a string
        // `activity`, so every Claude Code/Cursor/Antigravity/Kilo Code row read "Activity unknown" here).
        await expect(row.locator('small'), `${record.title} rail status`).toHaveText(`${record.rail} · ${record.harness}`);
        await row.click();
        await expect(inspectorValue(page, record.title, 'Harness')).toHaveText(record.harness);
        // Bug: the inspector disagrees with the rail for the same record.
        await expect(inspectorValue(page, record.title, 'Activity'), `${record.title} inspector activity`).toHaveText(record.inspector);
      }
      const visible = (title: string) => page.locator('[role="option"]').filter({ hasText: title });
      for (const [filter, label] of [['unknown', 'Activity unknown'], ['working', 'Working']] as const) {
        await page.getByRole('combobox', { name: 'Status' }).selectOption(filter);
        for (const record of expected) {
          // Bug: the Status filter places a record somewhere its label does not say.
          await expect(visible(record.title), `the ${filter} filter for ${record.title}`).toHaveCount(record.rail === label ? 1 : 0);
        }
      }
      await page.getByRole('combobox', { name: 'Status' }).selectOption('');
    }));
    // Bug: discovery or the status scan writes, touches or creates a sidecar in a harness store.
    expect(await storeHashes(stores), 'the activity scan must leave every harness store byte-identical').toEqual(before);
  } finally {
    for (const target of created.reverse()) await rm(target, { recursive: true, force: true });
  }
});
