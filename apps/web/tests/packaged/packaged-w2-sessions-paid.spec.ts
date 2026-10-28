// Paid, bounded real-model turns (private Luna loan): an actual delegate-tool child and an engine write in a
// web-created isolated worktree. Each case owns nonce profiles, sessions, projects and a disposable git repository.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ENGINE, OwnedRecords, assertResponse, expect, localRows, responseFor, test, type ObservedApi, type Row } from './feature-test';
import {
  completedAssistants, createDisposableGitRepository, createOwnedProfile, deleteOwnedProfile, engineMessages, git,
  expandRailGroup, openSessionInspector, preserveRailGroups, refreshEngine, requireDisposableFixture, requirePaidLuna, textOf, waitForProjectedAgents,
} from './helpers/w2-sessions-fixture';

type SessionRow = Row & { cwd: string; projectId: string | null; sdkSessionId: string | null; parentSessionId: string | null;
  ownerUserId: number | null; worktreePath: string | null; worktreeName: string | null; worktreeBranch: string | null };
const LUNA = { modelProvider: 'openai', modelId: 'gpt-6-luna', reasoningEffort: 'low' };

/**
 * Pin a session to Luna through the real chat configuration UI, so Auto never classifies. Choosing a live model
 * closes Chat configuration and opens the "Apply model selection" dialog; Session default persists and closes it.
 */
async function pinSessionToLuna(page: Page, sessionId: string) {
  await page.getByTestId('session-actions').click();
  await expect(page.getByTestId('chat-configuration-dialog')).toBeVisible();
  await page.getByTestId('composer-model').selectOption('openai/gpt-6-luna');
  await expect(page.getByTestId('chat-configuration-dialog')).toBeHidden();
  const pending = responseFor(page, 'PATCH', `/agent-sessions/${sessionId}`);
  await page.getByTestId('model-scope-dialog').getByTestId('model-session-default').click();
  expect((await pending).status(), 'session model pin').toBe(200);
  await expect(page.getByTestId('model-scope-dialog')).toBeHidden();
  expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', sessionId))
    .toEqual([{ model_mode: 'fixed', provider_id: 'openai', model_id: 'gpt-6-luna' }]);
}

