import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ENGINE, assertResponse, localRows, reloadJsonFor, responseFor } from './feature-test';
import { armNoToolsLunaProfile, manifestPathOrNull, privateActor, requireLoan, restoreProfile, sleep,
  type Profile } from './helpers/w2-schedules-fixture';

type Schedule = { id: string; name: string; prompt: string; enabled: boolean; scheduleType: string;
  scheduledTime: string | null; timezone: string; nextRunAt: string | null; agentConfigId: string | null;
  createdByUserId: number | null; lastRunAt: string | null; lastRunStatus: string | null; lastError: string | null };
type Run = { id: string; taskId: string; status: string; rootSessionId: string | null;
  startedAt: string; endedAt: string | null; error: string | null };
type EngineMessage = { info: { role: string; sessionID: string; providerID?: string; modelID?: string;
  time?: { completed?: number }; error?: unknown }; parts: Array<{ type: string; text?: string }> };
type Root = { session: { id: string; cwd: string; sdkSessionId: string | null; scheduledTaskId: string; profileId: string } };

const title = '[AI GAP:agent-schedules-crud-and-manual-run] UI Trigger now runs exactly one attempt per accepted request, dedupes while queued, retries after terminal, and keeps the daily recurrence slot @tier:paid-model';

if (!manifestPathOrNull() || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: exact private fixture and RHYTHM_FEATURE_MODEL=1 are required'); });
} else test(title, async ({ page }) => {
  // Bugs caught: Trigger now that only flips a flag without a real run; a second click (or a
  // replayed POST) while queued creating a second run; a manual run that consumes, re-anchors to
  // "now", or never clears the queued slot of a recurring schedule (a re-fire loop); a disabled
  // schedule's manual run silently enabling recurrence; a run history row with no linked root.
  test.setTimeout(480_000);
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE=1 disables the scheduler').not.toBe('1');
  const { manifest, api } = await privateActor();
  const loan = requireLoan(manifest, 330_000);
  const app = realpathSync(process.env.RHYTHM_PACKAGED_APP ?? '');
  const apiCwd = path.join(app, 'Contents/Resources/api_server');
  const arithmetic = 'Compute the arithmetic in the user prompt mentally. Do not use tools, read files, or access external data. Reply with digits only.';
  const nonce = randomUUID();
  const name = `[smoke] trigger-now ${nonce}`;
  const prompt = `[smoke] trigger-now ${nonce}: Compute 12 + 7. Reply only with digits. No tools are needed.`;
  const owned = () => localRows(`SELECT id,name,prompt,enabled,created_by_user_id,last_run_status
    FROM agent_scheduled_tasks WHERE name=?`, name);
  const triggerRequests: string[] = [];
  const onRequest = (request: import('@playwright/test').Request) => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname.endsWith('/trigger-now')) triggerRequests.push(url.origin);
  };
  let profileBefore: Profile | undefined;
  let created: Schedule | undefined;
  let primaryError: unknown;
  const cleanupErrors: string[] = [];
  page.on('request', onRequest);
  try {
    expect(owned(), 'fresh nonce owns no prior rows').toEqual([]);
    profileBefore = await armNoToolsLunaProfile(api, manifest, 'coding-agent', arithmetic, apiCwd);

    // A disabled DAILY schedule whose natural slot is ~6h away: only Trigger now can run it.
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
    await page.goto('rhythm://app/index.html#/tools/tasks');
    await expect(page.getByTestId('schedule-new')).toBeVisible();
    const slot = await page.evaluate(() => {
      const at = new Date(Date.now() + 6 * 3_600_000);
      return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    });
    await page.getByTestId('schedule-new').click();
    const editor = page.getByTestId('schedule-editor');
    await editor.getByLabel('Name', { exact: true }).fill(name);
    await editor.getByLabel('Schedule Type').selectOption('daily');
    await editor.getByLabel('Instructions / Prompt').fill(prompt);
    await editor.getByLabel('Time', { exact: true }).fill(slot);
    await editor.getByLabel('Enabled', { exact: true }).uncheck();
    const createdPending = responseFor(page, 'POST', '/agent-schedules');
    await editor.getByTestId('schedule-save').click();
    const createdResponse = await createdPending;
    await assertResponse(createdResponse, 'POST', '/agent-schedules', 201);
    expect(new URL(createdResponse.url()).origin, 'schedules are owned by the local API, never a hosted origin').toBe(API);
    created = await createdResponse.json() as Schedule;
    expect(created).toMatchObject({ name, prompt, enabled: false, scheduleType: 'daily', scheduledTime: slot,
      createdByUserId: manifest.ownerUserId, lastRunStatus: null });
    const recurrenceSlot = created.nextRunAt;
    expect(Date.parse(recurrenceSlot ?? ''), 'a daily schedule computes its next natural slot').toBeGreaterThan(Date.now() + 5 * 3_600_000);
    const bound = await api.fetch(`/agent-schedules/${created.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentConfigId: 'coding-agent', agentKind: 'coding-agent', modelProvider: 'openai', modelId: 'gpt-6-luna' }) });
    expect(bound.status).toBe(200);
    expect(await bound.json()).toMatchObject({ id: created.id, enabled: false, agentConfigId: 'coding-agent', nextRunAt: recurrenceSlot });
    expect(await api.json<Run[]>(`/agent-schedules/${created.id}/runs`)).toEqual([]);

    const runsFor = () => api.json<Run[]>(`/agent-schedules/${created!.id}/runs`);
    const waitTerminal = async (count: number) => {
      const deadline = Math.min(Date.now() + 150_000, loan.stopAt - 20_000);
      let runs: Run[] = [];
      let task: Schedule | undefined;
      while (Date.now() < deadline) {
        runs = await runsFor();
        task = await api.json<Schedule>(`/agent-schedules/${created!.id}`);
        if (runs.length >= count && runs.every(run => run.endedAt) && !['queued', 'running'].includes(task.lastRunStatus ?? '')) break;
        await sleep(1_000);
      }
      expect(runs.length, `UNVERIFIED unless run ${count} is observed (still ${task?.lastRunStatus}: a held wake gate `
        + '(pmset UserIsActive=0) or engine deferral keeps a queued run waiting)').toBe(count);
      return { runs, task: task! };
    };
    const readAnswer = async (run: Run) => {
      expect(run.rootSessionId, 'every run history row links its real root session').toBeTruthy();
      const root = await api.json<Root>(`/agent-sessions/${run.rootSessionId}`);
      expect(root.session).toMatchObject({ scheduledTaskId: created!.id, profileId: 'coding-agent', cwd: apiCwd });
      let answer = '';
      for (const deadline = Date.now() + 30_000; Date.now() < deadline && !answer; await sleep(1_000)) {
        const sdk = await fetch(`${ENGINE}/session/${encodeURIComponent(root.session.sdkSessionId ?? '')}/message?${new URLSearchParams({ directory: root.session.cwd })}`,
          { signal: AbortSignal.timeout(20_000) });
        if (!sdk.ok) continue;
        const messages = await sdk.json() as EngineMessage[];
        const done = messages.find(message => message.info.role === 'assistant' && message.info.time?.completed && !message.info.error);
        expect(messages.flatMap(message => message.parts).filter(part => part.type === 'tool'), 'no tools in a manual run').toEqual([]);
        if (done) {
          expect(done.info).toMatchObject({ providerID: 'openai', modelID: 'gpt-6-luna' });
          answer = done.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('').trim();
        }
      }
      return answer;
    };

    // First Trigger now from the real inspector.
    await page.getByTestId(`schedule-${created.id}`).click();
    await expect(page.getByTestId('schedule-run-context')).toBeVisible();
    const firstPending = responseFor(page, 'POST', `/agent-schedules/${created.id}/trigger-now`);
    expect(loan.stopAt - Date.now(), 'UNVERIFIED: loan too short before the first trigger').toBeGreaterThan(240_000);
    await page.getByTestId('schedule-trigger').click();
    const first = await firstPending;
    await assertResponse(first, 'POST', `/agent-schedules/${created.id}/trigger-now`, 200);
    const queued = await first.json() as Schedule;
    expect(queued).toMatchObject({ id: created.id, enabled: false, lastRunStatus: 'queued', lastError: null });
    expect(Date.parse(queued.nextRunAt ?? ''), 'trigger-now makes the task due now').toBeLessThanOrEqual(Date.now());
    // Dedupe: a replayed request while queued/running must not re-queue or add a run.
    const replay = await api.fetch(`/agent-schedules/${created.id}/trigger-now`, { method: 'POST' });
    expect(replay.status).toBe(200);
    const replayed = await replay.json() as Schedule;
    expect(['queued', 'running']).toContain(replayed.lastRunStatus);
    if (replayed.lastRunStatus === 'queued') expect(replayed.nextRunAt, 'a replay keeps the original queue slot').toBe(queued.nextRunAt);
    await expect(page.getByTestId('schedule-trigger'), 'the inspector blocks a second click while work is in flight')
      .toHaveAttribute('aria-disabled', 'true');

    const firstDone = await waitTerminal(1);
    expect(firstDone.runs[0]).toMatchObject({ taskId: created.id, status: 'completed_no_op', error: null });
    expect(Date.parse(firstDone.runs[0].startedAt)).toBeGreaterThanOrEqual(Date.parse(queued.nextRunAt!));
    expect(await readAnswer(firstDone.runs[0]), 'the manual run actually executed the schedule prompt').toBe('19');
    expect(firstDone.task, 'a manual run neither enables recurrence nor consumes/re-anchors the daily slot').toMatchObject({
      enabled: false, lastRunStatus: 'completed_no_op', nextRunAt: recurrenceSlot });

    // UI agrees after a fresh document: run row, status and progress line.
    const catalog = await reloadJsonFor<Schedule[]>(page, '/agent-schedules');
    expect(catalog.body.find(row => row.id === created!.id)).toMatchObject({ lastRunStatus: 'completed_no_op', nextRunAt: recurrenceSlot });
    await page.getByTestId(`schedule-${created.id}`).click();
    await expect(page.getByTestId(`schedule-run-${firstDone.runs[0].id}`)).toContainText('completed_no_op');
    await expect(page.getByTestId('schedule-progress')).toHaveText('Run completed_no_op');
    await expect(page.getByTestId('schedule-trigger')).toHaveAttribute('aria-disabled', 'false');

    // Retry after terminal: one more accepted click is exactly one more run.
    expect(loan.stopAt - Date.now(), 'UNVERIFIED: loan too short before the retry').toBeGreaterThan(120_000);
    const secondPending = responseFor(page, 'POST', `/agent-schedules/${created.id}/trigger-now`);
    await page.getByTestId('schedule-trigger').click();
    const second = await secondPending;
    await assertResponse(second, 'POST', `/agent-schedules/${created.id}/trigger-now`, 200);
    expect(await second.json()).toMatchObject({ lastRunStatus: 'queued' });
    const secondDone = await waitTerminal(2);
    const retry = secondDone.runs.find(run => run.id !== firstDone.runs[0].id)!;
    expect(retry).toMatchObject({ status: 'completed_no_op' });
    expect(retry.rootSessionId).not.toBe(firstDone.runs[0].rootSessionId);
    expect(await readAnswer(retry)).toBe('19');
    expect(secondDone.task).toMatchObject({ enabled: false, lastRunStatus: 'completed_no_op', nextRunAt: recurrenceSlot });

    // One full scheduler tick later nothing re-fires: the queued state was cleared, not left due.
    const tickEnd = Math.ceil(Date.now() / 60_000) * 60_000 + 5_000;
    await sleep(Math.max(0, Math.min(tickEnd, loan.stopAt - 10_000) - Date.now()));
    expect((await runsFor()).map(run => run.id).sort()).toEqual(secondDone.runs.map(run => run.id).sort());
    expect(localRows('SELECT id FROM agent_sessions WHERE scheduled_task_id=?', created.id)).toHaveLength(2);
    expect(triggerRequests, 'the UI issued exactly the two accepted triggers, both to the local owner').toEqual([API, API]);
  } catch (error) { primaryError = error; }
  finally {
    page.off('request', onRequest);
    try {
      const rows = owned();
      if (rows.length > 1) throw new Error('multiple exact-nonce schedules; retaining fixture');
      const row = rows[0];
      if (row) {
        if (created && row.id !== created.id) throw new Error('acknowledgement and local row disagree; retaining fixture');
        if (row.created_by_user_id !== manifest.ownerUserId || row.prompt !== prompt) throw new Error('ownership changed; retaining fixture');
        if (row.enabled) throw new Error('nonce schedule became enabled; retaining fixture');
        // A run can still be finishing after a primary failure; wait it out rather than orphan a root.
        for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(1_000)) {
          const current = await api.json<Schedule>(`/agent-schedules/${row.id}`);
          if (!['queued', 'running'].includes(current.lastRunStatus ?? '')) break;
        }
        const runs = await api.json<Run[]>(`/agent-schedules/${row.id}/runs`);
        const roots = localRows('SELECT id,scheduled_task_id,owner_user_id,category,profile_id FROM agent_sessions WHERE scheduled_task_id=?', row.id);
        for (const root of roots) {
          if (root.owner_user_id !== manifest.ownerUserId || root.category !== 'scheduled' || root.profile_id !== 'coding-agent'
            || !runs.some(run => run.rootSessionId === root.id)) throw new Error(`root ${String(root.id)} is not this schedule's run; retaining fixture`);
          const removed = await api.fetch(`/agent-sessions/${String(root.id)}/hard`, { method: 'DELETE' });
          if (removed.status !== 204) throw new Error(`root hard-delete returned ${removed.status}`);
        }
        const deleted = await api.fetch(`/agent-schedules/${row.id}`, { method: 'DELETE' });
        if (deleted.status !== 204) throw new Error(`schedule delete returned ${deleted.status}`);
        if (owned().length || localRows('SELECT id FROM agent_sessions WHERE scheduled_task_id=?', row.id).length)
          throw new Error('nonce schedule or roots remain');
      }
    } catch (error) { cleanupErrors.push(`schedule: ${String(error)}`); }
    try { if (profileBefore) await restoreProfile(api, profileBefore); } catch (error) { cleanupErrors.push(`profile: ${String(error)}`); }
  }
  if (primaryError !== undefined) throw primaryError;
  expect(cleanupErrors, 'strict nonce-owned cleanup').toEqual([]);
});
