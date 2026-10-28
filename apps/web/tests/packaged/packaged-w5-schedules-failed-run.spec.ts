// A scheduler run whose provider fails, answered by the in-worker loopback transport (no model call): the REAL
// packaged scheduler, AgentRunner, engine and renderer record and show the failed run; only the model wire is scripted.
import { randomUUID } from 'node:crypto';
import { ObservedApi, assertResponse, expect, expectOwnedScheduledRunFailure, responseFor, test, type Row } from './feature-test';
import { completedAssistants, engineMessages, expandRailGroup, preserveRailGroups, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { W3ScriptedTransport } from './helpers/w3-sessions-transport';
import { cleanupOwnedOnce, createScriptedOnce, openSchedules, waitForTerminalRuns, type OwnedOnce, type Schedule } from './helpers/w5-schedules-fixture';

type SessionRow = Row & { cwd: string; sdkSessionId: string | null; category: string; scheduledTaskId: string | null; status: string;
  statusMessage: string | null; ownerUserId: number | null; profileId: string | null; parentSessionId: string | null };

test('[AI GAP:scheduled-run-visible-session] a scheduler run whose provider fails records one error run whose root opens in Scheduled scope showing that same failure, stays out of Chats, and keeps it across reload @tier:no-model', async ({ page }) => {
  // Regression caught: a failed scheduled run that records no run row or no root (nothing to open), a run row whose
  // root belongs to another run, a failed root filed under Chats or missing from Scheduled scope, a root whose
  // transcript hides the failure (no error alert) or shows a reply that never happened, a run/task status left
  // 'running'/'queued' or reported as success, a failed manual run that re-queues itself, or a 400 that is retried.
  test.setTimeout(420_000);
  const manifest = requireDisposableFixture();
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE disables the scheduler').not.toBe('1');
  const n = randomUUID().slice(0, 8);
  const owned: OwnedOnce = { name: `[smoke] w5fail${n} provider failure`, prompt: `[smoke] w5fail${n} scheduled prompt the provider rejects`,
    profileId: `smoke-w2-w5-fail-${n}`, profileLabel: `[smoke] w5fail${n} profile` };
  const neverServed = `W5-FAIL-NEVER-SERVED-${n}`;
  const profiles = new Set<string>();
  let api: ObservedApi | undefined;
  let transport: W3ScriptedTransport | undefined;
  let restoreRail: (() => Promise<void>) | undefined;
  let primary: unknown;
  try {
    api = await openSchedules(page);
    restoreRail = await preserveRailGroups(page);
    transport = new W3ScriptedTransport(api);
    await transport.start(`[smoke] w5fail${n}`);
    const schedule = await createScriptedOnce(page, api, transport, owned, profiles);
    const id = schedule.id;
    // Every attempt for this prompt is answered 400: a non-retryable provider failure. Never a reply.
    const step = transport.script(owned.prompt, neverServed, { failures: [400, 400, 400] });
    const failureText = `smoke scripted upstream failure 400 ${transport.nonce}`;

    await page.reload();
    await page.getByTestId(`schedule-${id}`).click();
    const trigger = responseFor(page, 'POST', `/agent-schedules/${id}/trigger-now`);
    await page.getByTestId('schedule-trigger').click();
    await assertResponse(await trigger, 'POST', `/agent-schedules/${id}/trigger-now`, 200);

    const [run] = await waitForTerminalRuns(api, id, 1, 150_000, () => transport!.diagnostics());
    // Bug: the failed attempt is reported as success/no-op, or carries no root to open.
    expect(run).toMatchObject({ taskId: id, status: 'error', error: expect.stringMatching(/^\[[a-z_]+\] \S/), rootSessionId: expect.any(String) });
    expectOwnedScheduledRunFailure(owned.name, run.error!);
    const rootId = run.rootSessionId!;
    expect(step.served, 'the provider never answered this run').toBe(0);
    expect(step.failedWith, `exactly one rejected attempt; a 400 is not retried (${transport.diagnostics()})`).toEqual([400]);
    expect(transport.unexpected).toEqual([]);
    // The task reports the same failure as its run, and a failed manual Once does not re-queue itself.
    expect(await api.json<Schedule>(`/agent-schedules/${id}`)).toMatchObject({ enabled: false, nextRunAt: null,
      lastRunStatus: 'error', lastError: run.error });

    // The run's root is the scheduled root of THIS task, failed with the provider's failure.
    let root: SessionRow | undefined;
    await expect.poll(async () => {
      root = (await api!.json<{ session: SessionRow }>(`/agent-sessions/${rootId}`)).session;
      return root.statusMessage ?? '';
    }, { timeout: 30_000, message: 'the failed root must carry the provider failure as its status message' }).toContain(failureText);
    expect(root).toMatchObject({ id: rootId, category: 'scheduled', scheduledTaskId: id, ownerUserId: manifest.ownerUserId,
      profileId: owned.profileId, parentSessionId: null, status: 'error' });
    const detail = await api.json<{ messages: Array<{ role: string; rawText: string; sdkMessageId: string | null;
      parts?: Array<{ type: string; text?: string }>; tokens?: { output?: number } | null }> }>(`/agent-sessions/${rootId}`);
    expect(detail.messages.filter(message => message.role === 'system' && message.rawText.includes(failureText)),
      'the failure is recorded once in the root transcript').toHaveLength(1);
    const engine = await engineMessages(root!.sdkSessionId!, root!.cwd);
    expect(completedAssistants(engine), 'the engine completed no assistant answer').toEqual([]);
    const failedAssistants = engine.filter(message => message.info.role === 'assistant' && Boolean(message.info.error)).map(message => message.info.id);
    expect(failedAssistants.length, 'the engine turn itself failed').toBeGreaterThan(0);
    // The bridge mirrors every engine message by its id (#1379), so the failed assistant message has an 'output' row;
    // the contract is that it is exactly that failed message and carries no reply: no text, no output tokens.
    expect(detail.messages.filter(message => message.role === 'output').map(message => ({ sdkMessageId: message.sdkMessageId,
      rawText: message.rawText, text: (message.parts ?? []).filter(part => part.type === 'text' && (part.text ?? '').trim()),
      outputTokens: message.tokens?.output ?? 0 })), 'a failed run has no output: only the empty mirror of the failed engine message')
      .toEqual(failedAssistants.map(sdkMessageId => ({ sdkMessageId, rawText: '', text: [], outputTokens: 0 })));

    // Scheduled scope lists exactly this root for this task; Chats never does.
    const listed = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=scheduled&scheduledTaskId=${id}&limit=10`);
    expect(listed.sessions.map(row => row.id)).toEqual([rootId]);
    const chats = await api.json<{ sessions: Array<{ id: string }> }>('/agent-sessions?scope=chats&includeArchived=true&limit=100');
    expect(chats.sessions.map(row => row.id), 'a failed scheduled root never appears in Chats').not.toContain(rootId);

    // UI: the task and its run row show the failure; opening the run lands on its root in Scheduled scope.
    await page.goto('rhythm://app/index.html#/tools/tasks');
    await page.reload();
    await page.getByTestId(`schedule-${id}`).click();
    await expect(page.getByTestId('schedule-progress')).toHaveText(`Run error · ${run.error}`);
    await expect(page.getByTestId(`schedule-run-${run.id}`)).toContainText(`error · ${run.error}`);
    await expect(page.getByTestId('schedule-timing-warning'), 'a disabled Once never warns about timing').toHaveCount(0);
    await page.getByTestId(`schedule-run-${run.id}`).click();
    await expect(page).toHaveURL(new RegExp(`sessionId=${rootId}`));
    for (const pass of ['opened from the failed run', 'after reload']) {
      if (pass === 'after reload') await page.reload();
      await expect(page.getByTestId('scope-scheduled'), pass).toHaveAttribute('aria-selected', 'true');
      await expandRailGroup(page);
      await expect(page.getByTestId(`session-${rootId}`), pass).toHaveAttribute('aria-current', 'true');
      const transcript = page.getByTestId('transcript');
      await expect(transcript.getByRole('alert').filter({ hasText: failureText }).first(), `${pass}: the failure is visible`).toBeVisible({ timeout: 20_000 });
      await expect(transcript.getByText(neverServed), `${pass}: no reply that never happened`).toHaveCount(0);
    }
    await page.getByTestId('scope-chats').click();
    if (await page.getByTestId('group-project-').count()) await expandRailGroup(page);
    await expect(page.getByTestId(`session-${rootId}`), 'the failed root is not a chat').toHaveCount(0);
    expect(await api.json<unknown[]>(`/agent-schedules/${id}/runs`), 'still exactly one run').toHaveLength(1);
  } catch (error) {
    primary = error;
  } finally {
    const errors: string[] = [];
    try { await restoreRail?.(); } catch (error) { errors.push(`rail: ${String(error)}`); }
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(String(error)); }
    if (api) errors.push(...await cleanupOwnedOnce(api, manifest, owned, profiles));
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); } }
    if (primary !== undefined) throw primary;
    expect(errors, 'strict nonce-owned schedule cleanup').toEqual([]);
  }
});
