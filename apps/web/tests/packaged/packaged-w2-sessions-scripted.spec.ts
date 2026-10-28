// Real engine turns against the in-worker loopback ScriptedSessionTransport: no model call, deterministic text.
// Self-sufficient: each case registers its own nonce provider through PUT /opencode/providers and removes it.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { API, ENGINE, OwnedRecords, assertResponse, expect, localRows, ObservedApi, responseFor, test, type Row } from './feature-test';
import {
  completedAssistants, createDisposableGitRepository, createOwnedProfile, deleteOwnedProfile, engineMessages,
  expandRailGroup, git, openSessionInspector, preserveRailGroups, refreshEngine, requireDisposableFixture, scriptedProfileFields, textOf,
} from './helpers/w2-sessions-fixture';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';

type SessionRow = Row & { cwd: string; projectId: string | null; sdkSessionId: string | null; parentSessionId: string | null;
  ownerUserId: number | null; permissionMode: string; category: string; scheduledTaskId: string | null; profileId: string | null;
  worktreeName: string | null; worktreePath: string | null; worktreeBranch: string | null; archivedAt: string | null };
type Schedule = { id: string; name: string; prompt: string; enabled: boolean; createdByUserId: number | null;
  agentConfigId: string | null; modelProvider: string | null; modelId: string | null; lastRunStatus: string | null };
type Run = { id: string; taskId: string; status: string; rootSessionId: string | null; endedAt: string | null; error: string | null };

async function readSession(api: ObservedApi, id: string): Promise<SessionRow> {
  return (await api.json<{ session: SessionRow }>(`/agent-sessions/${encodeURIComponent(id)}`)).session;
}

/** Wait for the real engine to finish one scripted reply in `directory`. */
async function scriptedAnswer(sdkSessionId: string, directory: string, reply: string) {
  await expect.poll(async () => completedAssistants(await engineMessages(sdkSessionId, directory)).some(message => textOf(message).trim() === reply),
    { timeout: 60_000, message: 'the real engine must complete the scripted turn' }).toBe(true);
  return completedAssistants(await engineMessages(sdkSessionId, directory)).find(message => textOf(message).trim() === reply)!;
}

/**
 * Give a delegating manager one real scripted turn through the prompt API. A session that never ran a turn stays
 * 'starting', and the completion service (correctly) never wakes a parent that may be about to start its first turn,
 * so a delegated child's completion would stay queued; a real manager delegates from its own turns and is idle after.
 */
