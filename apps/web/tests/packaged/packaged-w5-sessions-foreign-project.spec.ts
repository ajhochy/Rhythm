import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, expect, OwnedRecords, responseFor, assertResponse, localRows, selectSessionProfile, ENGINE, type ObservedApi, type Row } from './feature-test';

type Project = { id: string; name: string; cwd: string; archivedAt: string | null };
const SESSION_COLUMNS = 'id,name,cwd,project_id,profile_id,sdk_session_id,archived_at,parent_session_id,category,owner_user_id,worktree_path,scheduled_task_id';
const pick = (row: Row) => ({ id: row.id, name: row.name, cwd: row.cwd, projectId: row.projectId, profileId: row.profileId, sdkSessionId: row.sdkSessionId, archivedAt: row.archivedAt ?? null });

test('[AI GAP:sessions-crud] creating and permanently deleting a session in one project leaves another project, its session, engine session and directory unchanged @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: a session create/delete that re-homes, archives, deletes or rewrites a different
  // project's row, re-links or deletes that project's sessions, removes its engine session, or touches its cwd.
  test.setTimeout(180_000);
  const prefix = sessions.prefix;
  const targetName = `${prefix} target`;
  const foreignName = `${prefix} foreign`;
  let api: ObservedApi | undefined;
  let targetDir: string | undefined;
  let foreignDir: string | undefined;
  let preferencesInitiallyAbsent = false;
  const projectIds: string[] = [];
  try {
    await sessions.open();
    api = sessions.api!;
    const storedPreferences = await page.evaluate(() => window.localStorage.getItem('rhythm-agents-projects-open'));
    preferencesInitiallyAbsent = storedPreferences === null;
    targetDir = await mkdtemp(path.join('/private/tmp', `${prefix} target `));
    foreignDir = await mkdtemp(path.join('/private/tmp', `${prefix} foreign `));
    await writeFile(path.join(foreignDir, 'foreign-marker.txt'), `${prefix} foreign bytes\n`);

    const createProject = async (name: string, cwd: string) => {
      const response = await api!.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, cwd }) });
      const project = await response.json() as Project;
      if (project.id && project.name === name && project.cwd === cwd) projectIds.push(project.id);
      expect(response.status, `POST /projects ${name}`).toBe(201);
      expect(project).toMatchObject({ name, cwd, archivedAt: null });
      return project;
    };
    const target = await createProject(targetName, targetDir);
    const foreign = await createProject(foreignName, foreignDir);

    // The foreign project already holds a real session with a real engine session.
    const foreignResponse = await api.fetch('/agent-sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: process.env.RHYTHM_FEATURE_PROFILE_ID ?? 'coding-agent', cwd: foreignDir, name: `${prefix} foreign session`, projectId: foreign.id, permissionMode: 'default' }),
    });
    const foreignSession = await foreignResponse.json() as Row;
    if (foreignSession.id && sessions.owns(foreignSession.name)) sessions.remember(foreignSession);
    expect(foreignResponse.status, 'the foreign project session must be created').toBe(201);
    expect(foreignSession).toMatchObject({ name: `${prefix} foreign session`, cwd: foreignDir, projectId: foreign.id });
    expect(foreignSession.sdkSessionId, 'the foreign session must own an engine session').toEqual(expect.any(String));
    const foreignSdk = String(foreignSession.sdkSessionId);

    const foreignSnapshot = async () => {
      const engine = await fetch(`${ENGINE}/session/${encodeURIComponent(foreignSdk)}?directory=${encodeURIComponent(foreignDir!)}`, { signal: AbortSignal.timeout(20_000) });
      return {
        projectDb: localRows('SELECT * FROM projects WHERE id=?', foreign.id),
        projectApi: await api!.json<Project>(`/projects/${encodeURIComponent(foreign.id)}`),
        sessionsApi: (await api!.json<{ sessions: Row[] }>(`/agent-sessions?projectId=${encodeURIComponent(foreign.id)}&includeArchived=true`)).sessions.map(pick),
        sessionsDb: localRows(`SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE project_id=? ORDER BY id`, foreign.id),
        engine: { status: engine.status, id: engine.ok ? (await engine.json() as { id?: string }).id : null },
        directory: (await readdir(foreignDir!)).sort(),
        marker: await readFile(path.join(foreignDir!, 'foreign-marker.txt'), 'utf8'),
      };
    };
    const before = await foreignSnapshot();
    expect(before.projectDb).toMatchObject([{ id: foreign.id, name: foreignName, cwd: foreignDir, archived_at: null }]);
    expect(before.sessionsApi).toEqual([pick(foreignSession)]);
    expect(before.sessionsDb).toMatchObject([{ id: foreignSession.id, project_id: foreign.id, sdk_session_id: foreignSdk }]);
    expect(before.engine).toEqual({ status: 200, id: foreignSdk });
    const targetProjectBefore = localRows('SELECT * FROM projects WHERE id=?', target.id);
    expect(targetProjectBefore).toMatchObject([{ id: target.id, name: targetName, cwd: targetDir, archived_at: null }]);

    // Create through the real rail: select the target project, then Advanced create.
    await page.reload();
    const targetGroup = page.getByTestId(`group-project-${target.id}`);
    const foreignGroup = page.getByTestId(`group-project-${foreign.id}`);
    await expect(targetGroup).toHaveAttribute('aria-expanded', 'false');
    await targetGroup.click();
    await page.getByRole('button', { name: `Select project ${targetName}`, exact: true }).click();
    await expect(page.getByTestId('selected-agent-project')).toContainText(targetDir);
    await page.getByTestId('new-session-advanced').click();
    await selectSessionProfile(page);
    await expect(page.getByTestId('advanced-cwd')).toHaveValue(targetDir);
    await page.getByTestId('advanced-name').fill(`${prefix} target session`);
    await page.getByTestId('advanced-isolate-worktree').uncheck();
    const created = responseFor(page, 'POST', '/agent-sessions');
    await page.getByTestId('advanced-create').click();
    const createdResponse = await created;
    expect(createdResponse.request().postDataJSON()).toMatchObject({ name: `${prefix} target session`, cwd: targetDir, projectId: target.id, isolateWorktree: false });
    const session = await createdResponse.json() as Row;
    if (session.id && sessions.owns(session.name)) sessions.remember(session);
    await assertResponse(createdResponse, 'POST', '/agent-sessions', 201);
    expect(session).toMatchObject({ name: `${prefix} target session`, cwd: targetDir, projectId: target.id });
    expect(localRows('SELECT id,project_id FROM agent_sessions WHERE id=?', session.id)).toEqual([{ id: session.id, project_id: target.id }]);
    await expect(page.getByTestId(`session-${session.id}`)).toHaveAttribute('aria-current', 'true');

    // Bug: the create re-homed or rewrote the other project or its session.
    expect(await foreignSnapshot(), 'session create changed a foreign project').toEqual(before);
    await foreignGroup.click();
    await expect(foreignGroup).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(`session-${foreignSession.id}`)).toContainText(`${prefix} foreign session`);

    // Permanent delete through the real session menu.
    const removed = responseFor(page, 'DELETE', `/agent-sessions/${session.id}/hard`);
    await page.getByTestId(`session-menu-${session.id}`).click();
    await page.getByTestId(`delete-${session.id}`).click();
    await page.getByTestId('confirm-session-delete').click();
    await assertResponse(await removed, 'DELETE', `/agent-sessions/${session.id}/hard`, 204);
    await expect(page.getByTestId(`session-${session.id}`)).toHaveCount(0);
    expect((await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`)).status).toBe(404);
    expect(localRows('SELECT id FROM agent_sessions WHERE id=?', session.id)).toEqual([]);
    if (typeof session.sdkSessionId === 'string') {
      const engine = await fetch(`${ENGINE}/session/${encodeURIComponent(session.sdkSessionId)}?directory=${encodeURIComponent(targetDir)}`, { signal: AbortSignal.timeout(20_000) });
      expect(engine.status, 'deleted session engine identity leaked').toBe(404);
    }

    // Bug: the delete cascaded into, archived or deleted the other project, its session, engine session or directory.
    expect(await foreignSnapshot(), 'permanent session delete changed a foreign project').toEqual(before);
    // Bug: deleting a session removed or archived its own project.
    expect(localRows('SELECT * FROM projects WHERE id=?', target.id), 'session delete changed its own project row').toEqual(targetProjectBefore);
    await page.reload();
    await expect(foreignGroup).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(`session-${foreignSession.id}`)).toContainText(`${prefix} foreign session`);
    await expect(page.getByTestId(`session-${session.id}`)).toHaveCount(0);
    expect(await foreignSnapshot(), 'foreign project drifted after reload').toEqual(before);
  } finally {
    const cleanupErrors: unknown[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { cleanupErrors.push(error); }
    try { await sessions.cleanup(); } catch (error) { cleanupErrors.push(error); }
    if (api) {
      try {
        // Adopt only this test's exact name+cwd pairs, including a POST whose response was lost.
        const wanted = [[targetName, targetDir], [foreignName, foreignDir]].filter(([, cwd]) => cwd);
        const owned = (await api.json<Project[]>('/projects?includeArchived=true'))
          .filter(row => wanted.some(([name, cwd]) => row.name === name && row.cwd === cwd));
        for (const id of projectIds) expect(owned.map(row => row.id)).toContain(id);
        for (const row of owned) {
          expect(localRows('SELECT id,name,cwd FROM projects WHERE id=?', row.id)).toEqual([{ id: row.id, name: row.name, cwd: row.cwd }]);
          expect(row.name.startsWith(`${prefix} `), 'refusing to delete a project without this test nonce').toBe(true);
          const deleted = await api.fetch(`/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' });
          expect(deleted.status, 'owned project deletion must succeed after owned session cleanup').toBe(204);
          expect(localRows('SELECT id FROM projects WHERE id=?', row.id)).toEqual([]);
        }
        await page.evaluate(({ ids, initiallyAbsent }) => {
          const key = 'rhythm-agents-projects-open';
          const values = JSON.parse(window.localStorage.getItem(key) ?? '{}');
          for (const id of ids) delete values[id];
          if (initiallyAbsent && Object.keys(values).length === 0) window.localStorage.removeItem(key);
          else window.localStorage.setItem(key, JSON.stringify(values));
        }, { ids: owned.map(row => row.id), initiallyAbsent: preferencesInitiallyAbsent });
      } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length === 0) {
      for (const dir of [targetDir, foreignDir]) {
        if (!dir) continue;
        try { await rm(dir, { recursive: true }); } catch (error) { cleanupErrors.push(error); }
      }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Owned project/session cleanup failed');
  }
});
