import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, assertResponse, localRows, responseFor } from './feature-test';
import { manifestPathOrNull, privateActor, runPackagedRetentionSweep, shortNonce, withFixtureDb,
  type Manifest } from './helpers/w2-schedules-fixture';

type Retention = { mode: string; source: string; setting: string | null;
  lastReport?: { mode: string; finishedAt: string; reclaimableBytes: { engine: number | null; rhythm: number | null };
    rowsWritten: { engine: number | null; rhythm: number | null } } };
type Part = Record<string, unknown> & { state?: Record<string, unknown> };

const DAY = 86_400_000;
const ENGINE_SKIPPED = { RHYTHM_SESSION_RETENTION_ENGINE_DB: '/private/tmp/rhythm-w2-retention-engine-absent/opencode.db' };
const rulesTitle = '[AI GAP:session-retention-cleanup-settings] shipped cleanup job trims only old tool output in idle sessions after the confirmed On setting, reports it, and leaves every ineligible row byte-identical @tier:no-model';
const nightlyTitle = '[AI GAP:session-retention-cleanup-settings] the nightly timer call shape sweepSessionRetention(env) produces a report instead of throwing @tier:no-model';

/** Snapshot the fixture's prior retention state so the owned restore is exact. */
function retentionBaseline(manifest: Manifest) {
  const reportPath = path.join(manifest.fixtureRoot, 'session-retention-report.json');
  return {
    reportPath,
    report: existsSync(reportPath) ? readFileSync(reportPath) : null,
    setting: localRows("SELECT content,updated_at FROM org_settings WHERE id='session_retention_mode'"),
  };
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

if (!manifestPathOrNull() || !process.env.RHYTHM_PACKAGED_APP) {
  unverified(rulesTitle, () => { throw new Error('UNVERIFIED: explicit disposable fixture and RHYTHM_PACKAGED_APP are required'); });
  unverified(nightlyTitle, () => { throw new Error('UNVERIFIED: explicit disposable fixture and RHYTHM_PACKAGED_APP are required'); });
} else {
  test(rulesTitle, async ({ page }) => {
    // Bugs caught: report-only mode writing; a trim without the user's confirmed On setting; trimming
    // recent output, a session still active, a part that would not shrink, a skill part, or message
    // prose; a destructive run with no durable report; and the Settings page not showing that report.
    const { manifest, manifestPath, api } = await privateActor();
    const before = retentionBaseline(manifest);
    expect(before.setting, 'UNVERIFIED: this private fixture already has a retention setting').toEqual([]);
    const nonce = shortNonce();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const old = new Date(now - 45 * DAY).toISOString();
    const recent = new Date(now - 10 * DAY).toISOString();
    const tool = (callID: string, toolName: string, output: string, metadata: Record<string, unknown>): Part => ({
      type: 'tool', tool: toolName, callID, state: { status: 'completed', input: { command: `echo ${nonce}` }, output, metadata,
        title: `[smoke] ${nonce}`, time: { start: 1, end: 2 } } });
    const bigBash = tool('c-big', 'bash', `${nonce}:` + 'x'.repeat(6000), { output: 'y'.repeat(3000), exit: 0 });
    const skillPart = tool('c-skill', 'skill', 'z'.repeat(5000), {});
    const smallBash = tool('c-small', 'bash', 'ok', {});
    const text = { type: 'text', text: `[smoke] ${nonce} kept prose` };
    const sessions = { idle: randomUUID(), active: randomUUID() };
    const nameOf = (key: string) => `[smoke] retention ${nonce} ${key}`;
    const messageIds: Record<string, number> = {};
    const partsBefore: Record<string, string> = {};
    let seeded = false;
    let settingWritten = false;
    try {
      // The fixture must hold no other eligible rows: a destructive sweep is store-wide.
      const baseline = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED, nowIso);
      expect(baseline.ok, baseline.ok ? '' : baseline.error).toBe(true);
      if (!baseline.ok) return;
      expect(baseline.result.report, 'no setting means the default report-only mode').toMatchObject({ mode: 'dry-run' });
      expect(baseline.result.report!.rhythm, 'UNVERIFIED: refuse an On sweep over foreign eligible rows')
        .toMatchObject({ eligibleRows: 0, written: 0 });

      withFixtureDb(manifest, db => db.transaction(() => {
        // idle: last activity and update 45 days ago. active: same age but touched just now.
        for (const [key, id] of Object.entries(sessions)) db.prepare(`INSERT INTO agent_sessions (id,agent_kind,status,cwd,name,
          owner_user_id,is_system,category,last_activity_at,created_at,updated_at) VALUES (?,?,?,?,?,?,0,'chat',?,?,?)`)
          .run(id, 'coding-agent', 'closed', manifest.fixtureRoot, nameOf(key), manifest.ownerUserId,
            key === 'active' ? nowIso : old, old, old);
        const insert = (key: string, sessionId: string, created: string, parts: Part[]) => {
          partsBefore[key] = JSON.stringify(parts);
          messageIds[key] = Number(db.prepare(`INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,parts_json,created_at)
            VALUES (?,?,?,?,?,?)`).run(sessionId, 'output', `[smoke] ${nonce} ${key}`, `[smoke] ${nonce} ${key}`, partsBefore[key], created)
            .lastInsertRowid);
        };
        insert('eligible', sessions.idle, old, [text, bigBash, skillPart]);
        insert('tooSmall', sessions.idle, old, [smallBash]);
        insert('tooRecent', sessions.idle, recent, [bigBash]);
        insert('activeSession', sessions.active, old, [bigBash]);
      })());
      seeded = true;
      const partsNow = () => Object.fromEntries(Object.entries(messageIds).map(([key, id]) =>
        [key, String(localRows('SELECT parts_json FROM agent_session_messages WHERE id=?', id)[0]?.parts_json)]));

      // Report-only: counts exactly the one eligible row and writes nothing.
      const dry = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED, nowIso);
      expect(dry.ok && dry.result.report?.rhythm).toMatchObject({ eligibleRows: 1, eligibleParts: 1, sessionsTouched: 1,
        written: 0, skippedConcurrent: 0, newScannerDefects: 0, byTool: { bash: { parts: 1 } } });
      expect(partsNow(), 'report-only mode is read-only').toEqual(partsBefore);

      // The user turns cleanup On through Settings, confirming the destructive dialog.
      await page.goto('rhythm://app/index.html#/tools/agent-tools');
      await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
      const initial = responseFor(page, 'GET', '/system/session-retention');
      await page.goto('rhythm://app/index.html#/settings?settingsSection=session-retention');
      await assertResponse(await initial, 'GET', '/system/session-retention', 200);
      const panel = page.getByTestId('session-retention-panel');
      await expect(page.getByTestId('session-retention-report')).toContainText('Last check: would free');
      await panel.locator('input[name="session-retention"][value="on"]').click();
      const saved = responseFor(page, 'PUT', '/system/session-retention');
      settingWritten = true;
      await panel.getByRole('alertdialog').getByRole('button', { name: 'Turn on cleanup', exact: true }).click();
      const saveResponse = await saved;
      await assertResponse(saveResponse, 'PUT', '/system/session-retention', 200);
      expect(saveResponse.request().postDataJSON()).toEqual({ mode: 'on' });
      expect(await api.json<Retention>('/system/session-retention')).toMatchObject({ mode: 'on', source: 'setting', setting: 'on' });

      // An env override still wins over the saved On: 'off' skips without touching anything.
      const overridden = runPackagedRetentionSweep(manifest, manifestPath, { ...ENGINE_SKIPPED, RHYTHM_SESSION_RETENTION: 'off' }, nowIso);
      expect(overridden.ok && overridden.result.report, 'env off skips the run').toBeNull();
      expect(partsNow()).toEqual(partsBefore);

      // The shipped job, resolving mode from the saved setting, trims exactly the eligible part.
      const on = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED, nowIso);
      expect(on.ok, on.ok ? '' : on.error).toBe(true);
      if (!on.ok) return;
      expect(on.result.report).toMatchObject({ mode: 'on', days: 30, engine: null,
        rhythm: { eligibleRows: 1, eligibleParts: 1, written: 1, skippedConcurrent: 0, newScannerDefects: 0 } });
      const after = partsNow();
      for (const key of ['tooSmall', 'tooRecent', 'activeSession'])
        expect(after[key], `${key} must stay byte-identical`).toBe(partsBefore[key]);
      const trimmed = JSON.parse(after.eligible) as Part[];
      expect(trimmed[0], 'message prose is kept in full').toEqual(text);
      expect(trimmed[2], 'skill history is kept in full').toEqual(skillPart);
      const stamp = nowIso.slice(0, 10);
      expect(trimmed[1]).toMatchObject({ type: 'tool', tool: 'bash', callID: 'c-big', state: {
        status: 'completed', input: { command: `echo ${nonce}` }, title: `[smoke] ${nonce}`,
        metadata: { exit: 0, retentionPruned: stamp }, time: { start: 1, end: 2, compacted: now } } });
      expect(String(trimmed[1].state!.output)).toBe(`${(`${nonce}:` + 'x'.repeat(6000)).slice(0, 2048)}\n[pruned by retention ${stamp}; ${nonce.length + 6001} bytes]`);
      expect((trimmed[1].state!.metadata as Record<string, unknown>).output, 'bulky metadata copies are dropped').toBeUndefined();

      // Audit: the durable report and the real Settings page agree with what was written.
      const report = JSON.parse(readFileSync(before.reportPath, 'utf8')) as { mode: string; rhythm: { written: number; bytesReclaimable: number } };
      expect(report).toMatchObject({ mode: 'on', rhythm: { written: 1 } });
      const state = await api.json<Retention>('/system/session-retention');
      expect(state.lastReport).toMatchObject({ mode: 'on', rowsWritten: { rhythm: 1, engine: null },
        reclaimableBytes: { rhythm: report.rhythm.bytesReclaimable, engine: null } });
      const reloaded = responseFor(page, 'GET', '/system/session-retention');
      await page.reload();
      await assertResponse(await reloaded, 'GET', '/system/session-retention', 200);
      await expect(page.getByTestId('session-retention-report')).toContainText('Last run: freed');
      await expect(page.getByTestId('session-retention-panel').locator('input[name="session-retention"]:checked')).toHaveValue('on');
      // Message text columns are never part of the trim.
      expect(localRows('SELECT raw_text,stripped_text FROM agent_session_messages WHERE id=?', messageIds.eligible))
        .toEqual([{ raw_text: `[smoke] ${nonce} eligible`, stripped_text: `[smoke] ${nonce} eligible` }]);
    } finally {
      const errors: string[] = [];
      if (seeded) try {
        withFixtureDb(manifest, db => db.transaction(() => {
          for (const [key, id] of Object.entries(sessions)) {
            const row = db.prepare('SELECT name,owner_user_id FROM agent_sessions WHERE id=?').get(id);
            if (!row || row.name !== nameOf(key) || row.owner_user_id !== manifest.ownerUserId) throw new Error(`foreign ${key}`);
            db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(id);
            if (db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=?').run(id, nameOf(key)).changes !== 1) throw new Error(`delete ${key}`);
          }
        })());
      } catch (error) { errors.push(String(error)); }
      try { if (settingWritten || before.report || existsSync(before.reportPath)) restoreRetention(manifest, before); }
      catch (error) { errors.push(`restore: ${String(error)}`); }
      expect(errors, 'strict nonce-owned cleanup').toEqual([]);
    }
  });

  test(nightlyTitle, async () => {
    // Bug: startSessionRetentionJob calls sweepSessionRetention(env) with no clock, which passes
    // `now: undefined` into runSessionRetention; `{ now: new Date(), ...options }` keeps the
    // undefined and `o.now.getTime()` throws, so every nightly run (dry-run or On) fails into a
    // warn line and no report is ever written. Unit tests always pass an explicit NOW.
    const { manifest, manifestPath } = await privateActor();
    const before = retentionBaseline(manifest);
    expect(before.setting, 'UNVERIFIED: this private fixture already has a retention setting').toEqual([]);
    try {
      const nightly = runPackagedRetentionSweep(manifest, manifestPath, ENGINE_SKIPPED);
      expect(nightly.ok ? null : nightly.error, 'the nightly call must not throw').toBeNull();
      expect(nightly.ok && nightly.result.report).toMatchObject({ mode: 'dry-run', rhythm: { written: 0 } });
    } finally { restoreRetention(manifest, before); }
  });
}