async function primeManager(api: ObservedApi, transport: ScriptedSessionTransport, manager: SessionRow, prompt: string, reply: string) {
  transport.turn(prompt, reply, '', { hold: false });
  const prompted = await api.fetch(`/agent-sessions/${encodeURIComponent(manager.id)}/prompt`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
  expect(prompted.status, 'the manager turn must be accepted').toBe(202);
  await scriptedAnswer(manager.sdkSessionId!, manager.cwd, reply);
  await expect.poll(() => localRows('SELECT status FROM agent_sessions WHERE id=?', manager.id)[0]?.status,
    { timeout: 30_000, message: 'the manager must be idle after its own turn' }).toBe('idle');
}

/**
 * The prompt API audit is append-only by design (a trigger rejects DELETE), so the row this case created stays in the
 * disposable fixture DB, which is scrubbed after the run. Only assert the case's own row is there.
 */
function assertOwnPromptAudit(sessionId: string, prompt: string) {
  expect(localRows('SELECT prompt FROM agent_prompt_injections WHERE target_session_id=?', sessionId).map(row => row.prompt),
    'the prompt API audited this case\'s own manager prompt').toContain(prompt);
}

test('[AI GAP:async-delegation-worktree-isolation] [AI GAP:session-project-worktree-binding] a delegated child runs in its server-created worktree, keeps the project, and cannot be handed bypass over HTTP @tier:no-model', async ({ page }) => {
  // Regression caught (#1575/#1556): the engine ran an isolated child in the manager's checkout (path.cwd differs from the
  // persisted worktree), a delegated child lost its project and fell out of the project group, or a caller could ask the
  // HTTP/MCP delegate entry for a bypassPermissions child.
  test.setTimeout(480_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w2-delegation');
  let transport: ScriptedSessionTransport | undefined;
  const n = randomUUID().slice(0, 8);
  const managerId = `smoke-w2-mgr-${n}`;
  const targetId = `smoke-w2-tgt-${n}`;
  let api: ObservedApi | undefined;
  const profiles = new Set<string>();
  let primary: unknown;
  let repository: string | undefined;
  let projectId: string | undefined;
  let callerId: string | undefined;
  let managerPrompt: string | undefined;
  const children = new Map<'isolated' | 'shared', { id: string; sdkSessionId: string }>();
  try {
    await sessions.open();
    api = sessions.api!;
    repository = await createDisposableGitRepository(sessions.prefix);
    const originalHead = git(repository, 'rev-parse', 'HEAD');
    transport = new ScriptedSessionTransport(api);
    await transport.start(sessions.prefix);
    await createOwnedProfile(api, { id: managerId, label: `${sessions.prefix} manager`, isManager: true, sessionSelectable: true,
      allowedDelegatesJson: JSON.stringify([targetId]), ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
    await createOwnedProfile(api, { id: targetId, label: `${sessions.prefix} target`, sessionSelectable: false, schedulable: false,
      ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
    await refreshEngine(api);

    const projectResponse = await api.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: sessions.prefix, cwd: repository }) });
    expect(projectResponse.status).toBe(201);
    projectId = (await projectResponse.json() as { id: string }).id;

    const createdCaller = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: managerId, cwd: repository, projectId, name: `${sessions.prefix} manager`,
        modelMode: 'fixed', permissionMode: 'default' }) });
    expect(createdCaller.status, 'the manager session must start').toBe(201);
    const caller = await createdCaller.json() as SessionRow;
    sessions.remember(caller);
    callerId = caller.id;
    expect(caller).toMatchObject({ projectId, cwd: repository, ownerUserId: manifest.ownerUserId, permissionMode: 'default' });
    expect(caller.sdkSessionId, 'the manager must be attached to the real engine').toEqual(expect.any(String));
    managerPrompt = `${sessions.prefix} manager ready`;
    await primeManager(api, transport, caller, managerPrompt, `W2-READY-${n}`);
    for (const kind of ['isolated', 'shared'] as const) {
      const prompt = `${sessions.prefix} ${kind} child`;
      const reply = `W2-ACK-${kind}-${n}`;
      transport.turn(prompt, reply, '', { hold: false });
      // The completion wake quotes the child's result to the manager; it gets its own scripted answer.
      transport.turn(reply, `W2-WAKE-${kind}-${n}`, '', { hold: false });
      const dispatched = await api.fetch('/agent-delegation/delegate-async', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callerSessionId: caller.id, targetAgentConfigId: targetId, prompt,
          isolateWorktree: kind === 'isolated', ...(kind === 'isolated' ? { worktreeName: `w2-${n}` } : {}),
          // Not part of the HTTP/MCP contract: the server must ignore it rather than escalate the child.
          childPermissionMode: 'bypassPermissions' }) });
      expect(dispatched.status, `${kind} delegate-async dispatch`).toBe(202);
      const result = await dispatched.json() as { sessionId: string; sdkSessionId: string; status: string; targetAgentConfigId: string };
      expect(result).toMatchObject({ status: 'dispatched', targetAgentConfigId: targetId });
      children.set(kind, { id: result.sessionId, sdkSessionId: result.sdkSessionId });
      const child = await readSession(api, result.sessionId);
      expect(child).toMatchObject({ parentSessionId: caller.id, projectId, ownerUserId: manifest.ownerUserId, category: 'chat',
        sdkSessionId: result.sdkSessionId, permissionMode: 'default' });

      const directory = kind === 'isolated' ? child.worktreePath! : repository;
      if (kind === 'isolated') {
        expect(child.worktreePath, 'an isolated child must persist its server-created worktree').toEqual(expect.any(String));
        expect(child.worktreePath).not.toBe(repository);
        expect(child).toMatchObject({ cwd: child.worktreePath, worktreeName: expect.any(String), worktreeBranch: expect.any(String) });
        expect(git(repository, 'worktree', 'list', '--porcelain')).toContain(`worktree ${child.worktreePath}`);
        expect(git(child.worktreePath!, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(child.worktreeBranch);
        expect(git(child.worktreePath!, 'rev-parse', 'HEAD')).toBe(originalHead);
      } else {
        expect(child).toMatchObject({ cwd: repository, worktreePath: null, worktreeName: null, worktreeBranch: null });
      }
      // The engine itself reports where it ran the child: its session directory and the assistant's path.cwd.
      const engineSession = await fetch(`${ENGINE}/session/${encodeURIComponent(result.sdkSessionId)}?directory=${encodeURIComponent(directory)}`,
        { signal: AbortSignal.timeout(20_000) });
      expect(engineSession.status).toBe(200);
      expect(await engineSession.json()).toMatchObject({ id: result.sdkSessionId, parentID: caller.sdkSessionId, directory });
      const answer = await scriptedAnswer(result.sdkSessionId, directory, reply);
      expect(answer.info.path?.cwd, `${kind}: engine-reported child path.cwd`).toBe(directory);
      expect(answer.info).toMatchObject({ providerID: transport.providerId, modelID: transport.modelId });
      const users = (await engineMessages(result.sdkSessionId, directory)).filter(message => message.info.role === 'user');
      expect(users.map(textOf).some(text => text.includes(prompt)), `${kind}: the child transcript holds the delegated prompt`).toBe(true);
      expect(transport.turnLog.some(user => user.includes(prompt)), `the child turn must reach the deterministic receiver, never a model: ${transport.diagnostics()}`).toBe(true);
      await expect.poll(() => localRows('SELECT status FROM agent_async_delegations WHERE child_session_id=?', result.sessionId)[0]?.status,
        { timeout: 60_000, message: `${kind}: the completion must be delivered back to the manager` }).toBe('notified');
      // Delivered means the manager really ran a turn on the child's result, in its own checkout.
      await scriptedAnswer(caller.sdkSessionId!, repository, `W2-WAKE-${kind}-${n}`);
    }
    expect(git(repository, 'rev-parse', 'HEAD')).toBe(originalHead);
    expect(git(repository, 'status', '--porcelain'), 'the manager checkout must stay clean').toBe('');
    expect(git(repository, 'worktree', 'list', '--porcelain').match(/^worktree /gm), 'only the isolated child gets a worktree').toHaveLength(2);

    // UI: the delegated worktree child stays inside the manager's project group across reload.
    const isolated = await readSession(api, children.get('isolated')!.id);
    for (const pass of ['initial', 'after reload']) {
      await page.reload();
      const group = page.getByTestId(`group-project-${projectId}`);
      await expect(group, pass).toBeVisible();
      if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
      await expect(page.getByTestId(`session-${caller.id}`)).toBeVisible();
      await expect(page.getByTestId(`subagents-${caller.id}`)).toContainText('2');
      if (await page.getByTestId(`subagents-${caller.id}`).getAttribute('aria-expanded') !== 'true') await page.getByTestId(`subagents-${caller.id}`).click();
      await openSessionInspector(page, isolated.id, 'context');
      const context = page.getByTestId('context-panel');
      await expect(context).toContainText(isolated.worktreePath!);
      await expect(context).toContainText('Isolated worktree');
      await expect(context).toContainText(isolated.worktreeBranch!);
    }
    expect(await readSession(api, isolated.id)).toMatchObject({ projectId, worktreePath: isolated.worktreePath, cwd: isolated.worktreePath });
  } catch (error) {
    primary = error;
  } finally {
    const errors: unknown[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    if (api && callerId) {
      for (const [kind, child] of children) {
        try {
          const response = await api.fetch(`/agent-sessions/${encodeURIComponent(child.id)}`);
          if (response.status === 404) continue;
          const row = (await response.json() as { session: SessionRow }).session;
          expect(row, 'refusing to delete a child this test did not dispatch').toMatchObject({ parentSessionId: callerId, ownerUserId: manifest.ownerUserId, sdkSessionId: child.sdkSessionId });
          const removed = await api.fetch(`/agent-sessions/${encodeURIComponent(child.id)}/hard`, { method: 'DELETE',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ removeWorktree: true }) });
          expect(removed.status, `${kind} child hard delete`).toBe(204);
          if (row.worktreePath) {
            expect(existsSync(row.worktreePath), 'the isolated child worktree must be removed').toBe(false);
            expect(git(repository!, 'worktree', 'list', '--porcelain')).not.toContain(row.worktreePath);
          }
          // The removed worktree directory no longer exists; ask the engine through the same repository's project.
          const engine = await fetch(`${ENGINE}/session/${encodeURIComponent(child.sdkSessionId)}?directory=${encodeURIComponent(repository!)}`);
          expect(engine.status, `${kind} child engine identity must be gone`).toBe(404);
        } catch (error) { errors.push(error); }
      }
    }
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(error); }
    if (callerId && managerPrompt) { try { assertOwnPromptAudit(callerId, managerPrompt); } catch (error) { errors.push(error); } }
    if (api && projectId && repository) {
      try {
        const owned = (await api.json<Array<{ id: string; name: string; cwd: string }>>('/projects?includeArchived=true'))
          .filter(row => row.id === projectId && row.name === sessions.prefix && row.cwd === repository);
        expect(owned).toHaveLength(1);
        expect((await api.fetch(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(error); }
    }
    if (api) {
      for (const [id, label] of [[managerId, `${sessions.prefix} manager`], [targetId, `${sessions.prefix} target`]]) {
        try { await deleteOwnedProfile(api, id, label, profiles); } catch (error) { errors.push(error); }
      }
      try { await refreshEngine(api); } catch (error) { errors.push(error); }
    }
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(error); } }
    if (callerId) expect(localRows('SELECT id FROM agent_sessions WHERE id=? OR parent_session_id=?', callerId, callerId)).toEqual([]);
    if (repository && errors.length === 0) await rm(repository, { recursive: true, force: true });
    // Never let a cleanup failure mask the case's own failure.
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned delegation cleanup failed');
  }
});

