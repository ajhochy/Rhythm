// A recurring (cron) agent schedule left to the REAL packaged scheduler tick, answered by the in-worker loopback
// transport (no model call): two natural slots, then a UI Disable, then a full app restart.
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { API, ObservedApi, assertResponse, expect, localRows, responseFor, test, waitForApiEngineReadiness, type Row } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import {
  completedAssistants, createOwnedProfile, deleteOwnedProfile, engineMessages, expandRailGroup,
  refreshEngine, requireDisposableFixture, scriptedProfileFields, textOf,
} from './helpers/w2-sessions-fixture';
import { W3ScriptedTransport } from './helpers/w3-sessions-transport';

type Schedule = { id: string; name: string; prompt: string; enabled: boolean; createdByUserId: number | null; scheduleType: string;
  cronExpression: string | null; nextRunAt: string | null; lastRunStatus: string | null; agentConfigId: string | null };
type Run = { id: string; taskId: string; startedAt: string; endedAt: string | null; status: string; error: string | null; rootSessionId: string | null };
type SessionRow = Row & { cwd: string; sdkSessionId: string | null; category: string; scheduledTaskId: string | null;
  ownerUserId: number | null; profileId: string | null; parentSessionId: string | null };

const MINUTE = 60_000;
// ponytail: helpers/w2-sessions-fixture.ts preserveRailGroups binds the pre-restart page; its key, restored on the live one.
const RAIL_GROUPS_KEY = 'rhythm-agents-projects-open';

async function openSchedules(page: Page): Promise<ObservedApi> {
  const pending = responseFor(page, 'GET', '/agent-schedules');
  await page.goto('rhythm://app/index.html#/tools/tasks');
  await page.reload();
  const response = await pending;
  await assertResponse(response, 'GET', '/agent-schedules', 200);
  expect(new URL(response.url()).origin).toBe(API);
  return ObservedApi.from(response);
}

