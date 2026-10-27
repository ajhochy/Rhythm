import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, localRows } from './feature-test';
import { ensurePrimaryForPrivateActor } from './primary-read';
import { manifestPathOrNull, privateActor, type Profile } from './helpers/w2-schedules-fixture';

type Capability = { lane: string; available: boolean; reason: string | null; crossProject: string };
type Status = { kind: string; conversation?: { goals: unknown[] }; context?: { codingWorkflow?: Capability } };

const title = '[AI GAP:managed-work-goal-issuance-and-capability-context] the server-generated Coordinator context discloses the Coding Workflow lane from the live roster and project authorization, and disclosure dispatches nothing @tier:no-model';
const MANAGER = 'workflow-orchestrator';
const REVIEWER = 'verification-gate';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, sessions }) => {
  // Bugs caught: a capability line cached from an earlier roster (stale "available" after the
  // reviewer is disabled or the manager loses its delegate grant); a reason that names the wrong
  // profile; context disclosed for a project the owner is not authorized for; and a status read
  // that creates a goal, delegation, command or child session.
  const { api } = await privateActor();
  await sessions.open();
  const root = await ensurePrimaryForPrivateActor(page, sessions.api!) as { id: string; project_id: string };
  const scope = { sessionId: String(root.id), projectId: String(root.project_id) };
  const status = async (body = scope) => {
    const response = await api.fetch('/coordinator-conversations/status', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { code: response.status, body: await response.json() as Status };
  };
  const lane = async () => {
    const read = await status();
    expect(read.code, `status read: ${read.body.kind}`).toBe(200);
    expect(read.body.kind).toBe('status');
    return read.body.context?.codingWorkflow;
  };
  const sideEffects = () => ({
    delegations: localRows('SELECT count(*) AS n FROM agent_async_delegations WHERE parent_session_id=?', scope.sessionId),
    children: localRows('SELECT count(*) AS n FROM agent_sessions WHERE parent_session_id=?', scope.sessionId),
    commands: localRows('SELECT count(*) AS n FROM coordinator_conversation_commands'),
  });
  const profiles: Record<string, Profile> = { [MANAGER]: await api.json<Profile>(`/agent-configs/${MANAGER}`), [REVIEWER]: await api.json<Profile>(`/agent-configs/${REVIEWER}`) };
  for (const profile of Object.values(profiles)) expect(profile.label, 'only seeded synthetic roster profiles may change').toMatch(/^\[smoke\]/);
  const edit = async (id: string, patch: Record<string, unknown>) => {
    const current = await api.json<Profile>(`/agent-configs/${id}`);
    const response = await api.fetch(`/agent-configs/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.revision, ...patch }) });
    expect(response.status, `edit ${id}`).toBe(200);
  };
  const before = sideEffects();
  const goalsBefore = (await status()).body.conversation?.goals.length;
  try {
    await edit(MANAGER, { enabled: true, allowedDelegatesJson: JSON.stringify([REVIEWER]) });
    await edit(REVIEWER, { enabled: true });
    expect(await lane()).toEqual({ lane: 'coding_workflow', available: true, reason: null, crossProject: 'unsupported' });

    await edit(REVIEWER, { enabled: false });
    expect(await lane(), 'an inactive reviewer closes the lane on the very next context').toEqual({
      lane: 'coding_workflow', available: false, reason: `agent disabled: '${REVIEWER}'`, crossProject: 'unsupported' });

    await edit(REVIEWER, { enabled: true });
    await edit(MANAGER, { allowedDelegatesJson: '[]' });
    expect(await lane()).toEqual({ lane: 'coding_workflow', available: false,
      reason: `manager '${MANAGER}' may not delegate to '${REVIEWER}'`, crossProject: 'unsupported' });

    await edit(MANAGER, { enabled: false, allowedDelegatesJson: JSON.stringify([REVIEWER]) });
    expect(await lane()).toEqual({ lane: 'coding_workflow', available: false,
      reason: `agent disabled: '${MANAGER}'`, crossProject: 'unsupported' });

    await edit(MANAGER, { enabled: true });
    expect((await lane())?.available, 'the lane reopens once the roster is whole again').toBe(true);

    // A project the owner is not authorized for discloses no context at all.
    const foreign = await status({ sessionId: scope.sessionId, projectId: randomUUID() });
    expect(foreign.code).toBe(404);
    expect(foreign.body).toEqual({ kind: 'not_found' });

    expect(sideEffects(), 'capability disclosure is status-only: no goal, delegation, command or child').toEqual(before);
    expect((await status()).body.conversation?.goals.length).toBe(goalsBefore);
  } finally {
    for (const id of [MANAGER, REVIEWER]) {
      const original = profiles[id];
      await edit(id, { enabled: original.enabled, allowedDelegatesJson: original.allowedDelegatesJson });
      expect(await api.json<Profile>(`/agent-configs/${id}`)).toMatchObject({ enabled: original.enabled,
        allowedDelegatesJson: original.allowedDelegatesJson });
    }
  }
});
