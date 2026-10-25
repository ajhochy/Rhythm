import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { errorHandler } from '../middleware/error_handler';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { ProjectsRepository } from '../repositories/projects_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import { agentSessionsRouter } from '../routes/agent_sessions_routes';
import { startTestServer } from './helpers/real_server';

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function insertProject(cwd: string) {
  return new ProjectsRepository().insert({
    name: '[smoke] worktree project scope',
    cwd,
    icon: null,
    vcs: { vcsRoot: null, vcsBranch: null, vcsDirty: false, vcsCheckedAt: null },
  });
}

describe('coverage gap — delegated worktree project binding', () => {
  let db: ReturnType<typeof makeDb>;

  beforeEach(() => {
    db = makeDb();
    setDb(db);
  });

  afterEach(() => {
    db.close();
  });

  // Regression caught: replayed child events move an isolated child out of its parent project group or clobber its worktree identity.
  it('keeps an externally located delegated worktree in its parent project group across a replay', () => {
    const repo = new AgentSessionsRepository();
    const primaryCwd = '/private/tmp/gap-worktree-project-primary';
    const childCwd = '/private/tmp/gap-worktree-project-child';
    const project = insertProject(primaryCwd);
    const owner = new UsersRepository().create({
      name: 'Gap Worktree Owner',
      email: 'gap-worktree-owner@example.test',
    });
    const parent = repo.insert({
      agentKind: 'manager' as never,
      taskId: null,
      cwd: primaryCwd,
      name: 'parent in selected project',
      projectId: project.id,
      ownerUserId: owner.id,
      mcpRole: 'manager',
    });
    repo.setSdkSessionId(parent.id, 'sdk-gap-worktree-parent');
    repo.setWorktree(parent.id, {
      name: 'manager-worktree',
      path: primaryCwd,
      branch: 'main',
    });

    const child = repo.upsertChildSession(
      'sdk-gap-worktree-child',
      'sdk-gap-worktree-parent',
      'Async delegation: specialist (@specialist subagent)',
      childCwd,
    );
    expect(child, 'the server must persist a child once its parent SDK identity is known').not.toBeNull();
    repo.setWorktree(child!.id, {
      name: 'child-worktree',
      path: childCwd,
      branch: 'agent/gap-worktree-child',
    });

    const replay = repo.upsertChildSession(
      'sdk-gap-worktree-child',
      'sdk-gap-worktree-parent',
      'Async delegation: specialist (@specialist subagent)',
      primaryCwd,
    );

    expect(replay).toMatchObject({
      id: child!.id,
      cwd: childCwd,
      projectId: project.id,
      worktreeName: 'child-worktree',
      worktreePath: childCwd,
      worktreeBranch: 'agent/gap-worktree-child',
    });
    expect(db.prepare(
      `SELECT cwd, project_id, worktree_name, worktree_path, worktree_branch
         FROM agent_sessions WHERE id = ?`,
    ).get(child!.id)).toEqual({
      cwd: childCwd,
      project_id: project.id,
      worktree_name: 'child-worktree',
      worktree_path: childCwd,
      worktree_branch: 'agent/gap-worktree-child',
    });

    const projectSessions = repo.listByProject(project.id);
    expect(projectSessions).toHaveLength(1);
    expect(projectSessions[0]).toMatchObject({ id: parent.id, projectId: project.id });
    expect(projectSessions[0].children).toEqual([
      expect.objectContaining({
        id: child!.id,
        cwd: childCwd,
        projectId: project.id,
        worktreePath: childCwd,
      }),
    ]);
    expect(repo.listByProject(null)).toEqual([]);
  });
});

describe('coverage gap — worktree control route boundaries', () => {
  let db: ReturnType<typeof makeDb>;
  let baseUrl: string;
  let close: () => Promise<void>;

  beforeEach(async () => {
    db = makeDb();
    setDb(db);
    const app = express();
    app.use(express.json());
    app.use('/agent-sessions', agentSessionsRouter);
    app.use(errorHandler);
    ({ baseUrl, close } = await startTestServer(app));
  });

  afterEach(async () => {
    await close();
    db.close();
  });

  // Regression caught: a signed-in user can invoke destructive worktree controls against another user's isolated session.
  it('hides foreign worktree controls and leaves the foreign durable identity unchanged', async () => {
    const users = new UsersRepository();
    const owner = users.create({ name: 'Worktree Owner', email: 'worktree-owner@example.test' });
    const stranger = users.create({ name: 'Worktree Stranger', email: 'worktree-stranger@example.test' });
    const strangerAuth = await new SessionsRepository().createAsync(stranger.id);
    const project = insertProject('/private/tmp/gap-worktree-owner-primary');
    const repo = new AgentSessionsRepository();
    const foreign = repo.insert({
      agentKind: 'claude-code',
      taskId: null,
      cwd: '/private/tmp/gap-worktree-owner-child',
      name: 'owner worktree session',
      projectId: project.id,
      ownerUserId: owner.id,
    });
    repo.setWorktree(foreign.id, {
      name: 'owner-child',
      path: '/private/tmp/gap-worktree-owner-child',
      branch: 'agent/owner-child',
    });
    const headers = {
      Authorization: `Bearer ${strangerAuth.token}`,
      'Content-Type': 'application/json',
    };

    for (const action of ['reset', 'remove']) {
      const response = await fetch(`${baseUrl}/agent-sessions/${foreign.id}/worktree/${action}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'NOT_FOUND', message: 'AgentSession not found' },
      });
    }

    expect(repo.findById(foreign.id)).toMatchObject({
      projectId: project.id,
      cwd: '/private/tmp/gap-worktree-owner-child',
      worktreeName: 'owner-child',
      worktreePath: '/private/tmp/gap-worktree-owner-child',
      worktreeBranch: 'agent/owner-child',
    });
  });

  // Regression caught: reset/remove reports false success for an ordinary session instead of a bounded, retryable error.
  it('returns the same bounded error for both controls when the owned session has no worktree', async () => {
    const owner = new UsersRepository().create({
      name: 'Unisolated Worktree Owner',
      email: 'unisolated-worktree-owner@example.test',
    });
    const auth = await new SessionsRepository().createAsync(owner.id);
    const repo = new AgentSessionsRepository();
    const session = repo.insert({
      agentKind: 'claude-code',
      taskId: null,
      cwd: '/private/tmp/gap-worktree-unisolated',
      name: 'ordinary session',
      ownerUserId: owner.id,
    });
    const headers = {
      Authorization: `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
    };

    for (const action of ['reset', 'remove']) {
      const response = await fetch(`${baseUrl}/agent-sessions/${session.id}/worktree/${action}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: 'BAD_REQUEST',
          message: 'Session is not running in an isolated worktree',
        },
      });
    }

    expect(repo.findById(session.id)).toMatchObject({
      id: session.id,
      cwd: '/private/tmp/gap-worktree-unisolated',
      worktreeName: null,
      worktreePath: null,
      worktreeBranch: null,
    });
  });
});
