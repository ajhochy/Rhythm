// The SHIPPED session-retention job (the signed bundle's own dist + node, as in packaged-w2-retention-cleanup)
// across the two edges that spec leaves open: an app restart / interrupted sweep after the confirmed On setting,
// and the engine store (opencode.db) rules, run against a fixture-owned copy of the live engine DB.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { API, assertResponse, expect, expectedRevision, localRows, responseFor, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { manifestPathOrNull, privateActor, runPackagedRetentionSweep, shortNonce, withFixtureDb, type Manifest } from './helpers/w2-schedules-fixture';

type Retention = { mode: string; source: string; setting: string | null;
  lastReport?: { mode: string; finishedAt: string; reclaimableBytes: { engine: number | null; rhythm: number | null };
    rowsWritten: { engine: number | null; rhythm: number | null } } };
type Part = Record<string, unknown> & { state?: Record<string, unknown> };
type EngineDb = { prepare(sql: string): { run(...args: unknown[]): { changes: number }; all(...args: unknown[]): Array<Record<string, unknown>> };
  backup(destination: string): Promise<unknown>; close(): void };

const DAY = 86_400_000;
const ENGINE_SKIPPED = { RHYTHM_SESSION_RETENTION_ENGINE_DB: '/private/tmp/rhythm-w3-retention-engine-absent/opencode.db' };
const restartTitle = '[AI GAP:session-retention-cleanup-settings] after the confirmed On setting an interrupted sweep resumes without double-trimming, an app restart keeps the mode and report and re-trims nothing, and the next nightly sweep reports nothing left @tier:no-model';
const engineTitle = '[AI GAP:session-retention-cleanup-settings] the shipped job trims only old tool output in idle sessions of the engine store (a fixture-owned opencode.db copy) and reports it to Settings @tier:no-model';
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));

function retentionBaseline(manifest: Manifest) {
  const reportPath = path.join(manifest.fixtureRoot, 'session-retention-report.json');
  return { reportPath, report: existsSync(reportPath) ? readFileSync(reportPath) : null,
    setting: localRows("SELECT content,updated_at FROM org_settings WHERE id='session_retention_mode'") };
}

function restoreRetention(manifest: Manifest, before: ReturnType<typeof retentionBaseline>) {
  if (before.report) writeFileSync(before.reportPath, before.report);
  else if (existsSync(before.reportPath)) unlinkSync(before.reportPath);
  withFixtureDb(manifest, db => {
    if (before.setting.length) db.prepare("UPDATE org_settings SET content=?, updated_at=? WHERE id='session_retention_mode'")
      .run(before.setting[0].content, before.setting[0].updated_at);
    else db.prepare("DELETE FROM org_settings WHERE id='session_retention_mode'").run();
  });
  expect(localRows("SELECT content,updated_at FROM org_settings WHERE id='session_retention_mode'")).toEqual(before.setting);
}

const toolPart = (nonce: string, callID: string, toolName: string, output: string): Part => ({
  type: 'tool', tool: toolName, callID, state: { status: 'completed', input: { command: `echo ${nonce}` }, output,
    metadata: { output: 'y'.repeat(3000), exit: 0 }, title: `[smoke] ${nonce}`, time: { start: 1, end: 2 } } });

/**
 * The shipped job's own runSessionRetention, resolving the mode exactly as sweepSessionRetention does, in a child
 * that dies (exit 9) right after reading its `stopAfter`-th non-empty batch: every earlier batch is committed,
 * that one never is. batchSize 1 makes each eligible message its own batch. The batch hook is the job's own seam;
 * the interruption is a real process death mid-sweep.
 */
function runInterruptedSweep(manifest: Manifest, manifestPath: string, nowIso: string, stopAfter: number) {
  const app = realpathSync(process.env.RHYTHM_PACKAGED_APP ?? '');
  const apiRoot = path.join(app, 'Contents/Resources/api_server');
  const identity = JSON.parse(readFileSync(path.join(apiRoot, 'build-identity.json'), 'utf8')) as { sourceRevision: string };
  expect(identity.sourceRevision, 'retention job must come from the exact packaged revision').toBe(expectedRevision);
  const script = `
    const [apiRoot, dbPath, nowIso, stopAfter] = process.argv.slice(1);
    const Database = require(apiRoot + '/node_modules/better-sqlite3');
    const job = require(apiRoot + '/dist/jobs/session_retention_job.js');
    const settings = new Database(dbPath, { readonly: true, fileMustExist: true });
    const { mode } = job.resolveRetentionMode({}, job.readRetentionSetting(settings));
    settings.close();
    if (mode !== 'on') process.exit(3);
    let seen = 0;
    job.runSessionRetention({ mode, rhythmPath: dbPath, enginePath: null, now: new Date(nowIso), batchSize: 1,
      afterBatchRead: (store, ids) => { if (ids.length && ++seen === Number(stopAfter)) process.exit(9); } })
      .then(() => process.exit(0), () => process.exit(4));`;
  return spawnSync(path.join(app, 'Contents/Resources/node/bin/node'), ['-e', script, apiRoot, manifest.dbPath, nowIso, String(stopAfter)], {
    encoding: 'utf8', timeout: 120_000, cwd: path.join(manifest.fixtureRoot, 'home'),
    env: { PATH: '/usr/bin:/bin', HOME: path.join(manifest.fixtureRoot, 'home'), RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath, NODE_ENV: 'production' },
  });
}

