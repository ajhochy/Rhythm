import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';

import {
  API,
  ENGINE,
  OwnedRecords,
  assertResponse,
  expect,
  expectedRevision,
  responseFor,
  selectSessionProfile,
  test,
  type ObservedApi,
  type Row,
} from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type Project = { id: string; name: string; cwd: string; archivedAt: string | null };
type SessionRow = Row & {
  cwd: string;
  projectId: string | null;
  sdkSessionId?: string | null;
  status?: string;
  worktreeName?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
};
type EngineMessage = {
  info: { role: string };
  parts: Array<{ type: string; text?: string }>;
};
type QueueProviderStatus = {
  activeRequests: number;
  queueOrder: string[];
  requestLog: Array<{ user: string }>;
};

function requireDisposableFixture() {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'UNVERIFIED: packaged gap coverage requires a disposable qualification fixture manifest').toBeTruthy();
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'UNVERIFIED: packaged gap coverage must run only as the synthetic fixture actor').toBeDefined();
  return manifest;
}

function git(directory: string, ...args: string[]): string {
  // trimEnd only: porcelain status starts with a meaningful space (" M" = unstaged change).
  return execFileSync('/usr/bin/git', ['-C', directory, ...args], { encoding: 'utf8' }).trimEnd();
}

async function createDisposableGitRepository(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join('/private/tmp', `${prefix.replace(/[^a-z0-9]/gi, '-').slice(0, 48)}-repo-`));
  git(directory, 'init', '--initial-branch=main');
  git(directory, 'config', 'user.email', 'smoke@example.invalid');
  git(directory, 'config', 'user.name', 'Rhythm packaged smoke');
  await writeFile(path.join(directory, 'tracked.txt'), 'baseline\n');
  git(directory, 'add', 'tracked.txt');
  git(directory, 'commit', '--no-gpg-sign', '-m', 'disposable baseline');
  return directory;
}

async function removeOwnedWorktree(api: ObservedApi, records: OwnedRecords, id: string): Promise<void> {
  const current = await records.read(id).catch(() => undefined) as SessionRow | undefined;
  if (!current?.worktreePath) return;
  const removed = await api.fetch(`/agent-sessions/${encodeURIComponent(id)}/worktree/remove`, { method: 'POST' });
  expect(removed.status, 'owned worktree cleanup must remove the exact nonce-owned worktree').toBe(200);
}

async function providerStatus(endpoint: string): Promise<QueueProviderStatus> {
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, 'the deterministic queue receiver must remain reachable').toBe(200);
  return await response.json() as QueueProviderStatus;
}

async function engineMessages(session: SessionRow): Promise<EngineMessage[]> {
  expect(session.sdkSessionId, 'UNVERIFIED: queued-session proof requires the actual engine session identity').toEqual(expect.any(String));
  const response = await fetch(
    `${ENGINE}/session/${encodeURIComponent(session.sdkSessionId!)}/message?directory=${encodeURIComponent(session.cwd)}&limit=50`,
    { signal: AbortSignal.timeout(20_000) },
  );
  expect(response.status, 'engine transcript readback').toBe(200);
  return await response.json() as EngineMessage[];
}

async function openChanges(page: Page, sessionId: string) {
  await page.getByTestId(`session-${sessionId}`).click();
  await expect(page.getByTestId(`session-${sessionId}`)).toHaveAttribute('aria-current', 'true');
  // The Agents inspector starts collapsed (display:none); open it through its real Details control.
  const details = page.getByTestId('session-details');
  if (await details.getAttribute('aria-expanded') !== 'true') await details.click();
  await page.getByTestId('inspector-changes').click();
}