test('[AI GAP:agent-schedules-crud-and-manual-run] [AI GAP:scheduled-run-visible-session] a recurring schedule fires once per natural slot into distinct Scheduled roots, advances its slot each time, stops when disabled from the UI, and its runs reopen in Scheduled scope after an app restart @tier:no-model', async ({ page, packaged }) => {
  // Regression caught: a recurring schedule that fires twice in one slot, skips a slot, re-anchors nextRunAt off the
  // period, reuses one root for two runs, files a run outside the Scheduled scope (or under Chats), keeps firing after
  // the UI Disable, re-fires on restart, or whose run history no longer reopens its root in Scheduled scope after restart.
  test.setTimeout(900_000);
  const manifest = requireDisposableFixture();
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE disables the scheduler').not.toBe('1');
  const n = randomUUID().slice(0, 8);
  const profileId = `smoke-w2-w3-recur-${n}`;
  const profileLabel = `[smoke] w3recur${n} profile`;
  const name = `[smoke] w3recur${n} every minute`;
  const prompt = `[smoke] w3recur${n} recurring prompt`;
  const replies = [`W3-RECUR-1-${n}`, `W3-RECUR-2-${n}`];
  const profiles = new Set<string>();
  let live = page;
  let api: ObservedApi | undefined;
  let transport: W3ScriptedTransport | undefined;
  let schedule: Schedule | undefined;
  let railBefore: string | null | undefined;
  let primary: unknown;
  try {
    api = await openSchedules(page);
    railBefore = await page.evaluate(key => localStorage.getItem(key), RAIL_GROUPS_KEY);
    transport = new W3ScriptedTransport(api);
    await transport.start(`[smoke] w3recur${n}`);
    await createOwnedProfile(api, { id: profileId, label: profileLabel, schedulable: true, sessionSelectable: false,
      ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
    await refreshEngine(api);
    // Two scripted answers for the same prompt: each natural run claims the next one, so a third run is unexpected.
    const steps = replies.map(reply => transport!.script(prompt, reply));

    // Created enabled and fully bound in one request, so no tick can fire it under any other profile or model.
    const created = await api.fetch('/agent-schedules', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, prompt, scheduleType: 'cron', cronExpression: '* * * * *', timezone: 'UTC', enabled: true,
        agentConfigId: profileId, agentKind: profileId, modelProvider: transport.providerId, modelId: transport.modelId }) });
    expect(created.status, 'the recurring schedule must be created').toBe(201);
    schedule = await created.json() as Schedule;
    expect(schedule).toMatchObject({ name, prompt, enabled: true, scheduleType: 'cron', cronExpression: '* * * * *',
      createdByUserId: manifest.ownerUserId, agentConfigId: profileId, lastRunStatus: null });
    const slot1 = Date.parse(schedule.nextRunAt ?? '');
    expect(slot1 % MINUTE, 'a cron slot is a whole minute').toBe(0);
    expect(slot1 - Date.now()).toBeLessThanOrEqual(MINUTE);
    const id = schedule.id;

    // Two natural ticks. Record nextRunAt after each terminal run.
    const nextAfter = new Map<number, string | null>();
    let runs: Run[] = [];
    await expect.poll(async () => {
      runs = await api!.json<Run[]>(`/agent-schedules/${id}/runs`);
      const terminal = runs.filter(run => run.endedAt && !['queued', 'running'].includes(run.status));
      const current = await api!.json<Schedule>(`/agent-schedules/${id}`);
      if (terminal.length === runs.length && !nextAfter.has(runs.length) && current.lastRunStatus !== 'running') nextAfter.set(runs.length, current.nextRunAt);
      return terminal.length;
    }, { timeout: 4 * MINUTE, intervals: [1_000], message: `two natural runs must complete (${transport.diagnostics()})` }).toBe(2);

    // Stop it from the real inspector before the third slot.
    await page.reload();
    await page.getByTestId(`schedule-${id}`).click();
    await expect(page.getByTestId('schedule-toggle')).toHaveText('Disable');
    const disabled = responseFor(page, 'PATCH', `/agent-schedules/${id}`);
    await page.getByTestId('schedule-toggle').click();
    const disableResponse = await disabled;
    await assertResponse(disableResponse, 'PATCH', `/agent-schedules/${id}`, 200);
    expect(disableResponse.request().postDataJSON()).toEqual({ enabled: false });
    await expect(page.getByTestId('schedule-toggle')).toHaveText('Enable');
    const slot3 = slot1 + 2 * MINUTE;
    expect(Date.now(), 'the UI Disable must land before the third slot').toBeLessThan(slot3);

    // One run per slot, in order, each on its own root, each nextRunAt one period later.
    const ordered = [...runs].sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
    const slots = [slot1, slot1 + MINUTE];
    for (const [index, run] of ordered.entries()) {
      expect(run).toMatchObject({ taskId: id, error: null });
      const started = Date.parse(run.startedAt);
      expect(started, `run ${index + 1} fires at its own slot`).toBeGreaterThanOrEqual(slots[index]);
      expect(started, `run ${index + 1} fires within its slot`).toBeLessThan(slots[index] + MINUTE);
      expect(nextAfter.get(index + 1), `after run ${index + 1} the next slot is one period later`)
        .toBe(new Date(slots[index] + MINUTE).toISOString());
    }
    const roots = ordered.map(run => run.rootSessionId);
    expect(roots.every(Boolean), 'every run records its root').toBe(true);
    expect(new Set(roots).size, 'each run gets its own root').toBe(2);
    for (const [index, rootId] of roots.entries()) {
      const root = (await api.json<{ session: SessionRow }>(`/agent-sessions/${rootId}`)).session;
      expect(root).toMatchObject({ id: rootId, category: 'scheduled', scheduledTaskId: id, ownerUserId: manifest.ownerUserId,
        profileId, parentSessionId: null });
      const answers = completedAssistants(await engineMessages(root.sdkSessionId!, root.cwd)).map(message => textOf(message).trim());
      expect(answers, `run ${index + 1} holds exactly its own scripted answer`).toEqual([replies[index]]);
    }
    for (const step of steps) expect(step.served).toBe(1);
    expect(transport.turnLog.filter(user => user.includes(prompt)), 'exactly one provider turn per slot').toHaveLength(2);
    const listed = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=scheduled&scheduledTaskId=${id}&limit=10`);
    expect(listed.sessions.map(row => row.id).sort()).toEqual([...roots].sort());
    const chats = await api.json<{ sessions: Array<{ id: string }> }>('/agent-sessions?scope=chats&includeArchived=true&limit=100');
    expect(chats.sessions.map(row => row.id).filter(rowId => roots.includes(rowId)), 'a scheduled root never appears in Chats').toEqual([]);

    // Disabled: the third slot passes with no run, no provider turn and no new root.
    await page.waitForTimeout(Math.max(0, slot3 + 20_000 - Date.now()));
    expect(await api.json<Run[]>(`/agent-schedules/${id}/runs`), 'a disabled schedule must not fire').toHaveLength(2);
    expect(await api.json<Schedule>(`/agent-schedules/${id}`)).toMatchObject({ enabled: false, nextRunAt: new Date(slot3).toISOString() });
    expect(transport.turnLog.filter(user => user.includes(prompt))).toHaveLength(2);
    expect(transport.unexpected).toEqual([]);

    // Restart: the scheduler boots, nothing re-fires, and run history reopens the second root in Scheduled scope.
    live = await packaged.restart();
    await waitForSignedIn(live);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await openSchedules(live);
    await live.waitForTimeout(5_000);
    expect(await api.json<Run[]>(`/agent-schedules/${id}/runs`), 'restart must not replay a run').toHaveLength(2);
    expect(localRows('SELECT id FROM agent_sessions WHERE scheduled_task_id=? ORDER BY id', id).map(row => row.id)).toEqual([...roots].sort());
    const second = ordered[1];
    await live.getByTestId(`schedule-${id}`).click();
    await live.getByTestId(`schedule-run-${second.id}`).click();
    await expect(live).toHaveURL(new RegExp(`sessionId=${second.rootSessionId}`));
    for (const pass of ['opened from run history after restart', 'after reload']) {
      if (pass === 'after reload') await live.reload();
      await expect(live.getByTestId('scope-scheduled'), pass).toHaveAttribute('aria-selected', 'true');
      await expandRailGroup(live);
      await expect(live.getByTestId(`session-${second.rootSessionId}`), pass).toHaveAttribute('aria-current', 'true');
      await expect(live.getByTestId(`session-${roots[0]}`), `${pass}: the first run is its own row`).toBeVisible();
      await expect(live.getByTestId('transcript').getByText(replies[1], { exact: true }), pass).toBeVisible({ timeout: 20_000 });
      await expect(live.getByTestId('transcript').getByText(replies[0], { exact: true }), `${pass}: no other run's answer`).toHaveCount(0);
    }
    expect(transport.turnLog.filter(user => user.includes(prompt)), 'restart sends no provider turn').toHaveLength(2);
  } catch (error) {
    primary = error;
  } finally {
    const errors: string[] = [];
    // After packaged.restart() the test-scoped `page` is closed: restore the rail on the live page.
    if (railBefore !== undefined) try {
      await live.evaluate(({ key, value }) => { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); },
        { key: RAIL_GROUPS_KEY, value: railBefore });
    } catch (error) { errors.push(`rail: ${String(error)}`); }
    try { await live.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(String(error)); }
    if (api) {
      const owned = () => localRows('SELECT id,created_by_user_id,last_run_status,enabled FROM agent_scheduled_tasks WHERE name=? AND prompt=?', name, prompt);
      try {
        const rows = owned();
        if (rows.length > 1) throw new Error('multiple exact-nonce schedules; retaining fixture');
        if (rows[0]) {
          if (rows[0].created_by_user_id !== manifest.ownerUserId) throw new Error('schedule owner differs');
          // Stop it first so no tick can fire while its roots are removed.
          if (rows[0].enabled) {
            const stopped = await api.fetch(`/agent-schedules/${rows[0].id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
            if (stopped.status !== 200) throw new Error(`schedule disable returned ${stopped.status}`);
          }
          await expect.poll(() => owned()[0]?.last_run_status, { timeout: 60_000, message: 'no owned run may still be active' }).not.toBe('running');
          for (const row of localRows('SELECT id,owner_user_id,category,profile_id FROM agent_sessions WHERE scheduled_task_id=?', rows[0].id)) {
            if (row.owner_user_id !== manifest.ownerUserId || row.category !== 'scheduled' || row.profile_id !== profileId) throw new Error('root ownership differs; retaining fixture');
            const removed = await api.fetch(`/agent-sessions/${row.id}/hard`, { method: 'DELETE' });
            if (removed.status !== 204) throw new Error(`root hard-delete returned ${removed.status}`);
          }
          const deleted = await api.fetch(`/agent-schedules/${rows[0].id}`, { method: 'DELETE' });
          if (deleted.status !== 204) throw new Error(`schedule delete returned ${deleted.status}`);
        }
      } catch (error) { errors.push(`schedule: ${String(error)}`); }
      try { await deleteOwnedProfile(api, profileId, profileLabel, profiles); await refreshEngine(api); } catch (error) { errors.push(`profile: ${String(error)}`); }
    }
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); } }
    if (primary !== undefined) throw primary;
    expect(errors, 'strict nonce-owned schedule cleanup').toEqual([]);
  }
});
