import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, API, localRows, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { manifestPathOrNull, privateActor, shortNonce, withFixtureDb } from './helpers/w2-schedules-fixture';

type Schedule = { id: string; name: string; enabled: boolean; nextRunAt: string | null; lastRunAt: string | null;
  lastRunStatus: string | null; lastError: string | null; createdByUserId: number | null };

const title = '[AI GAP:agent-schedules-crud-and-manual-run] an app restart recovers schedules interrupted while queued or running to a visible error, without re-running them or moving their next slot, and unblocks Trigger now @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bugs caught: a task pinned at "running"/"queued" forever after a crash or quit (the
  // ffb-podcast-vibes incident), a restart that silently replays the interrupted prompt, a
  // recovery that advances or clears next_run_at, and a Trigger now button left blocked.
  // Seeded state: a real interruption needs a run in flight at quit, i.e. a paid model turn.
  test.setTimeout(360_000);
  const { manifest, api } = await privateActor();
  const nonce = shortNonce();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const lastRun = new Date(Date.now() - 120_000).toISOString();
  const rows = (['running', 'queued'] as const).map(status => ({ id: randomUUID(), status,
    name: `[smoke] interrupted ${status} ${nonce}`, prompt: `[smoke] interrupted ${status} ${nonce}; never execute` }));
  let seeded = false;
  let livePage = page;
  try {
    withFixtureDb(manifest, db => db.transaction(() => {
      for (const row of rows) db.prepare(`INSERT INTO agent_scheduled_tasks (id,name,schedule_type,scheduled_time,timezone,next_run_at,
        prompt,agent_kind,agent_config_id,enabled,last_run_at,last_run_status,created_by_user_id)
        VALUES (?,?,'daily','03:00','UTC',?,?,'coding-agent','coding-agent',0,?,?,?)`)
        .run(row.id, row.name, future, row.prompt, lastRun, row.status, manifest.ownerUserId);
    })());
    seeded = true;
    for (const row of rows) expect(await api.json<Schedule>(`/agent-schedules/${row.id}`)).toMatchObject({ lastRunStatus: row.status, nextRunAt: future });

    // Before: the inspector treats in-flight work as in flight.
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await page.goto('rhythm://app/index.html#/tools/tasks');
    for (const row of rows) {
      await page.getByTestId(`schedule-${row.id}`).click();
      await expect(page.getByTestId('schedule-trigger')).toHaveAttribute('aria-disabled', 'true');
    }

    livePage = await packaged.restart();
    await waitForSignedIn(livePage);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    let recovered: Schedule[] = [];
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
      recovered = await Promise.all(rows.map(row => api.json<Schedule>(`/agent-schedules/${row.id}`)));
      if (recovered.every(row => row.lastRunStatus === 'error')) break;
    }
    for (const [index, row] of rows.entries()) {
      expect(recovered[index], `${row.status} recovers to a visible error, never success or a silent replay`).toMatchObject({
        id: row.id, enabled: false, lastRunStatus: 'error', lastRunAt: lastRun, nextRunAt: future,
        lastError: expect.stringContaining('Server restarted — run interrupted') });
      expect(await api.json<unknown[]>(`/agent-schedules/${row.id}/runs`), 'recovery writes no fabricated run').toEqual([]);
      expect(localRows('SELECT id FROM agent_sessions WHERE scheduled_task_id=?', row.id), 'recovery re-runs nothing').toEqual([]);
    }

    await livePage.goto('rhythm://app/index.html#/tools/agent-tools');
    await livePage.goto('rhythm://app/index.html#/tools/tasks');
    for (const row of rows) {
      await livePage.getByTestId(`schedule-${row.id}`).click();
      await expect(livePage.getByTestId('schedule-progress')).toContainText('Run error · ');
      await expect(livePage.getByTestId('schedule-progress')).toContainText('Server restarted — run interrupted');
      await expect(livePage.getByTestId('schedule-trigger'), 'recovery unblocks a deliberate retry').toHaveAttribute('aria-disabled', 'false');
    }
  } finally {
    // Leave the schedule page first: an open detail view keeps polling its runs and would log 404s after the delete.
    await packaged.page.goto('rhythm://app/index.html#/tools/agent-tools').catch(() => {});
    if (seeded) for (const row of rows) {
      const current = await api.json<Schedule>(`/agent-schedules/${row.id}`);
      expect(current, 'refusing to delete a schedule this test does not own').toMatchObject({ name: row.name, createdByUserId: manifest.ownerUserId, enabled: false });
      expect((await api.fetch(`/agent-schedules/${row.id}`, { method: 'DELETE' })).status).toBe(204);
      expect(localRows('SELECT id FROM agent_scheduled_tasks WHERE id=?', row.id)).toEqual([]);
    }
  }
});