test('[P0] package worktree controls preserve project binding and change only the isolated checkout @tier:no-model', async ({ page }) => {
  // Regression caught: reset/remove could report success while changing the selected project checkout instead of this session's isolated worktree.
  requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'gap-worktree-controls');
  let api: ObservedApi | undefined;
  let projectId: string | undefined;
  let repository: string | undefined;
  let sessionId: string | undefined;
  let worktreePath: string | undefined;
  let worktreeRemoved = false;

  try {
    await sessions.open();
    api = sessions.api;
    repository = await createDisposableGitRepository(sessions.prefix);
    const originalHead = git(repository, 'rev-parse', 'HEAD');

    await page.getByRole('button', { name: 'View options', exact: true }).click();
    await page.getByTestId('rail-add-project').click();
    await page.getByTestId('project-name').fill(sessions.prefix);
    await page.getByTestId('project-cwd').fill(repository);
    const projectCreated = responseFor(page, 'POST', '/projects');
    await page.getByTestId('add-project-dialog').getByRole('button', { name: 'Create', exact: true }).click();
    const projectResponse = await projectCreated;
    await assertResponse(projectResponse, 'POST', '/projects', 201);
    const project = await projectResponse.json() as Project;
    expect(project).toMatchObject({ name: sessions.prefix, cwd: repository, archivedAt: null });
    projectId = project.id;
    expect((await api!.json<Project[]>('/projects?includeArchived=true')).find(row => row.id === project.id))
      .toMatchObject({ id: project.id, name: sessions.prefix, cwd: repository });

    await page.reload();
    const group = page.getByTestId(`group-project-${project.id}`);
    await expect(group).toBeVisible();
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
    await page.getByRole('button', { name: `Select project ${sessions.prefix}`, exact: true }).click();
    await expect(page.getByTestId('selected-agent-project')).toContainText(repository);

    await page.getByTestId('new-session-advanced').click();
    await selectSessionProfile(page);
    await page.getByTestId('advanced-name').fill(`${sessions.prefix} isolated`);
    await page.getByTestId('advanced-cwd').fill(repository);
    await page.getByTestId('advanced-isolate-worktree').check();
    const requestedName = `gap-${randomUUID().slice(0, 8)}`;
    await page.getByTestId('advanced-worktree-name').fill(requestedName);
    const sessionCreated = responseFor(page, 'POST', '/agent-sessions');
    await page.getByTestId('advanced-create').click();
    const sessionResponse = await sessionCreated;
    await assertResponse(sessionResponse, 'POST', '/agent-sessions', 201);
    expect(sessionResponse.request().postDataJSON()).toMatchObject({
      name: `${sessions.prefix} isolated`,
      cwd: repository,
      projectId: project.id,
      isolateWorktree: true,
      worktreeName: requestedName,
    });
    const created = await sessionResponse.json() as SessionRow;
    sessions.remember(created);
    sessionId = created.id;
    expect(created).toMatchObject({ projectId: project.id, worktreeName: requestedName });
    expect(created.worktreePath, 'an isolated session must return its real worktree path').toEqual(expect.any(String));
    worktreePath = String(created.worktreePath);
    expect(worktreePath).not.toBe(repository);
    expect((await sessions.read(created.id)) as SessionRow).toMatchObject({
      id: created.id,
      projectId: project.id,
      cwd: worktreePath,
      worktreePath,
      worktreeName: requestedName,
    });
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(originalHead);
    expect(git(repository, 'status', '--porcelain')).toBe('');

    await writeFile(path.join(worktreePath, 'tracked.txt'), 'worktree-only change\n');
    expect(git(worktreePath, 'status', '--porcelain')).toContain(' M tracked.txt');
    expect(git(repository, 'status', '--porcelain'), 'the primary project checkout must stay clean').toBe('');

    await openChanges(page, created.id);
    const resetResponse = responseFor(page, 'POST', `/agent-sessions/${created.id}/worktree/reset`);
    await page.getByTestId('worktree-reset').click();
    await page.getByTestId('worktree-confirm').click();
    await assertResponse(await resetResponse, 'POST', `/agent-sessions/${created.id}/worktree/reset`, 200);
    expect(git(worktreePath, 'status', '--porcelain')).toBe('');
    expect(await readFile(path.join(worktreePath, 'tracked.txt'), 'utf8')).toBe('baseline\n');
    expect(git(repository, 'rev-parse', 'HEAD')).toBe(originalHead);
    expect(git(repository, 'status', '--porcelain')).toBe('');

    const closed = await api!.fetch(`/agent-sessions/${encodeURIComponent(created.id)}`, { method: 'DELETE' });
    expect(closed.status, 'the owned session must close before the UI exposes worktree removal').toBe(204);
    await page.reload();
    await openChanges(page, created.id);
    await expect(page.getByTestId('worktree-remove')).toBeEnabled();
    const removeResponse = responseFor(page, 'POST', `/agent-sessions/${created.id}/worktree/remove`);
    await page.getByTestId('worktree-remove').click();
    await page.getByTestId('worktree-confirm').click();
    await assertResponse(await removeResponse, 'POST', `/agent-sessions/${created.id}/worktree/remove`, 200);
    worktreeRemoved = true;
    expect((await sessions.read(created.id)) as SessionRow).toMatchObject({
      id: created.id,
      projectId: project.id,
      cwd: worktreePath,
      worktreePath: null,
      worktreeName: null,
      worktreeBranch: null,
    });
    expect(existsSync(worktreePath), 'remove must remove the actual isolated checkout').toBe(false);
    expect(git(repository, 'worktree', 'list', '--porcelain')).not.toContain(worktreePath);
    expect(git(repository, 'rev-parse', 'HEAD')).toBe(originalHead);
    expect(git(repository, 'status', '--porcelain')).toBe('');
  } finally {
    const cleanupErrors: unknown[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { cleanupErrors.push(error); }
    if (api && sessionId && !worktreeRemoved) {
      try { await removeOwnedWorktree(api, sessions, sessionId); } catch (error) { cleanupErrors.push(error); }
    }
    try { await sessions.cleanup(); } catch (error) { cleanupErrors.push(error); }
    if (api && projectId && repository) {
      try {
        const owned = (await api.json<Project[]>('/projects?includeArchived=true'))
          .filter(row => row.id === projectId && row.name === sessions.prefix && row.cwd === repository);
        expect(owned).toHaveLength(1);
        const removed = await api.fetch(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
        expect(removed.status, 'owned project cleanup must succeed after owned session cleanup').toBe(204);
        expect((await api.json<Project[]>('/projects?includeArchived=true')).some(row => row.id === projectId)).toBe(false);
      } catch (error) { cleanupErrors.push(error); }
    }
    if (repository && cleanupErrors.length === 0) {
      try { await rm(repository, { recursive: true, force: true }); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'owned worktree qualification cleanup failed');
  }
});

test('[P0] package busy prompts retain their real WebSocket and engine transcript order @tier:no-model', async ({ page }) => {
  // Regression caught: a held first turn lets later prompt frames overwrite or reorder the engine queue.
  test.setTimeout(120_000);
  requireDisposableFixture();
  const queueStatusUrl = process.env.RHYTHM_1424_PROVIDER_STATUS_URL;
  expect(queueStatusUrl, 'UNVERIFIED: this packaged no-model tier requires the loopback #1424 queue receiver status URL').toBeTruthy();
  const providerUrl = new URL(queueStatusUrl!);
  expect(['127.0.0.1', '::1', 'localhost'], 'the queue receiver must stay loopback-only').toContain(providerUrl.hostname);

  const sessions = new OwnedRecords(page, 'sessions', 'gap-busy-queue');
  let api: ObservedApi | undefined;
  let profileId: string | undefined;
  let profileLabel: string | undefined;
  let workdir: string | undefined;

  try {
    await sessions.open();
    api = sessions.api;
    profileId = `smoke-gap-queue-${randomUUID().slice(0, 12)}`;
    profileLabel = `${sessions.prefix} scripted queue`;
    workdir = await mkdtemp('/private/tmp/rhythm-gap-busy-queue-');
    sessions.directory = workdir;
    const createdProfile = await api!.fetch('/agent-configs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: profileId,
        label: profileLabel,
        isAgent: true,
        enabled: true,
        sessionSelectable: true,
        ocAgent: profileId,
        modelProvider: 'issue1424',
        modelId: 'turn-lifecycle-scripted',
        corePermissionsJson: JSON.stringify({ '*': 'deny' }),
        systemPrompt: 'Use only the disposable scripted queue receiver.',
      }),
    });
    expect(createdProfile.status, 'the disposable scripted queue profile must be created').toBe(201);
    expect(await createdProfile.json()).toMatchObject({ id: profileId, label: profileLabel, enabled: true });
    const refreshed = await api!.fetch('/system/refresh', { method: 'POST' });
    expect(refreshed.status, 'the packaged engine must reload the disposable scripted profile').toBe(200);

    const createdSessionResponse = await api!.fetch('/agent-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profileId,
        cwd: workdir,
        name: `${sessions.prefix} ordered prompts`,
        modelMode: 'fixed',
        permissionMode: 'default',
      }),
    });
    expect(createdSessionResponse.status, 'the disposable scripted queue session must start').toBe(201);
    const session = await createdSessionResponse.json() as SessionRow;
    sessions.remember(session);
    expect(session).toMatchObject({ name: `${sessions.prefix} ordered prompts`, cwd: workdir, profileId });

    await page.reload();
    await page.getByTestId(`session-${session.id}`).click();
    const queueTags = ['QUEUE-1', 'QUEUE-2', 'QUEUE-3'];
    const prompts = queueTags.map(tag => `${sessions.prefix} ${tag}`);
    const before = await providerStatus(queueStatusUrl!);
    const requestOffset = before.requestLog.length;

    await page.evaluate(({ firstPrompt, sessionId, agentId, apiBase }) => new Promise<void>((resolve, reject) => {
      const holder = window as Window & { __gapBusyQueueSocket?: WebSocket };
      const socket = new WebSocket(`${apiBase.replace(/^http/, 'ws')}/ws/agents`);
      socket.addEventListener('open', () => {
        holder.__gapBusyQueueSocket = socket;
        socket.send(JSON.stringify({
          v: 1,
          type: 'session.input',
          id: sessionId,
          data: firstPrompt,
          agent: agentId,
          modelOverride: { providerId: 'issue1424', modelId: 'turn-lifecycle-scripted' },
        }));
        resolve();
      }, { once: true });
      socket.addEventListener('error', () => reject(new Error('the packaged WebSocket could not connect to the real API')), { once: true });
    }), { firstPrompt: prompts[0], sessionId: session.id, agentId: profileId, apiBase: API });

    await expect.poll(async () => {
      const status = await providerStatus(queueStatusUrl!);
      return status.activeRequests > 0 && status.requestLog.slice(requestOffset).some(entry => entry.user === prompts[0]);
    }, { timeout: 30_000, message: 'the first deterministic turn must be held by the real receiver before queueing later prompts' }).toBe(true);

    await page.evaluate(({ laterPrompts, sessionId, agentId }) => {
      const holder = window as Window & { __gapBusyQueueSocket?: WebSocket };
      const socket = holder.__gapBusyQueueSocket;
      if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('the owned queue socket closed before later prompts were sent');
      for (const data of laterPrompts) {
        socket.send(JSON.stringify({
          v: 1,
          type: 'session.input',
          id: sessionId,
          data,
          agent: agentId,
          modelOverride: { providerId: 'issue1424', modelId: 'turn-lifecycle-scripted' },
        }));
      }
    }, { laterPrompts: prompts.slice(1), sessionId: session.id, agentId: profileId });

    await expect.poll(async () => {
      const status = await providerStatus(queueStatusUrl!);
      return status.requestLog.slice(requestOffset)
        .filter(entry => prompts.includes(entry.user))
        .map(entry => entry.user);
    }, { timeout: 60_000, message: 'the real scripted provider must observe all three queued prompts' }).toEqual(prompts);
    const observed = await providerStatus(queueStatusUrl!);
    expect(observed.queueOrder.slice(-3)).toEqual(queueTags);
    await expect.poll(async () => {
      const messages = await engineMessages(session);
      return messages
        .filter(message => message.info.role === 'user')
        .flatMap(message => message.parts.map(part => part.text ?? ''))
        .filter(text => prompts.includes(text));
    }, { timeout: 30_000, message: 'the real engine transcript must retain the queued input order' }).toEqual(prompts);
    for (const tag of queueTags) {
      await expect(page.getByTestId('transcript').getByText(`ACK ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    }
  } finally {
    const cleanupErrors: unknown[] = [];
    try {
      await page.evaluate(() => {
        const holder = window as Window & { __gapBusyQueueSocket?: WebSocket };
        holder.__gapBusyQueueSocket?.close();
        delete holder.__gapBusyQueueSocket;
      });
    } catch (error) { cleanupErrors.push(error); }
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { cleanupErrors.push(error); }
    try { await sessions.cleanup(); } catch (error) { cleanupErrors.push(error); }
    if (api && profileId && profileLabel) {
      try {
        const profile = await api.fetch(`/agent-configs/${encodeURIComponent(profileId)}`);
        if (profile.status === 200) {
          expect(await profile.json()).toMatchObject({ id: profileId, label: profileLabel });
          const removed = await api.fetch(`/agent-configs/${encodeURIComponent(profileId)}`, { method: 'DELETE' });
          expect(removed.status, 'owned scripted queue profile cleanup must succeed').toBe(204);
        } else {
          expect(profile.status, 'owned scripted queue profile should be absent only after a successful delete').toBe(404);
        }
        const refreshed = await api.fetch('/system/refresh', { method: 'POST' });
        expect(refreshed.status, 'the packaged engine must remove the owned scripted profile after cleanup').toBe(200);
      } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'owned busy-queue qualification cleanup failed');
  }
});
