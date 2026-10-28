// Shared plumbing for the packaged-w5-schedules-* specs: a nonce Once schedule created through the real Tasks editor,
// bound to a nonce scripted profile (W3ScriptedTransport, no model call), and an ownership-checked cleanup.
import type { Page } from '@playwright/test';
import { API, ObservedApi, assertResponse, expect, localRows, responseFor } from '../feature-test';
import { createOwnedProfile, deleteOwnedProfile, openFixtureDb, refreshEngine, requireDisposableFixture, scriptedProfileFields } from './w2-sessions-fixture';
import type { W3ScriptedTransport } from './w3-sessions-transport';

export type Schedule = { id: string; name: string; prompt: string; enabled: boolean; scheduleType: string; runAt: string | null;
  nextRunAt: string | null; lastRunAt: string | null; lastRunStatus: string | null; lastError: string | null;
  createdByUserId: number | null; agentConfigId: string | null; modelProvider: string | null; modelId: string | null };
export type Run = { id: string; taskId: string; status: string; startedAt: string; endedAt: string | null; error: string | null;
  rootSessionId: string | null };
type Manifest = ReturnType<typeof requireDisposableFixture>;
export type OwnedOnce = { name: string; prompt: string; profileId: string; profileLabel: string };

export const TIMING_WARNING = 'This schedule is enabled, but no next run is scheduled. Edit its timing before relying on it.';

/** Open the real Tasks tool and return the bearer the UI's own schedule catalog request used. */
export async function openSchedules(page: Page): Promise<ObservedApi> {
  const pending = responseFor(page, 'GET', '/agent-schedules');
  await page.goto('rhythm://app/index.html#/tools/tasks');
  await page.reload();
  const response = await pending;
  await assertResponse(response, 'GET', '/agent-schedules', 200);
  expect(new URL(response.url()).origin, 'schedules are owned by the local API, never a hosted origin').toBe(API);
  return ObservedApi.from(response);
}

/** A whole minute 65–125 s ahead: always a future, minute-granular due time with room to arm it. */
export const dueMinute = () => new Date(Math.ceil((Date.now() + 65_000) / 60_000) * 60_000).toISOString();