async function openSchedules(page: Page): Promise<ObservedApi> {
  const pending = responseFor(page, 'GET', '/agent-schedules');
  await page.goto('rhythm://app/index.html#/tools/tasks');
  await page.reload();
  const response = await pending;
  await assertResponse(response, 'GET', '/agent-schedules', 200);
  expect(new URL(response.url()).origin).toBe(API);
  return ObservedApi.from(response);
}

test('[AI GAP:scheduled-run-visible-session] a scheduler-created run opens and stays in the Scheduled rail scope across reload, archive and empty-history edges @tier:no-model', async ({ page }) => {
  // Regression caught: a scheduled root reopened after reload under Chats (or vanished from Scheduled), an unrelated
  // or never-run task's history listed some other session, or an archived run stayed in the active scheduled list.
  test.setTimeout(540_000);
  const manifest = requireDisposableFixture();
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE disables the scheduler').not.toBe('1');
  const n = randomUUID().slice(0, 8);
  const tag = `w2sched${n}`;
  const profileId = `smoke-w2-sched-${n}`;
  const profileLabel = `[smoke] ${tag} profile`;
  const names = { run: `[smoke] ${tag} run`, twin: `[smoke] ${tag} never run` };
  const prompts = { run: `[smoke] ${tag} scheduled prompt`, twin: `[smoke] ${tag} twin prompt; never triggered` };
  const created = new Map<'run' | 'twin', Schedule>();
  let api: ObservedApi | undefined;
  const profiles = new Set<string>();
  let primary: unknown;
  let rootId: string | null = null;
  let transport: ScriptedSessionTransport | undefined;
  const reply = `W2-ACK-scheduled-${n}`;
  let restoreRail: (() => Promise<void>) | undefined;
  try {
    api = await openSchedules(page);
    restoreRail = await preserveRailGroups(page);
    transport = new ScriptedSessionTransport(api);
    await transport.start(`[smoke] ${tag}`);
    const scripted = { modelProvider: transport.providerId, modelId: transport.modelId };
    await createOwnedProfile(api, { id: profileId, label: profileLabel, schedulable: true, sessionSelectable: false,
      ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
    await refreshEngine(api);
    for (const kind of ['run', 'twin'] as const) {
      await page.getByTestId('schedule-new').click();
      const editor = page.getByTestId('schedule-editor');
      await editor.getByLabel('Name', { exact: true }).fill(names[kind]);
      await editor.getByLabel('Schedule Type').selectOption('once');
      await editor.getByLabel('Instructions / Prompt').fill(prompts[kind]);
      await editor.getByLabel('Enabled', { exact: true }).uncheck();
      const pending = responseFor(page, 'POST', '/agent-schedules');
      await editor.getByTestId('schedule-save').click();
      const response = await pending;
      await assertResponse(response, 'POST', '/agent-schedules', 201);
      const row = await response.json() as Schedule;
      expect(row).toMatchObject({ name: names[kind], prompt: prompts[kind], enabled: false, createdByUserId: manifest.ownerUserId });
      created.set(kind, row);
      const bound = await api.fetch(`/agent-schedules/${row.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentConfigId: profileId, agentKind: profileId, ...scripted }) });
      expect(bound.status).toBe(200);
      expect(await bound.json()).toMatchObject({ id: row.id, enabled: false, agentConfigId: profileId, ...scripted });
    }
    const run = created.get('run')!;
    const twin = created.get('twin')!;
    transport.turn(prompts.run, reply, '', { hold: false });

    await page.reload();
    await page.getByTestId(`schedule-${run.id}`).click();
    const trigger = responseFor(page, 'POST', `/agent-schedules/${run.id}/trigger-now`);
    await page.getByTestId('schedule-trigger').click();
    await assertResponse(await trigger, 'POST', `/agent-schedules/${run.id}/trigger-now`, 200);

    let runs: Run[] = [];
    await expect.poll(async () => {
      runs = await api!.json<Run[]>(`/agent-schedules/${run.id}/runs`);
      return runs.length === 1 && Boolean(runs[0].endedAt) && Boolean(runs[0].rootSessionId) && !['queued', 'running'].includes(runs[0].status);
    }, { timeout: 150_000, intervals: [1_000], message: 'the real scheduler must record one terminal run with a root session' }).toBe(true);
    expect(runs[0]).toMatchObject({ taskId: run.id, error: null });
    rootId = runs[0].rootSessionId!;
    const root = await readSession(api, rootId);
    expect(root).toMatchObject({ id: rootId, category: 'scheduled', scheduledTaskId: run.id, ownerUserId: manifest.ownerUserId,
      profileId, parentSessionId: null });
    const answer = await scriptedAnswer(root.sdkSessionId!, root.cwd, reply);
    expect(answer.info).toMatchObject({ providerID: transport.providerId, modelID: transport.modelId });
    expect(transport.turnLog.some(user => user.includes(prompts.run)),
      `the scheduled turn must reach the deterministic receiver, never a model: ${transport.diagnostics()}`).toBe(true);
    expect(transport.turnLog.some(user => user.includes(prompts.twin)), 'the never-triggered twin must not run').toBe(false);

    // History edges: the run's task lists exactly its root; a never-run twin and an unknown task list nothing.
    const page1 = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=scheduled&scheduledTaskId=${run.id}&limit=10`);
    expect(page1.sessions.map(row => row.id)).toEqual([rootId]);
    expect((await api.json<{ sessions: unknown[] }>(`/agent-sessions?scope=scheduled&scheduledTaskId=${twin.id}&limit=10`)).sessions).toEqual([]);
    expect((await api.json<{ sessions: unknown[] }>(`/agent-sessions?scheduledTaskId=${randomUUID()}`)).sessions).toEqual([]);
    expect((await api.json<{ sessions: unknown[] }>('/agent-sessions?scheduledTaskId=')).sessions, 'an empty task id must never list every session').toEqual([]);
    expect(await api.json<Run[]>(`/agent-schedules/${twin.id}/runs`)).toEqual([]);
    expect(await api.json<Schedule>(`/agent-schedules/${twin.id}`)).toMatchObject({ lastRunStatus: null });
    const chats = await api.json<{ sessions: Array<{ id: string }> }>('/agent-sessions?scope=chats&includeArchived=true&limit=100');
    expect(chats.sessions.map(row => row.id), 'a scheduled root never appears in Chats').not.toContain(rootId);

    // UI: the run history opens the root in Scheduled scope, and reload keeps that scope.
    await page.goto('rhythm://app/index.html#/tools/tasks');
    await page.reload();
    await page.getByTestId(`schedule-${run.id}`).click();
    await page.getByTestId(`schedule-run-${runs[0].id}`).click();
    await expect(page).toHaveURL(new RegExp(`sessionId=${rootId}`));
    for (const pass of ['opened from run history', 'after reload']) {
      if (pass === 'after reload') await page.reload();
      await expect(page.getByTestId('scope-scheduled'), pass).toHaveAttribute('aria-selected', 'true');
      // The scheduled root has no project; an earlier case may have collapsed that rail group.
      await expandRailGroup(page);
      await expect(page.getByTestId(`session-${rootId}`), pass).toHaveAttribute('aria-current', 'true');
      await expect(page.getByTestId('transcript').getByText(reply, { exact: true }), pass).toBeVisible({ timeout: 20_000 });
    }
    await page.getByTestId('scope-chats').click();
    if (await page.getByTestId('group-project-').count()) await expandRailGroup(page);
    await expect(page.getByTestId(`session-${rootId}`)).toHaveCount(0);
    await page.getByTestId('scope-scheduled').click();
    await expandRailGroup(page);
    await expect(page.getByTestId(`session-${rootId}`)).toBeVisible();

    // Archived run: leaves the active Scheduled list, stays in archived history.
    await page.getByTestId(`session-menu-${rootId}`).click();
    const archived = responseFor(page, 'PATCH', `/agent-sessions/${rootId}`);
    await page.getByTestId(`archive-${rootId}`).click();
    await assertResponse(await archived, 'PATCH', `/agent-sessions/${rootId}`, 200);
    expect((await api.json<{ sessions: unknown[] }>(`/agent-sessions?scope=scheduled&scheduledTaskId=${run.id}&limit=10`)).sessions).toEqual([]);
    expect((await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=scheduled&scheduledTaskId=${run.id}&archivedOnly=true&limit=10`))
      .sessions.map(row => row.id)).toEqual([rootId]);
    await page.reload();
    await page.getByTestId('scope-scheduled').click();
    if (await page.getByTestId('group-project-').count()) await expandRailGroup(page);
    await expect(page.getByTestId(`session-${rootId}`)).toHaveCount(0);
  } catch (error) {
    primary = error;
  } finally {
    const errors: string[] = [];
    try { await restoreRail?.(); } catch (error) { errors.push(String(error)); }
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(String(error)); }
    if (api) {
      const owned = (kind: 'run' | 'twin') => localRows('SELECT id,name,prompt,created_by_user_id,last_run_status FROM agent_scheduled_tasks WHERE name=? AND prompt=?', names[kind], prompts[kind]);
      // Verify the run/root association while the schedule FK still exists (DELETE schedule sets it NULL).
      try {
        const runRow = owned('run');
        if (runRow.length > 1) throw new Error('multiple exact-nonce rows; retaining fixture');
        if (runRow[0] && ['queued', 'running'].includes(String(runRow[0].last_run_status))) throw new Error('run still active; retaining fixture');
        const roots = runRow[0] ? localRows('SELECT id,owner_user_id,category,profile_id FROM agent_sessions WHERE scheduled_task_id=?', runRow[0].id) : [];
        if (rootId && (roots.length !== 1 || roots[0].id !== rootId)) throw new Error('run/root association differs; retaining fixture');
        for (const row of roots) {
          if (row.owner_user_id !== manifest.ownerUserId || row.category !== 'scheduled' || row.profile_id !== profileId) throw new Error('root ownership differs; retaining fixture');
          const removed = await api.fetch(`/agent-sessions/${row.id}/hard`, { method: 'DELETE' });
          if (removed.status !== 204) throw new Error(`root hard-delete returned ${removed.status}`);
        }
      } catch (error) { errors.push(`root: ${String(error)}`); }
      if (!errors.length) {
        for (const kind of ['run', 'twin'] as const) {
          try {
            const rows = owned(kind);
            if (rows.length > 1) throw new Error('multiple exact-nonce rows');
            if (!rows[0]) continue;
            if (rows[0].created_by_user_id !== manifest.ownerUserId) throw new Error('schedule owner differs');
            const deleted = await api.fetch(`/agent-schedules/${rows[0].id}`, { method: 'DELETE' });
            if (deleted.status !== 204) throw new Error(`schedule delete returned ${deleted.status}`);
          } catch (error) { errors.push(`${kind}: ${String(error)}`); }
        }
      }
      try { await deleteOwnedProfile(api, profileId, profileLabel, profiles); await refreshEngine(api); } catch (error) { errors.push(`profile: ${String(error)}`); }
    }
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); } }
    if (primary !== undefined) throw primary;
    expect(errors, 'strict nonce-owned schedule cleanup').toEqual([]);
  }
});

test('[AI GAP:sessions-crud] permanently deleting a delegating parent from the UI removes its delegated child from API, SQLite and engine @tier:no-model', async ({ page }) => {
  // Regression caught: hard delete removed the parent row and the engine tree, but the delegated child's local row
  // survived (parent_session_id ON DELETE SET NULL) and resurfaced as an orphan root chat with no engine session.
  test.setTimeout(420_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w2-delete-tree');
  let transport: ScriptedSessionTransport | undefined;
  const n = randomUUID().slice(0, 8);
  const managerId = `smoke-w2-dmgr-${n}`;
  const targetId = `smoke-w2-dtgt-${n}`;
  let api: ObservedApi | undefined;
  const profiles = new Set<string>();
  let primary: unknown;
  let child: { id: string; sdkSessionId: string } | undefined;
  let parent: SessionRow | undefined;
  let parentPrompt: string | undefined;
  let restoreRail: (() => Promise<void>) | undefined;
  try {
    await sessions.open();
    api = sessions.api!;
    restoreRail = await preserveRailGroups(page);
    sessions.directory = await mkdtemp('/private/tmp/rhythm-w2-delete-tree-');
    transport = new ScriptedSessionTransport(api);
    await transport.start(sessions.prefix);
    await createOwnedProfile(api, { id: managerId, label: `${sessions.prefix} manager`, isManager: true, sessionSelectable: true,
      allowedDelegatesJson: JSON.stringify([targetId]), ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
    await createOwnedProfile(api, { id: targetId, label: `${sessions.prefix} target`, sessionSelectable: false, schedulable: false,
      ...scriptedProfileFields(transport), corePermissionsJson: JSON.stringify({ '*': 'deny' }) }, profiles);
    await refreshEngine(api);
    const created = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: managerId, cwd: sessions.directory, name: `${sessions.prefix} parent`, modelMode: 'fixed', permissionMode: 'default' }) });
    expect(created.status).toBe(201);
    parent = await created.json() as SessionRow;
    sessions.remember(parent);
    parentPrompt = `${sessions.prefix} parent ready`;
    await primeManager(api, transport, parent, parentPrompt, `W2-READY-${n}`);
    transport.turn(`${sessions.prefix} child to delete`, `W2-ACK-delete-${n}`, '', { hold: false });
    transport.turn(`W2-ACK-delete-${n}`, `W2-WAKE-delete-${n}`, '', { hold: false });
    const dispatched = await api.fetch('/agent-delegation/delegate-async', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callerSessionId: parent.id, targetAgentConfigId: targetId, prompt: `${sessions.prefix} child to delete` }) });
    expect(dispatched.status).toBe(202);
    const result = await dispatched.json() as { sessionId: string; sdkSessionId: string };
    child = { id: result.sessionId, sdkSessionId: result.sdkSessionId };
    await scriptedAnswer(child.sdkSessionId, sessions.directory, `W2-ACK-delete-${n}`);
    await expect.poll(() => localRows('SELECT status FROM agent_async_delegations WHERE child_session_id=?', child!.id)[0]?.status,
      { timeout: 60_000 }).toBe('notified');
    await scriptedAnswer(parent.sdkSessionId!, sessions.directory, `W2-WAKE-delete-${n}`);
    expect(localRows('SELECT parent_session_id,owner_user_id FROM agent_sessions WHERE id=?', child.id))
      .toEqual([{ parent_session_id: parent.id, owner_user_id: manifest.ownerUserId }]);

    await page.reload();
    await expandRailGroup(page);
    await expect(page.getByTestId(`subagents-${parent.id}`)).toContainText('1');
    const removed = responseFor(page, 'DELETE', `/agent-sessions/${parent.id}/hard`);
    await page.getByTestId(`session-menu-${parent.id}`).click();
    await page.getByTestId(`delete-${parent.id}`).click();
    await page.getByTestId('confirm-session-delete').click();
    await assertResponse(await removed, 'DELETE', `/agent-sessions/${parent.id}/hard`, 204);
    for (const sdkId of [parent.sdkSessionId!, child.sdkSessionId]) {
      const engine = await fetch(`${ENGINE}/session/${encodeURIComponent(sdkId)}?directory=${encodeURIComponent(sessions.directory)}`);
      expect(engine.status, 'engine identity must be gone after permanent delete').toBe(404);
    }
    expect(localRows('SELECT id FROM agent_sessions WHERE id=?', parent.id)).toEqual([]);
    await expect.poll(() => localRows('SELECT id FROM agent_sessions WHERE id=?', child!.id), { timeout: 15_000,
      message: 'the delegated child must not survive its parent as an orphan local row' }).toEqual([]);
    const railList = page.waitForResponse(response => response.request().method() === 'GET' && (() => {
      const url = new URL(response.url());
      return url.pathname === '/agent-sessions' && url.searchParams.get('scope') === 'chats' && !url.searchParams.has('archivedOnly');
    })(), { timeout: 30_000 });
    await page.reload();
    const listed = await railList;
    expect(listed.status()).toBe(200);
    expect(((await listed.json()) as { sessions: Array<{ id: string }> }).sessions.map(row => row.id), 'the rail list must not return an orphan child')
      .not.toContain(child.id);
    // The deleted parent may have been the only no-project chat, so that group can be gone; an orphan root would recreate it.
    if (await page.getByTestId('group-project-').count()) await expandRailGroup(page);
    await expect(page.getByTestId(`session-${child.id}`), 'no orphan child may resurface in the rail').toHaveCount(0);
  } catch (error) {
    primary = error;
  } finally {
    const errors: unknown[] = [];
    try { await restoreRail?.(); } catch (error) { errors.push(error); }
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    // A surviving orphan is removed only when it is exactly the child this test dispatched.
    if (api && child && parent) {
      try {
        const rows = localRows('SELECT id,sdk_session_id,owner_user_id,parent_session_id FROM agent_sessions WHERE id=?', child.id);
        if (rows.length) {
          expect(rows[0]).toMatchObject({ sdk_session_id: child.sdkSessionId, owner_user_id: manifest.ownerUserId });
          expect([null, parent.id]).toContain(rows[0].parent_session_id);
          expect((await api.fetch(`/agent-sessions/${encodeURIComponent(child.id)}/hard`, { method: 'DELETE' })).status).toBe(204);
        }
      } catch (error) { errors.push(error); }
    }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (parent && parentPrompt) { try { assertOwnPromptAudit(parent.id, parentPrompt); } catch (error) { errors.push(error); } }
    if (api) {
      for (const [id, label] of [[managerId, `${sessions.prefix} manager`], [targetId, `${sessions.prefix} target`]]) {
        try { await deleteOwnedProfile(api, id, label, profiles); } catch (error) { errors.push(error); }
      }
      try { await refreshEngine(api); } catch (error) { errors.push(error); }
    }
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(error); } }
    // Never let a cleanup failure mask the case's own failure.
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned delete-tree cleanup failed');
  }
});