if (!manifestPathOrNull() || !process.env.RHYTHM_PACKAGED_APP) {
  unverified(restartTitle, () => { throw new Error('UNVERIFIED: explicit disposable fixture and RHYTHM_PACKAGED_APP are required'); });
  unverified(engineTitle, () => { throw new Error('UNVERIFIED: explicit disposable fixture and RHYTHM_PACKAGED_APP are required'); });
} else {
  test(restartTitle, async ({ page, packaged }) => {
    // Bugs caught: a sweep that dies mid-run leaving a half-written row or a report claiming work it never finished;
    // the resumed sweep re-trimming (re-stamping) an already distilled part; app startup sweeping or rewriting the
    // report; a restart dropping the saved On mode back to report-only; and the next nightly run re-reporting bytes
    // already freed (a double report of the same trim).
    test.setTimeout(420_000);
    const { manifest, manifestPath, api } = await privateActor();
    const before = retentionBaseline(manifest);
    expect(before.setting, 'UNVERIFIED: this private fixture already has a retention setting').toEqual([]);
    const nonce = shortNonce();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const old = new Date(now - 45 * DAY).toISOString();
    const recent = new Date(now - 10 * DAY).toISOString();
    const sessionId = randomUUID();
    const sessionName = `[smoke] retention ${nonce} idle`;
    const keys = ['a', 'b', 'c', 'recent'] as const;
    const messageIds: Record<string, number> = {};
    const partsBefore: Record<string, string> = {};
    let live = page;
    let seeded = false;
    let settingWritten = false;
    try {
      const baseline = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED, nowIso);
      expect(baseline.ok, baseline.ok ? '' : baseline.error).toBe(true);
      if (!baseline.ok) return;
      expect(baseline.result.report!.rhythm, 'UNVERIFIED: refuse an On sweep over foreign eligible rows').toMatchObject({ eligibleRows: 0, written: 0 });

      withFixtureDb(manifest, db => db.transaction(() => {
        db.prepare(`INSERT INTO agent_sessions (id,agent_kind,status,cwd,name,owner_user_id,is_system,category,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,0,'chat',?,?,?)`).run(sessionId, 'coding-agent', 'closed', manifest.fixtureRoot, sessionName, manifest.ownerUserId, old, old, old);
        for (const key of keys) {
          partsBefore[key] = JSON.stringify([{ type: 'text', text: `[smoke] ${nonce} ${key} prose` },
            toolPart(nonce, `c-${key}`, 'bash', `${nonce}:${key}:` + 'x'.repeat(6000))]);
          messageIds[key] = Number(db.prepare(`INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,parts_json,created_at)
            VALUES (?,?,?,?,?,?)`).run(sessionId, 'output', `[smoke] ${nonce} ${key}`, `[smoke] ${nonce} ${key}`, partsBefore[key],
            key === 'recent' ? recent : old).lastInsertRowid);
        }
      })());
      seeded = true;
      const partsNow = () => Object.fromEntries(keys.map(key =>
        [key, String(localRows('SELECT parts_json FROM agent_session_messages WHERE id=?', messageIds[key])[0]?.parts_json)]));
      const reportBytes = () => existsSync(before.reportPath) ? readFileSync(before.reportPath, 'utf8') : null;

      // The user turns cleanup On through Settings, confirming the destructive dialog.
      await page.goto('rhythm://app/index.html#/tools/agent-tools');
      await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
      const initial = responseFor(page, 'GET', '/system/session-retention');
      await page.goto('rhythm://app/index.html#/settings?settingsSection=session-retention');
      await assertResponse(await initial, 'GET', '/system/session-retention', 200);
      const panel = page.getByTestId('session-retention-panel');
      await panel.locator('input[name="session-retention"][value="on"]').click();
      const saved = responseFor(page, 'PUT', '/system/session-retention');
      settingWritten = true;
      await panel.getByRole('alertdialog').getByRole('button', { name: 'Turn on cleanup', exact: true }).click();
      await assertResponse(await saved, 'PUT', '/system/session-retention', 200);
      expect(await api.json<Retention>('/system/session-retention')).toMatchObject({ mode: 'on', source: 'setting', setting: 'on' });

      // Interrupted: the process dies after committing exactly one eligible row and reading the next.
      const reportBeforeInterrupt = reportBytes();
      const interrupted = runInterruptedSweep(manifest, manifestPath, nowIso, 2);
      expect(interrupted.status, `the sweep must die mid-run (stderr: ${interrupted.stderr})`).toBe(9);
      const afterInterrupt = partsNow();
      expect(afterInterrupt.a, 'the committed batch is distilled').not.toBe(partsBefore.a);
      expect(JSON.parse(afterInterrupt.a)[1]).toMatchObject({ callID: 'c-a', state: { metadata: { retentionPruned: nowIso.slice(0, 10) } } });
      for (const key of ['b', 'c', 'recent'] as const) expect(afterInterrupt[key], `${key} is untouched by the dead sweep`).toBe(partsBefore[key]);
      expect(reportBytes(), 'a dead sweep writes no report').toBe(reportBeforeInterrupt);

      // Resumed by the shipped job: it finishes exactly the rest and never re-trims the committed row.
      const resumed = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED, nowIso);
      expect(resumed.ok, resumed.ok ? '' : resumed.error).toBe(true);
      if (!resumed.ok) return;
      expect(resumed.result.report).toMatchObject({ mode: 'on', engine: null,
        rhythm: { eligibleRows: 2, eligibleParts: 2, written: 2, skippedConcurrent: 0, newScannerDefects: 0 } });
      const settled = partsNow();
      expect(settled.a, 'the already distilled row is byte-identical').toBe(afterInterrupt.a);
      expect(settled.recent, 'recent output is never trimmed').toBe(partsBefore.recent);
      for (const key of ['b', 'c'] as const) {
        const trimmed = JSON.parse(settled[key]) as Part[];
        expect(trimmed[0]).toEqual({ type: 'text', text: `[smoke] ${nonce} ${key} prose` });
        expect(String(trimmed[1].state!.output)).toBe(`${(`${nonce}:${key}:` + 'x'.repeat(6000)).slice(0, 2048)}\n[pruned by retention ${nowIso.slice(0, 10)}; ${nonce.length + key.length + 6002} bytes]`);
      }
      const state = await api.json<Retention>('/system/session-retention');
      expect(state).toMatchObject({ mode: 'on', source: 'setting', setting: 'on',
        lastReport: { mode: 'on', rowsWritten: { rhythm: 2, engine: null } } });
      const report = reportBytes();

      // A full app restart: the mode and the report survive, and startup sweeps nothing.
      live = await packaged.restart();
      await waitForSignedIn(live);
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
      await live.waitForTimeout(5_000);
      expect(await api.json<Retention>('/system/session-retention'), 'restart keeps the saved mode and the last report').toEqual(state);
      expect(reportBytes(), 'startup never rewrites the report').toBe(report);
      expect(partsNow(), 'startup never re-trims').toEqual(settled);
      const reloaded = responseFor(live, 'GET', '/system/session-retention');
      await live.goto('rhythm://app/index.html#/settings?settingsSection=session-retention');
      await live.reload();
      await assertResponse(await reloaded, 'GET', '/system/session-retention', 200);
      await expect(live.getByTestId('session-retention-report')).toContainText('Last run: freed');
      await expect(live.getByTestId('session-retention-panel').locator('input[name="session-retention"]:checked')).toHaveValue('on');

      // The next nightly run (the timer's own call shape, real clock) finds nothing left and reports no new trim.
      const nightly = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED);
      expect(nightly.ok ? null : nightly.error, 'the nightly call must not throw').toBeNull();
      expect(nightly.ok && nightly.result.report).toMatchObject({ mode: 'on', rhythm: { eligibleRows: 0, written: 0 } });
      expect(partsNow(), 'the nightly sweep never re-trims').toEqual(settled);
      expect(await api.json<Retention>('/system/session-retention')).toMatchObject({ mode: 'on', lastReport: { rowsWritten: { rhythm: 0 } } });
    } finally {
      const errors: string[] = [];
      if (seeded) try {
        withFixtureDb(manifest, db => db.transaction(() => {
          const row = db.prepare('SELECT name,owner_user_id FROM agent_sessions WHERE id=?').get(sessionId);
          if (!row || row.name !== sessionName || row.owner_user_id !== manifest.ownerUserId) throw new Error('foreign retention session');
          db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(sessionId);
          if (db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=?').run(sessionId, sessionName).changes !== 1) throw new Error('delete session');
        })());
      } catch (error) { errors.push(String(error)); }
      try { if (settingWritten || before.report || existsSync(before.reportPath)) restoreRetention(manifest, before); }
      catch (error) { errors.push(`restore: ${String(error)}`); }
      try { await live.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(String(error)); }
      expect(errors, 'strict nonce-owned cleanup').toEqual([]);
    }
  });

  test(engineTitle, async () => {
    // Bugs caught: the engine side trimming a recent part, a part of a session the engine touched recently, a
    // skill call or a part that would not shrink; a destructive run that rewrites the whole part instead of
    // distilling its output; a second run re-trimming; and the Settings report omitting the engine's written rows.
    const { manifest, manifestPath, api } = await privateActor();
    const before = retentionBaseline(manifest);
    expect(before.setting, 'UNVERIFIED: this private fixture already has a retention setting').toEqual([]);
    const liveEngine = path.join(manifest.fixtureRoot, 'xdg-data', 'opencode', 'opencode.db');
    expect(existsSync(liveEngine), 'UNVERIFIED: the packaged engine store must live under the fixture XDG data home').toBe(true);
    const Database = requireApi('better-sqlite3') as new (file: string, options: { readonly?: boolean; fileMustExist: true }) => EngineDb;
    const nonce = shortNonce();
    const directory = mkdtempSync(path.join(realpathSync(manifest.fixtureRoot), 'w3-retention-engine-'));
    const copy = path.join(directory, 'opencode.db');
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const old = now - 45 * DAY;
    const recent = now - 10 * DAY;
    const ids = { project: `smoke-w3-${nonce}`, idle: `ses_smokew3idle${nonce}`, active: `ses_smokew3active${nonce}` };
    const parts: Record<string, { id: string; session: string; created: number; data: string }> = {
      eligible: { id: `prt_smokew3eligible${nonce}`, session: ids.idle, created: old, data: JSON.stringify(toolPart(nonce, 'c-eligible', 'bash', `${nonce}:` + 'x'.repeat(6000))) },
      skill: { id: `prt_smokew3skill${nonce}`, session: ids.idle, created: old, data: JSON.stringify(toolPart(nonce, 'c-skill', 'skill', 'z'.repeat(5000))) },
      small: { id: `prt_smokew3small${nonce}`, session: ids.idle, created: old, data: JSON.stringify({ type: 'tool', tool: 'bash', callID: 'c-small',
        state: { status: 'completed', input: { command: 'true' }, output: 'ok', metadata: { exit: 0 }, title: 'small', time: { start: 1, end: 2 } } }) },
      recent: { id: `prt_smokew3recent${nonce}`, session: ids.idle, created: recent, data: JSON.stringify(toolPart(nonce, 'c-recent', 'bash', 'r'.repeat(6000))) },
      active: { id: `prt_smokew3active${nonce}`, session: ids.active, created: old, data: JSON.stringify(toolPart(nonce, 'c-active', 'bash', 'a'.repeat(6000))) },
    };
    const env = (mode: string) => ({ RHYTHM_SESSION_RETENTION: mode, RHYTHM_SESSION_RETENTION_ENGINE_DB: copy });
    const read = () => {
      const db = new Database(copy, { readonly: true, fileMustExist: true });
      try { return Object.fromEntries(Object.entries(parts).map(([key, part]) =>
        [key, String(db.prepare('SELECT data FROM part WHERE id=?').all(part.id)[0]?.data)])); } finally { db.close(); }
    };
    try {
      // An online backup of the live engine store; every write below lands only in this fixture-owned copy.
      const source = new Database(liveEngine, { readonly: true, fileMustExist: true });
      try { await source.backup(copy); } finally { source.close(); }
      const empty = runPackagedRetentionSweep(manifest, manifestPath, env('dry-run'), nowIso);
      expect(empty.ok, empty.ok ? '' : empty.error).toBe(true);
      if (!empty.ok) return;
      expect(empty.result.report, 'UNVERIFIED: refuse an On sweep over foreign eligible rows')
        .toMatchObject({ engine: { path: copy, eligibleRows: 0 }, rhythm: { eligibleRows: 0 } });

      const db = new Database(copy, { fileMustExist: true });
      try {
        db.prepare(`INSERT INTO project (id,worktree,sandboxes,time_created,time_updated) VALUES (?,?,'[]',?,?)`).run(ids.project, directory, old, old);
        for (const [key, id] of [['idle', ids.idle], ['active', ids.active]] as const) {
          db.prepare(`INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES (?,?,?,?,?,?,?,?)`)
            .run(id, ids.project, `smoke-${key}`, directory, `[smoke] w3 retention ${nonce} ${key}`, '0.0.0', old, key === 'active' ? now : old);
        }
        for (const [key, part] of Object.entries(parts)) {
          const messageId = `msg_smokew3${key}${nonce}`;
          db.prepare(`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)`)
            .run(messageId, part.session, part.created, part.created, JSON.stringify({ role: 'assistant', time: { created: part.created } }));
          db.prepare(`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)`)
            .run(part.id, messageId, part.session, part.created, part.created, part.data);
        }
      } finally { db.close(); }
      const seeded = read();
      expect(seeded).toEqual(Object.fromEntries(Object.entries(parts).map(([key, part]) => [key, part.data])));

      // Report-only counts exactly the one eligible engine part and writes nothing.
      const dry = runPackagedRetentionSweep(manifest, manifestPath, env('dry-run'), nowIso);
      expect(dry.ok && dry.result.report?.engine).toMatchObject({ path: copy, eligibleRows: 1, eligibleParts: 1, sessionsTouched: 1,
        written: 0, skippedConcurrent: 0, byTool: { bash: { parts: 1 } } });
      expect(read(), 'report-only mode is read-only').toEqual(seeded);

      // On: exactly the eligible part is distilled; every ineligible part is byte-identical.
      const on = runPackagedRetentionSweep(manifest, manifestPath, env('on'), nowIso);
      expect(on.ok, on.ok ? '' : on.error).toBe(true);
      if (!on.ok) return;
      expect(on.result.report).toMatchObject({ mode: 'on', engine: { eligibleRows: 1, written: 1, skippedConcurrent: 0 },
        rhythm: { eligibleRows: 0, written: 0 } });
      const after = read();
      for (const key of ['skill', 'small', 'recent', 'active']) expect(after[key], `${key} must stay byte-identical`).toBe(seeded[key]);
      const stamp = nowIso.slice(0, 10);
      expect(JSON.parse(after.eligible)).toMatchObject({ type: 'tool', tool: 'bash', callID: 'c-eligible', state: { status: 'completed',
        input: { command: `echo ${nonce}` }, title: `[smoke] ${nonce}`, metadata: { exit: 0, retentionPruned: stamp }, time: { start: 1, end: 2, compacted: now } } });
      expect(String((JSON.parse(after.eligible) as Part).state!.output))
        .toBe(`${(`${nonce}:` + 'x'.repeat(6000)).slice(0, 2048)}\n[pruned by retention ${stamp}; ${nonce.length + 6001} bytes]`);
      expect(((JSON.parse(after.eligible) as Part).state!.metadata as Record<string, unknown>).output, 'bulky metadata copies are dropped').toBeUndefined();
      // Settings reads the durable report: the engine's written row is visible there.
      const engineReport = on.result.report!.engine as { bytesReclaimable: number };
      expect(engineReport.bytesReclaimable).toBeGreaterThan(0);
      expect((await api.json<Retention>('/system/session-retention')).lastReport).toMatchObject({ mode: 'on',
        rowsWritten: { engine: 1, rhythm: 0 }, reclaimableBytes: { engine: engineReport.bytesReclaimable } });

      // A second On run finds nothing left in the engine store.
      const again = runPackagedRetentionSweep(manifest, manifestPath, env('on'), nowIso);
      expect(again.ok && again.result.report?.engine).toMatchObject({ eligibleRows: 0, written: 0 });
      expect(read(), 'a second run never re-trims').toEqual(after);
    } finally {
      const errors: string[] = [];
      try { restoreRetention(manifest, before); } catch (error) { errors.push(`restore: ${String(error)}`); }
      try {
        for (const file of ['opencode.db', 'opencode.db-wal', 'opencode.db-shm']) {
          const target = path.join(directory, file);
          if (existsSync(target)) unlinkSync(target);
        }
        rmdirSync(directory);
      } catch (error) { errors.push(`engine copy: ${String(error)}`); }
      expect(errors, 'strict fixture-owned cleanup').toEqual([]);
    }
  });
}