/** The nonce profile (tools denied) answered only by the scripted transport, then a disabled UI-created Once bound to it. */
export async function createScriptedOnce(page: Page, api: ObservedApi, transport: W3ScriptedTransport, owned: OwnedOnce,
  profiles: Set<string>): Promise<Schedule> {
  const manifest = requireDisposableFixture();
  await createOwnedProfile(api, { id: owned.profileId, label: owned.profileLabel, schedulable: true, sessionSelectable: false,
    ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
  await refreshEngine(api);
  await page.getByTestId('schedule-new').click();
  const editor = page.getByTestId('schedule-editor');
  await editor.getByLabel('Name', { exact: true }).fill(owned.name);
  await editor.getByLabel('Schedule Type').selectOption('once');
  await editor.getByLabel('Instructions / Prompt').fill(owned.prompt);
  await editor.getByLabel('Enabled', { exact: true }).uncheck();
  const pending = responseFor(page, 'POST', '/agent-schedules');
  await editor.getByTestId('schedule-save').click();
  const response = await pending;
  await assertResponse(response, 'POST', '/agent-schedules', 201);
  const row = await response.json() as Schedule;
  expect(row).toMatchObject({ name: owned.name, prompt: owned.prompt, enabled: false, scheduleType: 'once', runAt: null, nextRunAt: null,
    createdByUserId: manifest.ownerUserId, lastRunStatus: null });
  const scripted = { modelProvider: transport.providerId, modelId: transport.modelId };
  const bound = await api.fetch(`/agent-schedules/${row.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agentConfigId: owned.profileId, agentKind: owned.profileId, ...scripted }) });
  expect(bound.status).toBe(200);
  expect(await bound.json()).toMatchObject({ id: row.id, enabled: false, agentConfigId: owned.profileId, ...scripted, nextRunAt: null });
  return row;
}

/** Edit the selected Once through the real editor: a browser-local due minute, Enabled on. */
export async function armOnceInEditor(page: Page, id: string, runAt: string): Promise<Schedule> {
  const local = await page.evaluate(value => {
    const date = new Date(value);
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }, runAt);
  expect(await page.evaluate(value => new Date(value).toISOString(), local), 'the local form value encodes the exact due minute').toBe(runAt);
  await page.getByTestId(`schedule-${id}`).click();
  await page.getByTestId('schedule-edit').click();
  const editor = page.getByTestId('schedule-editor');
  await editor.getByLabel("Run at (this Mac's local time)").fill(local);
  await editor.getByLabel('Enabled', { exact: true }).check();
  expect(Date.parse(runAt) - Date.now(), 'UNVERIFIED: too little time left to arm the due minute').toBeGreaterThanOrEqual(30_000);
  const pending = responseFor(page, 'PATCH', `/agent-schedules/${id}`);
  await editor.getByTestId('schedule-save').click();
  const response = await pending;
  await assertResponse(response, 'PATCH', `/agent-schedules/${id}`, 200);
  expect(response.request().postDataJSON()).toMatchObject({ runAt, enabled: true });
  const saved = await response.json() as Schedule;
  expect(saved).toMatchObject({ id, enabled: true, scheduleType: 'once', runAt, nextRunAt: runAt });
  return saved;
}

/** Poll until `count` runs are terminal and the task is no longer queued/running. */
export async function waitForTerminalRuns(api: ObservedApi, id: string, count: number, timeout: number, diagnostics: () => string) {
  let runs: Run[] = [];
  await expect.poll(async () => {
    runs = await api.json<Run[]>(`/agent-schedules/${id}/runs`);
    const task = await api.json<Schedule>(`/agent-schedules/${id}`);
    return runs.length >= count && runs.every(run => run.endedAt && !['queued', 'running'].includes(run.status))
      && !['queued', 'running'].includes(task.lastRunStatus ?? '') ? runs.length : -1;
  }, { timeout, intervals: [1_000], message: `UNVERIFIED unless ${count} terminal run(s) are observed; a held wake gate `
    + `(pmset UserIsActive=0) or engine deferral keeps a due run waiting (${diagnostics()})` }).toBe(count);
  return [...runs].sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
}

/** Exact-nonce cleanup: stop, remove its scheduled roots, the schedule, its failure notices, then the profile. */
export async function cleanupOwnedOnce(api: ObservedApi, manifest: Manifest, owned: OwnedOnce, profiles: Set<string>): Promise<string[]> {
  const errors: string[] = [];
  const rows = () => localRows('SELECT id,created_by_user_id,last_run_status,enabled FROM agent_scheduled_tasks WHERE name=? AND prompt=?', owned.name, owned.prompt);
  try {
    const found = rows();
    if (found.length > 1) throw new Error('multiple exact-nonce schedules; retaining fixture');
    if (found[0]) {
      if (found[0].created_by_user_id !== manifest.ownerUserId) throw new Error('schedule owner differs');
      if (found[0].enabled) {
        const stopped = await api.fetch(`/agent-schedules/${found[0].id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false }) });
        if (stopped.status !== 200) throw new Error(`schedule disable returned ${stopped.status}`);
      }
      await expect.poll(() => rows()[0]?.last_run_status, { timeout: 60_000, message: 'no owned run may still be active' }).not.toBe('running');
      const scheduled = localRows('SELECT id,owner_user_id,category,profile_id,parent_session_id FROM agent_sessions WHERE scheduled_task_id=?', found[0].id);
      const roots = new Set(scheduled.filter(row => row.parent_session_id === null && row.profile_id === owned.profileId).map(row => String(row.id)));
      // A task-spawned child inherits its root's scheduled_task_id (not its profile): delete children before their root.
      for (const row of [...scheduled].sort((left, right) => Number(left.parent_session_id === null) - Number(right.parent_session_id === null))) {
        const ownedRow = row.parent_session_id === null ? roots.has(String(row.id)) : roots.has(String(row.parent_session_id));
        if (row.owner_user_id !== manifest.ownerUserId || row.category !== 'scheduled' || !ownedRow) {
          throw new Error('root ownership differs; retaining fixture');
        }
        const removed = await api.fetch(`/agent-sessions/${row.id}/hard`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`root hard-delete returned ${removed.status}`);
      }
      const deleted = await api.fetch(`/agent-schedules/${found[0].id}`, { method: 'DELETE' });
      if (deleted.status !== 204) throw new Error(`schedule delete returned ${deleted.status}`);
    }
  } catch (error) { errors.push(`schedule: ${String(error)}`); }
  try {
    // The scheduler's infra-failure notice carries this nonce's exact task name; nothing else may match it.
    const db = openFixtureDb(manifest.dbPath);
    try { db.prepare('DELETE FROM agent_notifications WHERE title=?').run(`Scheduled task failed: ${owned.name}`); } finally { db.close(); }
  } catch (error) { errors.push(`notification: ${String(error)}`); }
  try { await deleteOwnedProfile(api, owned.profileId, owned.profileLabel, profiles); await refreshEngine(api); }
  catch (error) { errors.push(`profile: ${String(error)}`); }
  return errors;
}