test('[AI GAP:sessions-crud] a real task-tool delegate turn creates, runs and reconciles a child session, and permanent delete removes the engine tree @tier:paid-model', async ({ page }) => {
  // Regression caught: the existing child proofs create children directly in the engine; a real delegate tool call could
  // spawn a child the API never reconciled (no parent/owner/project), run it on the wrong model or directory, or leave
  // the child's engine session behind after the parent is permanently deleted.
  // Interactive chat sessions deliberately confine the engine task tool to the native `general`/`explore` subagents
  // (INTERACTIVE_TASK_PERMISSION, the session's last rules); named Rhythm profiles are delegated through
  // rhythm_delegate_async. A task call naming a profile is denied by design (seen in the 7736318860 window), so the
  // real task-tool child here is `general`, which inherits the manager's deny-all scope and only answers.
  test.setTimeout(360_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w2-task-delegate');
  const n = randomUUID().slice(0, 8);
  const childId = 'general';
  const managerId = `smoke-w2-tmgr-${n}`;
  const token = `W2CHILD${n.toUpperCase()}`;
  let api: ObservedApi | undefined;
  const profiles = new Set<string>();
  let primary: unknown;
  let parentId: string | undefined;
  const childRows: SessionRow[] = [];
  let restoreRail: (() => Promise<void>) | undefined;
  try {
    await sessions.open();
    api = sessions.api!;
    restoreRail = await preserveRailGroups(page);
    await requirePaidLuna(api, manifest);
    sessions.directory = await mkdtemp('/private/tmp/rhythm-w2-task-delegate-');
    await createOwnedProfile(api, { id: managerId, label: `${sessions.prefix} manager`, sessionSelectable: true, ...LUNA,
      corePermissionsJson: JSON.stringify({ '*': 'deny', task: 'allow' }),
      systemPrompt: `When asked to delegate, call the task tool exactly once with subagent_type="${childId}" and a prompt that tells the `
        + 'subagent to use no tools and reply with exactly the user\'s token and nothing else. '
        + 'Never use any other tool and never answer directly. After the task returns, reply with exactly the token the subagent returned.' }, profiles);
    await refreshEngine(api);
    await waitForProjectedAgents(api, sessions.directory, [managerId]);

    await page.reload();
    await page.getByTestId('new-session-advanced').click();
    await page.getByTestId('advanced-profile').selectOption(managerId, { timeout: 10_000 });
    await page.getByTestId('advanced-name').fill(`${sessions.prefix} manager`);
    await page.getByTestId('advanced-cwd').fill('');
    await page.getByTestId('advanced-cwd').fill(sessions.directory);
    await page.getByTestId('advanced-isolate-worktree').uncheck();
    const createdResponse = responseFor(page, 'POST', '/agent-sessions');
    await page.getByTestId('advanced-create').click();
    const created = await createdResponse;
    await assertResponse(created, 'POST', '/agent-sessions', 201);
    const parent = await created.json() as SessionRow;
    sessions.remember(parent);
    parentId = parent.id;
    expect(parent).toMatchObject({ profileId: managerId, cwd: sessions.directory, ownerUserId: manifest.ownerUserId, parentSessionId: null });
    await pinSessionToLuna(page, parent.id);

    await page.getByTestId('composer-input').fill(`Delegate to ${childId} using your task tool. Token: ${token}`);
    await page.getByTestId('composer-send').click();

    // The engine's own child, reconciled by the API with the parent's owner, project and directory.
    await expect.poll(() => localRows('SELECT id FROM agent_sessions WHERE parent_session_id=?', parent.id).length,
      { timeout: 180_000, message: 'a real delegate tool call must create exactly one reconciled child' }).toBe(1);
    const child = (await api.json<{ session: SessionRow }>(`/agent-sessions/${localRows('SELECT id FROM agent_sessions WHERE parent_session_id=?', parent.id)[0].id}`)).session;
    childRows.push(child);
    expect(child).toMatchObject({ parentSessionId: parent.id, ownerUserId: manifest.ownerUserId, projectId: parent.projectId, cwd: sessions.directory });
    expect(child.sdkSessionId).toEqual(expect.any(String));
    const childAnswer = async () => completedAssistants(await engineMessages(child.sdkSessionId!, sessions.directory!)).find(message => textOf(message).includes(token));
    await expect.poll(async () => Boolean(await childAnswer()), { timeout: 120_000, message: 'the child must actually execute and answer' }).toBe(true);
    const answered = (await childAnswer())!;
    expect(answered.info).toMatchObject({ sessionID: child.sdkSessionId, providerID: 'openai', modelID: 'gpt-6-luna' });
    expect(answered.info.path?.cwd).toBe(sessions.directory);
    const engineChild = await fetch(`${ENGINE}/session/${encodeURIComponent(child.sdkSessionId!)}?directory=${encodeURIComponent(sessions.directory)}`);
    expect(await engineChild.json()).toMatchObject({ id: child.sdkSessionId, parentID: parent.sdkSessionId });

    // The parent's turn really used the delegate tool and relayed the child's answer.
    await expect.poll(async () => {
      const messages = await engineMessages(parent.sdkSessionId!, sessions.directory!);
      const task = messages.flatMap(message => message.parts).find(part => part.type === 'tool' && part.tool === 'task');
      return { task: task?.state?.status, relayed: completedAssistants(messages).some(message => textOf(message).includes(token)) };
    }, { timeout: 120_000, message: 'the parent must complete one task tool call and relay the token' }).toEqual({ task: 'completed', relayed: true });
    const taskParts = (await engineMessages(parent.sdkSessionId!, sessions.directory)).flatMap(message => message.parts).filter(part => part.type === 'tool' && part.tool === 'task');
    expect(taskParts).toHaveLength(1);
    expect(taskParts[0].state?.input).toMatchObject({ subagent_type: childId });
    await expect(page.getByTestId('transcript')).toContainText(token, { timeout: 30_000 });

    const history = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=chats&parentId=${encodeURIComponent(parent.id)}&limit=10`);
    expect(history.sessions.map(row => row.id)).toEqual([child.id]);
    await page.reload();
    await expandRailGroup(page);
    await expect(page.getByTestId(`subagents-${parent.id}`)).toContainText('1');

    // Permanent delete from the UI removes the parent everywhere and the whole engine tree.
    const removed = responseFor(page, 'DELETE', `/agent-sessions/${parent.id}/hard`);
    await page.getByTestId(`session-menu-${parent.id}`).click();
    await page.getByTestId(`delete-${parent.id}`).click();
    await page.getByTestId('confirm-session-delete').click();
    await assertResponse(await removed, 'DELETE', `/agent-sessions/${parent.id}/hard`, 204);
    expect(localRows('SELECT id FROM agent_sessions WHERE id=?', parent.id)).toEqual([]);
    for (const sdkId of [parent.sdkSessionId!, child.sdkSessionId!]) {
      const engine = await fetch(`${ENGINE}/session/${encodeURIComponent(sdkId)}?directory=${encodeURIComponent(sessions.directory)}`);
      expect(engine.status, 'engine identity leaked after permanent delete').toBe(404);
    }
    // The child's local-row cascade is asserted cheaply in packaged-w2-sessions-scripted.spec.ts (no-model).
  } catch (error) {
    primary = error;
  } finally {
    const errors: unknown[] = [];
    try { await restoreRail?.(); } catch (error) { errors.push(error); }
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    if (api && parentId) {
      const children = localRows('SELECT id,sdk_session_id,owner_user_id,parent_session_id FROM agent_sessions WHERE parent_session_id=? OR id IN ('
        + (childRows.map(() => '?').join(',') || "''") + ')', parentId, ...childRows.map(row => row.id));
      for (const row of children) {
        try {
          expect(row.owner_user_id).toBe(manifest.ownerUserId);
          expect([null, parentId]).toContain(row.parent_session_id);
          const removed = await api.fetch(`/agent-sessions/${encodeURIComponent(String(row.id))}/hard`, { method: 'DELETE' });
          expect(removed.status, 'owned delegated child cleanup').toBe(204);
        } catch (error) { errors.push(error); }
      }
    }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (api) {
      try { await deleteOwnedProfile(api, managerId, `${sessions.prefix} manager`, profiles); } catch (error) { errors.push(error); }
      try { await refreshEngine(api); } catch (error) { errors.push(error); }
    }
    // Never let a cleanup failure mask the case's own failure.
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned task-delegation cleanup failed');
  }
});

test('[AI GAP:web-worktree-controls] a real turn in a web-created isolated session writes only its worktree, and UI reset reverts the engine write @tier:paid-model', async ({ page }) => {
  // Regression caught: the engine resolved a relative write against the project checkout (or the manager cwd) instead of
  // the session's isolated worktree, so a "sandboxed" session edited the user's real repository.
  test.setTimeout(330_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w2-worktree-write');
  const n = randomUUID().slice(0, 8);
  const writerId = `smoke-w2-writer-${n}`;
  const content = `W2-WRITE-${n}`;
  let api: ObservedApi | undefined;
  const profiles = new Set<string>();
  let primary: unknown;
  let repository: string | undefined;
  let projectId: string | undefined;
  let sessionId: string | undefined;
  try {
    await sessions.open();
    api = sessions.api!;
    await requirePaidLuna(api, manifest);
    repository = await createDisposableGitRepository(sessions.prefix);
    const originalHead = git(repository, 'rev-parse', 'HEAD');
    await createOwnedProfile(api, { id: writerId, label: `${sessions.prefix} writer`, sessionSelectable: true, ...LUNA,
      corePermissionsJson: JSON.stringify({ '*': 'deny', read: 'allow', edit: 'allow', write: 'allow' }),
      systemPrompt: 'Work only inside the current working directory. When asked to write a file, use your write tool exactly once with a path relative to the current directory, then reply DONE. Never use any other tool.' }, profiles);
    await refreshEngine(api);
    await waitForProjectedAgents(api, repository, [writerId]);

    await page.reload();
    await page.getByRole('button', { name: 'View options', exact: true }).click();
    await page.getByTestId('rail-add-project').click();
    await page.getByTestId('project-name').fill(sessions.prefix);
    await page.getByTestId('project-cwd').fill(repository);
    const projectCreated = responseFor(page, 'POST', '/projects');
    await page.getByTestId('add-project-dialog').getByRole('button', { name: 'Create', exact: true }).click();
    const projectResponse = await projectCreated;
    await assertResponse(projectResponse, 'POST', '/projects', 201);
    projectId = (await projectResponse.json() as { id: string }).id;
    await page.reload();
    const group = page.getByTestId(`group-project-${projectId}`);
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
    await page.getByRole('button', { name: `Select project ${sessions.prefix}`, exact: true }).click();
    await expect(page.getByTestId('selected-agent-project')).toContainText(repository);

    await page.getByTestId('new-session-advanced').click();
    await page.getByTestId('advanced-profile').selectOption(writerId, { timeout: 10_000 });
    await page.getByTestId('advanced-name').fill(`${sessions.prefix} isolated`);
    await page.getByTestId('advanced-cwd').fill(repository);
    await page.getByTestId('advanced-isolate-worktree').check();
    await page.getByTestId('advanced-worktree-name').fill(`w2-${n}`);
    const sessionCreated = responseFor(page, 'POST', '/agent-sessions');
    await page.getByTestId('advanced-create').click();
    const sessionResponse = await sessionCreated;
    await assertResponse(sessionResponse, 'POST', '/agent-sessions', 201);
    expect(sessionResponse.request().postDataJSON()).toMatchObject({ cwd: repository, projectId, isolateWorktree: true, profileId: writerId });
    const created = await sessionResponse.json() as SessionRow;
    sessions.remember(created);
    sessionId = created.id;
    const worktreePath = created.worktreePath!;
    expect(worktreePath, 'an isolated session must return its real worktree path').toEqual(expect.any(String));
    expect(worktreePath).not.toBe(repository);
    expect(await sessions.read(created.id)).toMatchObject({ projectId, cwd: worktreePath, worktreePath });
    expect(git(repository, 'worktree', 'list', '--porcelain')).toContain(`worktree ${worktreePath}`);
    await pinSessionToLuna(page, created.id);

    await page.getByTestId('composer-input').fill(`Use your write tool to overwrite the file tracked.txt in the current working directory so its entire content is exactly: ${content}`);
    await page.getByTestId('composer-send').click();
    // OpenAI models get the engine's apply_patch instead of write/edit (Luna overwrote tracked.txt as a delete patch
    // then an add patch in the 7736318860 window), so any engine file-mutation tool counts; every one must complete.
    const MUTATING = new Set(['write', 'edit', 'apply_patch']);
    const writes = async () => (await engineMessages(created.sdkSessionId!, worktreePath)).flatMap(message => message.parts)
      .filter(part => part.type === 'tool' && MUTATING.has(String(part.tool)));
    await expect.poll(async () => {
      const statuses = (await writes()).map(part => part.state?.status);
      const status = localRows('SELECT status FROM agent_sessions WHERE id=?', created.id)[0]?.status;
      return statuses.length > 0 && statuses.every(value => value === 'completed') && status === 'idle';
    }, { timeout: 180_000, message: 'the real turn must finish with completed engine file writes (write, edit or apply_patch)' }).toBe(true);
    const touched = (await writes()).flatMap(part => part.tool === 'apply_patch'
      ? ((part.state?.metadata?.files ?? []) as Array<{ filePath?: string }>).map(file => String(file.filePath ?? ''))
      : [path.resolve(worktreePath, String(part.state?.input?.filePath ?? ''))]);
    expect(new Set(touched), 'the engine resolved every write inside the isolated worktree').toEqual(new Set([path.join(worktreePath, 'tracked.txt')]));
    const assistant = (await engineMessages(created.sdkSessionId!, worktreePath)).find(message => message.info.role === 'assistant'
      && message.parts.some(part => part.type === 'tool' && MUTATING.has(String(part.tool))))!;
    expect(assistant.info).toMatchObject({ providerID: 'openai', modelID: 'gpt-6-luna' });
    expect(assistant.info.path?.cwd, 'engine-reported cwd of the writing turn').toBe(worktreePath);

    // The write landed in the worktree and nowhere else.
    expect((await readFile(path.join(worktreePath, 'tracked.txt'), 'utf8')).trim()).toBe(content);
    expect(git(worktreePath, 'status', '--porcelain')).toBe(' M tracked.txt');
    expect(await readFile(path.join(repository, 'tracked.txt'), 'utf8'), 'the project checkout must be untouched').toBe('baseline\n');
    expect(git(repository, 'status', '--porcelain')).toBe('');
    expect(git(repository, 'rev-parse', 'HEAD')).toBe(originalHead);

    // The UI's Changes reset reverts exactly the engine's write.
    await openSessionInspector(page, created.id, 'changes');
    const resetResponse = responseFor(page, 'POST', `/agent-sessions/${created.id}/worktree/reset`);
    await page.getByTestId('worktree-reset').click();
    await page.getByTestId('worktree-confirm').click();
    await assertResponse(await resetResponse, 'POST', `/agent-sessions/${created.id}/worktree/reset`, 200);
    expect(await readFile(path.join(worktreePath, 'tracked.txt'), 'utf8')).toBe('baseline\n');
    expect(git(worktreePath, 'status', '--porcelain')).toBe('');
    expect(git(repository, 'status', '--porcelain')).toBe('');
    expect((await api.json<{ session: SessionRow }>(`/agent-sessions/${created.id}`)).session).toMatchObject({ projectId, worktreePath });
  } catch (error) {
    primary = error;
  } finally {
    const errors: unknown[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    if (api && sessionId) {
      try {
        const current = (await api.json<{ session: SessionRow }>(`/agent-sessions/${encodeURIComponent(sessionId)}`)).session;
        expect(sessions.owns(current.name), 'refusing to remove a worktree this test does not own').toBe(true);
        if (current.worktreePath) {
          // Close, then remove the exact worktree; OwnedRecords then hard-deletes the row (as packaged-ai-gap-sessions does).
          expect((await api.fetch(`/agent-sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })).status).toBe(204);
          const removed = await api.fetch(`/agent-sessions/${encodeURIComponent(sessionId)}/worktree/remove`, { method: 'POST' });
          expect(removed.status, 'owned worktree removal').toBe(200);
          expect(existsSync(current.worktreePath)).toBe(false);
          expect(git(repository!, 'worktree', 'list', '--porcelain')).not.toContain(current.worktreePath);
        }
      } catch (error) { errors.push(error); }
    }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (api && projectId && repository) {
      try {
        const owned = (await api.json<Array<{ id: string; name: string; cwd: string }>>('/projects?includeArchived=true'))
          .filter(row => row.id === projectId && row.name === sessions.prefix && row.cwd === repository);
        expect(owned).toHaveLength(1);
        expect((await api.fetch(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(error); }
    }
    if (api) {
      try { await deleteOwnedProfile(api, writerId, `${sessions.prefix} writer`, profiles); await refreshEngine(api); } catch (error) { errors.push(error); }
    }
    if (repository && errors.length === 0) await rm(repository, { recursive: true, force: true });
    // Never let a cleanup failure mask the case's own failure.
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned worktree-write cleanup failed');
  }
});
