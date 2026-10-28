// A UI-armed Once left to the REAL packaged scheduler tick, answered by the in-worker loopback transport (no model
// call): its first due run fails, which must leave the inspector's timing warning; a UI Edit to a new due minute
// repairs it; the repaired run completes and the completed (consumed) Once must not warn.
import { randomUUID } from 'node:crypto';
import { ObservedApi, expect, expectOwnedScheduledRunFailure, test } from './feature-test';
import { completedAssistants, engineMessages, requireDisposableFixture, textOf } from './helpers/w2-sessions-fixture';
import { W3ScriptedTransport } from './helpers/w3-sessions-transport';
import {
  TIMING_WARNING, armOnceInEditor, cleanupOwnedOnce, createScriptedOnce, dueMinute, openSchedules, waitForTerminalRuns,
  type OwnedOnce, type Schedule,
} from './helpers/w5-schedules-fixture';

test('[AI GAP:agent-schedules-crud-and-manual-run] a Once whose due run failed shows the timing warning, a UI Edit to a new due minute repairs it, and the repaired Once completes on its natural tick without a warning, across reloads @tier:no-model', async ({ page }) => {
  // Regression caught: a failed Once treated as consumed (warning hidden, a broken schedule looks fine), a warning
  // that survives a valid repair (stale state or no nextRunAt recompute), a repaired Once that never fires or fires
  // twice, a completed Once that still warns that its timing needs editing (the original false warning), or a
  // completed Once whose progress still shows the earlier run's error.
  test.setTimeout(600_000);
  const manifest = requireDisposableFixture();
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE disables the scheduler').not.toBe('1');
  const n = randomUUID().slice(0, 8);
  const owned: OwnedOnce = { name: `[smoke] w5repair${n} once`, prompt: `[smoke] w5repair${n} once prompt`,
    profileId: `smoke-w2-w5-repair-${n}`, profileLabel: `[smoke] w5repair${n} profile` };
  const reply = `W5-REPAIR-OK-${n}`;
  const profiles = new Set<string>();
  let api: ObservedApi | undefined;
  let transport: W3ScriptedTransport | undefined;
  let primary: unknown;
  try {
    api = await openSchedules(page);
    transport = new W3ScriptedTransport(api);
    await transport.start(`[smoke] w5repair${n}`);
    const id = (await createScriptedOnce(page, api, transport, owned, profiles)).id;
    // The first request for this prompt is rejected (400, not retried); the next one is answered.
    const step = transport.script(owned.prompt, reply, { failures: [400] });
    const warning = page.getByTestId('schedule-timing-warning');
    const progress = page.getByTestId('schedule-progress');

    // Arm the first due minute from the real editor.
    const firstDue = dueMinute();
    await armOnceInEditor(page, id, firstDue);
    await expect(warning, 'an armed Once has a next run').toHaveCount(0);
    const [failed] = await waitForTerminalRuns(api, id, 1, Date.parse(firstDue) - Date.now() + 150_000, () => transport!.diagnostics());
    expect(failed).toMatchObject({ taskId: id, status: 'error', error: expect.stringMatching(/^\[[a-z_]+\] \S/), rootSessionId: expect.any(String) });
    expectOwnedScheduledRunFailure(owned.name, failed.error!);
    expect(Date.parse(failed.startedAt), 'the failed run fired at its natural due minute').toBeGreaterThanOrEqual(Date.parse(firstDue));
    expect(step.failedWith).toEqual([400]);
    expect(step.served).toBe(0);
    const warned = await api.json<Schedule>(`/agent-schedules/${id}`);
    expect(warned, 'a failed Once stays enabled with no next run: the warned state').toMatchObject({ enabled: true, scheduleType: 'once',
      runAt: firstDue, nextRunAt: null, lastRunStatus: 'error', lastError: failed.error });

    // Warned: the inspector tells the user to edit its timing, and a reload keeps it.
    for (const pass of ['after the failed run', 'after reload']) {
      await page.reload();
      await page.getByTestId(`schedule-${id}`).click();
      await expect(warning, `${pass}: a failed Once must warn`).toHaveText(TIMING_WARNING);
      await expect(progress, pass).toHaveText(`Run error · ${failed.error}`);
    }

    // Repair through the same real editor: a new due minute.
    const secondDue = dueMinute();
    expect(Date.parse(secondDue)).toBeGreaterThan(Date.parse(firstDue));
    await armOnceInEditor(page, id, secondDue);
    await expect(warning, 'the repair clears the warning at once').toHaveCount(0);
    await page.reload();
    await page.getByTestId(`schedule-${id}`).click();
    await expect(page.getByTestId('schedule-run-context')).toBeVisible();
    await expect(warning, 'the repair persists across reload').toHaveCount(0);
    expect(await api.json<Schedule>(`/agent-schedules/${id}`)).toMatchObject({ enabled: true, runAt: secondDue, nextRunAt: secondDue });

    // The repaired Once fires once on its own tick and completes: consumed, not warned.
    const runs = await waitForTerminalRuns(api, id, 2, Date.parse(secondDue) - Date.now() + 150_000, () => transport!.diagnostics());
    const repaired = runs[1];
    expect(repaired).toMatchObject({ taskId: id, status: 'completed_no_op', error: null, rootSessionId: expect.any(String) });
    expect(Date.parse(repaired.startedAt), 'the repaired run fired at its new due minute').toBeGreaterThanOrEqual(Date.parse(secondDue));
    expect(repaired.rootSessionId, 'the repaired run has its own root').not.toBe(failed.rootSessionId);
    expect(step.served).toBe(1);
    const root = (await api.json<{ session: { sdkSessionId: string; cwd: string; scheduledTaskId: string } }>(`/agent-sessions/${repaired.rootSessionId}`)).session;
    expect(root.scheduledTaskId).toBe(id);
    expect(completedAssistants(await engineMessages(root.sdkSessionId, root.cwd)).map(message => textOf(message).trim())).toEqual([reply]);
    const completed = await api.json<Schedule>(`/agent-schedules/${id}`);
    expect(completed).toMatchObject({ enabled: true, runAt: secondDue, nextRunAt: null, lastRunStatus: 'completed_no_op', lastError: null });
    expect(Date.parse(completed.lastRunAt ?? ''), 'consumed at or after its due minute').toBeGreaterThanOrEqual(Date.parse(secondDue));
    for (const pass of ['after the repaired run', 'after reload']) {
      await page.reload();
      await page.getByTestId(`schedule-${id}`).click();
      await expect(page.getByTestId(`schedule-run-${repaired.id}`), pass).toContainText('completed_no_op');
      await expect(page.getByTestId(`schedule-run-${failed.id}`), `${pass}: the failed run stays in history`).toContainText(`error · ${failed.error}`);
      await expect(progress, `${pass}: no stale error`).toHaveText('Run completed_no_op');
      await expect(warning, `${pass}: a completed Once must not warn`).toHaveCount(0);
    }
    // No third run: a consumed Once stays consumed.
    await page.waitForTimeout(65_000);
    expect(await api.json<unknown[]>(`/agent-schedules/${id}/runs`), 'a consumed Once never re-fires').toHaveLength(2);
    expect(transport.turnLog.filter(user => user.includes(owned.prompt)), 'one rejected and one answered provider turn').toHaveLength(2);
    expect(transport.unexpected).toEqual([]);
  } catch (error) {
    primary = error;
  } finally {
    const errors: string[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(String(error)); }
    if (api) errors.push(...await cleanupOwnedOnce(api, manifest, owned, profiles));
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); } }
    if (primary !== undefined) throw primary;
    expect(errors, 'strict nonce-owned schedule cleanup').toEqual([]);
  }
});
