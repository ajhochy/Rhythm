import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, localRows } from './feature-test';
import { ensurePrimaryForPrivateActor } from './primary-read';
import { manifestPathOrNull, privateActor, withFixtureDb } from './helpers/w2-schedules-fixture';

type Capability = { lane: string; available: boolean; reason: string | null; crossProject: string };
type Status = { kind: string; conversation?: { goals: unknown[] }; context?: { codingWorkflow?: Capability } };

const title = '[AI GAP:managed-work-goal-issuance-and-capability-context] an existing project owned by a second owner, or one the actor was de-authorized from, refuses Coordinator context and capability disclosure and dispatches nothing @tier:no-model';
const UNAUTHORIZED = 'current project is not authorized for this owner';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, sessions }) => {
  // Regression caught: project access derived from catalog presence ("the project exists"), from the
  // coordinator owner column without comparing the owner, or from ANY live root chat in the project
  // (the second owner's) instead of the actor's own; an archived actor root or archived project that
  // still discloses the Coding Workflow capability; and a refused open/status that writes a
  // conversation, command, delegation or child session.
  const { manifest, api } = await privateActor();
  await sessions.open();
  const root = await ensurePrimaryForPrivateActor(page, sessions.api!) as { id: string; project_id: string };
  const nonce = randomUUID().slice(0, 8);
  const marker = `[smoke] w4 capability ${nonce}`;
  const foreignUser = { id: -1 - Number.parseInt(nonce, 16), name: `${marker} second owner`, email: `w4-capability-${nonce}@qualification.invalid` };
  const project = { id: randomUUID(), name: `${marker} foreign project` };
  const own = { id: randomUUID(), name: `${marker} actor root` };
  const foreign = { id: randomUUID(), name: `${marker} second-owner root` };
  const cwd = await mkdtemp(path.join('/private/tmp', `${marker} `));
  let seeded = false;

  const call = async (route: 'open' | 'status', sessionId: string, projectId: string) => {
    const response = await api.fetch(`/coordinator-conversations/${route}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, projectId }) });
    return { code: response.status, body: await response.json() as Status };
  };
  const refused = async (sessionId: string, why: string) => {
    for (const route of ['status', 'open'] as const)
      expect(await call(route, sessionId, project.id), `${route}: ${why}`).toEqual({ code: 404, body: { kind: 'not_found' } });
  };
  const primaryLane = async () => {
    const read = await call('status', root.id, root.project_id);
    expect(read.code, `primary status: ${read.body.kind}`).toBe(200);
    return read.body.context!.codingWorkflow!;
  };
  const conversationJson = () => localRows('SELECT coordinator_conversation_json AS j FROM agent_sessions WHERE id=?', own.id)[0]?.j;
  const sideEffects = () => ({
    delegations: localRows('SELECT count(*) AS n FROM agent_async_delegations WHERE parent_session_id IN (?,?)', own.id, foreign.id),
    sessionsInProject: localRows('SELECT id FROM agent_sessions WHERE project_id=? ORDER BY id', project.id),
    commands: localRows('SELECT count(*) AS n FROM coordinator_conversation_commands'),
  });

  try {
    withFixtureDb(manifest, db => db.transaction(() => {
      expect(db.prepare('SELECT id FROM users WHERE id=?').get(foreignUser.id)).toBeUndefined();
      seeded = true;
      const now = new Date().toISOString();
      db.prepare('INSERT INTO users (id,name,email) VALUES (?,?,?)').run(foreignUser.id, foreignUser.name, foreignUser.email);
      // A real, unarchived project whose coordinator owner is the second owner.
      db.prepare('INSERT INTO projects (id,name,cwd,created_at,coordinator_owner_user_id) VALUES (?,?,?,?,?)')
        .run(project.id, project.name, cwd, now, foreignUser.id);
      const insert = db.prepare(`INSERT INTO agent_sessions
        (id,agent_kind,profile_id,status,cwd,name,owner_user_id,project_id,is_system,category,model_mode,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,0,'chat','fixed',?,?,?)`);
      insert.run(foreign.id, 'coding-agent', 'coding-agent', 'idle', cwd, foreign.name, foreignUser.id, project.id, now, now, now);
      insert.run(own.id, 'coding-agent', 'coding-agent', 'idle', cwd, own.name, manifest.ownerUserId, project.id, now, now, now);
    })());
    const before = sideEffects();

    // Positive control: the actor's own live root is the only access proof, and it discloses exactly
    // the same server-computed capability as the actor's primary (same live roster).
    expect((await call('open', own.id, project.id)).code, 'own root opens a conversation').toBe(201);
    const opened = conversationJson();
    expect(opened, 'open persisted one conversation on the actor root').toEqual(expect.any(String));
    const allowed = await call('status', own.id, project.id);
    expect(allowed.code, `authorized status: ${allowed.body.kind}`).toBe(200);
    expect(allowed.body.kind).toBe('status');
    expect(allowed.body.context?.codingWorkflow).toEqual(await primaryLane());
    expect(allowed.body.context?.codingWorkflow?.reason).not.toBe(UNAUTHORIZED);

    // The second owner's root in the same live project grants this actor nothing.
    await refused(foreign.id, 'the second owner\'s root is not this actor\'s conversation');
    await refused(root.id, 'the actor primary cannot be re-scoped into the foreign project');
    expect(localRows('SELECT coordinator_conversation_json AS j FROM agent_sessions WHERE id=?', foreign.id),
      'a refused open never writes a conversation onto the second owner\'s root').toEqual([{ j: null }]);

    // De-authorize through the real archive action: the project still exists, is unarchived and has a
    // live second-owner root, but the actor's only access proof is gone.
    const archive = async (archived: boolean) => {
      const response = await api.fetch(`/agent-sessions/${own.id}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived }) });
      expect(response.status, `archive=${archived}`).toBe(200);
    };
    await archive(true);
    expect(localRows('SELECT archived_at IS NULL AS live FROM projects WHERE id=?', project.id)).toEqual([{ live: 1 }]);
    await refused(own.id, 'an existing foreign-owned project the actor was de-authorized from');
    expect(conversationJson(), 'a refused open/status writes nothing').toBe(opened);

    // Causality: restoring the actor's own root restores disclosure.
    await archive(false);
    expect((await call('status', own.id, project.id)).body.context?.codingWorkflow).toEqual(await primaryLane());

    // De-authorize by archiving the project itself: the actor's live root no longer authorizes it.
    const archiveProject = async (archivedAt: string | null) => {
      const response = await api.fetch(`/projects/${project.id}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archivedAt }) });
      expect(response.status, `project archivedAt=${archivedAt}`).toBe(200);
    };
    await archiveProject(new Date().toISOString());
    await refused(own.id, 'an archived project');
    await archiveProject(null);

    expect(conversationJson()).toBe(opened);
    expect(JSON.parse(String(opened)).goals, 'disclosure added no goal').toEqual([]);
    expect(sideEffects(), 'refusal and disclosure are status-only: no delegation, command or new session').toEqual(before);
  } finally {
    if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
      // Children before parents, each by exact nonce values and owner.
      db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=? AND project_id=?').run(own.id, own.name, manifest.ownerUserId, project.id);
      db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=? AND project_id=?').run(foreign.id, foreign.name, foreignUser.id, project.id);
      db.prepare('DELETE FROM projects WHERE id=? AND name=? AND coordinator_owner_user_id=?').run(project.id, project.name, foreignUser.id);
      db.prepare('DELETE FROM users WHERE id=? AND name=? AND email=?').run(foreignUser.id, foreignUser.name, foreignUser.email);
    })());
    await rm(cwd, { recursive: true });
    expect(localRows('SELECT id FROM agent_sessions WHERE id IN (?,?)', own.id, foreign.id), 'seeded sessions leaked').toEqual([]);
    expect(localRows('SELECT id FROM projects WHERE id=?', project.id)).toEqual([]);
    expect(localRows('SELECT id FROM users WHERE id=?', foreignUser.id)).toEqual([]);
  }
});
