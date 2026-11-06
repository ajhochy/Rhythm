import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { UsersRepository } from '../repositories/users_repository';
import { resetProposalPluginsForTests } from '../services/org_proposal_apply_service';
import { revertProposal } from '../services/org_proposal_apply';
import { orgProposalRollbackView } from '../security/org_proposal_rollback_authority';
import { createTaskPolicyHumanFixture, type TaskPolicyHumanFixture } from './helpers/task_policy_human_fixture';

vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => true) } }));
let db: Database.Database, previousDb: ReturnType<typeof setDb>, h: TaskPolicyHumanFixture;
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-23T08:15:00.123Z'));
  db = new Database(':memory:'); db.pragma('foreign_keys = ON'); runMigrations(db); previousDb = setDb(db);
  resetProposalPluginsForTests(); h = await createTaskPolicyHumanFixture();
});
afterEach(() => { vi.restoreAllMocks(); h.dispose(); resetProposalPluginsForTests(); setDb(previousDb); db.close(); vi.useRealTimers(); });

type Field = 'prompt' | 'description' | 'agentConfigId' | 'scheduledTime' | 'cronExpression';
async function fixture(field: Field = 'prompt', prior: string | null = 'Original instructions', value = 'Applied instructions') {
  if (field === 'agentConfigId') for (const id of [prior, value]) if (id)
    new AgentConfigsRepository().insert({ id, label: id, icon: 'shield' });
  const tasks = new AgentScheduledTasksRepository();
  const task = await tasks.createAsync({ name: 'Exact owned rollback target', createdByUserId: h.actorId,
    scheduleType: field === 'cronExpression' ? 'cron' : 'daily', scheduledTime: field === 'scheduledTime' ? prior! : '07:00',
    cronExpression: field === 'cronExpression' ? prior! : undefined, timezone: 'UTC',
    prompt: field === 'prompt' ? prior! : 'Original instructions',
    description: field === 'description' ? prior ?? undefined : undefined,
    agentConfigId: field === 'agentConfigId' ? prior : null });
  const proposal = await h.proposals.createAsync({ kind: 'refine-task', risk: 'high', ownerUserId: h.actorId,
    title: 'Exact human task rollback', targetRef: `scheduled_task:${task.id}`,
    changeJson: JSON.stringify({ taskPatch: { scheduledTaskId: task.id, field, value } }) });
  const { measuring } = await h.stage(proposal);
  return { tasks, task, measuring, field, prior, value };
}
const rawTask = (id: string) => db.prepare('SELECT * FROM agent_scheduled_tasks WHERE id=?').get(id);
const rawProposal = (id: string) => db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(id);

describe('exact human task rollback adapter', () => {
  it.each([
    ['prompt', 'Original instructions', 'Applied instructions'],
    ['description', 'Original description', 'Applied description'],
    ['agentConfigId', 'prior-profile', 'applied-profile'],
    ['scheduledTime', '07:00', '09:00'],
    ['cronExpression', '0 7 * * *', '0 9 * * *'],
  ] as const)('T01 %s has an exact displayed inverse and one-use signed restoration', async (field, prior, value) => {
    const f = await fixture(field, prior, value);
    const view = orgProposalRollbackView(f.measuring, { id: h.actorId, role: 'admin' });
    expect(view.rollbackReview).toMatchObject({ action: 'rollback', targetType: 'scheduled_task', targetId: f.task.id,
      profileLabel: f.task.name, field, currentValue: value, restoredValue: prior });
    expect(view.humanRollbackChallenge?.decisionNonce).toMatch(/^org_\d+_[a-f0-9]{32}$/);
    const authority = await h.human.rollbackAuthority(f.measuring);
    expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('reverted');
    expect((await f.tasks.findByIdAsync(f.task.id))?.[field]).toBe(prior);
    expect((await h.proposals.findByIdAsync(f.measuring.id))?.status).toBe('reverted');
    const landed = rawTask(f.task.id);
    expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('human-approval-required');
    expect(rawTask(f.task.id)).toEqual(landed);
  });
  it('T02 preserves a NULL description preimage exactly', async () => {
    const f = await fixture('description', null, 'Applied description');
    expect(await h.rollback(f.measuring)).toBe('reverted');
    expect((await f.tasks.findByIdAsync(f.task.id))?.description).toBeNull();
  });
  it('T03 refuses another creator target without projecting actionable review', async () => {
    const f = await fixture();
    const other = new UsersRepository().create({ name: 'Other fixture creator', email: 'other-task@fixture.invalid' });
    db.prepare('UPDATE agent_scheduled_tasks SET created_by_user_id=? WHERE id=?').run(other.id, f.task.id);
    const view = orgProposalRollbackView(f.measuring, { id: h.actorId, role: 'admin' });
    expect(view).toMatchObject({ humanRollbackChallenge: null, rollbackReview: null, rollbackUnavailableReason: 'rollback-target-not-readable' });
    const before = rawTask(f.task.id);
    expect(await revertProposal(f.measuring)).toBe('human-approval-required');
    expect(rawTask(f.task.id)).toEqual(before);
  });
  it.each(['owner', 'field', 'next-run'] as const)('T04 stale signed task %s retires without target/proposal writes', async mode => {
    const f = await fixture(); const authority = await h.human.rollbackAuthority(f.measuring);
    if (mode === 'owner') db.prepare('UPDATE agent_scheduled_tasks SET created_by_user_id=NULL WHERE id=?').run(f.task.id);
    if (mode === 'field') await f.tasks.updateAsync(f.task.id, { prompt: 'Operator instructions' });
    if (mode === 'next-run') await f.tasks.updateAsync(f.task.id, { nextRunAt: '2026-10-24T11:00:00.000Z' });
    const before = rawTask(f.task.id), proposalBefore = rawProposal(f.measuring.id);
    expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('conflict');
    expect(rawTask(f.task.id)).toEqual(before); expect(rawProposal(f.measuring.id)).toEqual(proposalBefore);
  });
  it.each(['change', 'snapshot'] as const)('T05 stale signed proposal %s retires without target writes', async mode => {
    const f = await fixture(); const authority = await h.human.rollbackAuthority(f.measuring);
    db.prepare(`UPDATE agent_org_proposals SET ${mode === 'change' ? 'change_json' : 'before_snapshot_json'}=? WHERE id=?`)
      .run('{}', f.measuring.id);
    const before = rawTask(f.task.id), proposalBefore = rawProposal(f.measuring.id);
    expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('conflict');
    expect(rawTask(f.task.id)).toEqual(before); expect(rawProposal(f.measuring.id)).toEqual(proposalBefore);
  });
  it.each(['task-owner', 'pending-trigger', 'proposal-material', 'task-postimage'] as const)(
    'T06 actual SQL %s drift aborts both restore rows, preserving the prior exact pair', async mode => {
      const f = await fixture(); const authority = await h.human.rollbackAuthority(f.measuring);
      let reached = 0; db.function('task_restore_reached', () => { reached++; return 1; });
      const table = mode === 'task-owner' || mode === 'pending-trigger' ? 'agent_scheduled_tasks' : 'agent_org_proposals';
      const id = table === 'agent_scheduled_tasks' ? f.task.id : f.measuring.id;
      const condition = table === 'agent_scheduled_tasks' ? "NEW.prompt='Original instructions'" : "NEW.status='reverted'";
      const drift = mode === 'task-owner' ? `UPDATE agent_scheduled_tasks SET created_by_user_id=NULL WHERE id='${f.task.id}';`
        : mode === 'pending-trigger' ? `INSERT INTO pending_claude_triggers(scheduled_task_id,prompt) VALUES('${f.task.id}','Owned queued run');`
        : mode === 'proposal-material' ? `UPDATE agent_org_proposals SET change_json='{}' WHERE id='${f.measuring.id}';`
        : `UPDATE agent_scheduled_tasks SET next_run_at='2026-10-24T11:00:00.000Z' WHERE id='${f.task.id}';`;
      db.exec(`CREATE TRIGGER task_restore_drift AFTER UPDATE ON ${table} WHEN NEW.id='${id}' AND ${condition}
        BEGIN SELECT task_restore_reached(); ${drift} END;`);
      const before = rawTask(f.task.id), proposalBefore = rawProposal(f.measuring.id);
      expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('conflict');
      expect(reached).toBe(1); expect(rawTask(f.task.id)).toEqual(before); expect(rawProposal(f.measuring.id)).toEqual(proposalBefore);
      expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers WHERE scheduled_task_id=?').get(f.task.id)).toEqual({ n: 0 });
    });
  it('T07 an application grant cannot authorize the distinct rollback action', async () => {
    const f = await fixture(); const before = rawTask(f.task.id);
    const application = await h.human.authority(f.measuring);
    expect(await revertProposal(f.measuring, { rollbackAuthority: application as never })).toBe('human-approval-required');
    expect(rawTask(f.task.id)).toEqual(before);
  });
  it('T08 a legacy missing-applied-value snapshot has no actionable challenge', async () => {
    const f = await fixture(); const snapshot = JSON.parse(f.measuring.beforeSnapshotJson!); delete snapshot.expectedAppliedValue;
    db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot), f.measuring.id);
    const current = (await h.proposals.findByIdAsync(f.measuring.id))!;
    expect(orgProposalRollbackView(current, { id: h.actorId, role: 'admin' })).toMatchObject({
      humanRollbackChallenge: null, rollbackReview: null, rollbackUnavailableReason: 'rollback-unverifiable-task-snapshot' });
  });
  it('T09 changed database context cannot consume a task rollback in either database', async () => {
    const f = await fixture(); const authority = await h.human.rollbackAuthority(f.measuring), before = rawTask(f.task.id);
    const other = new Database(':memory:'); runMigrations(other); setDb(other);
    try { expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('conflict'); }
    finally { setDb(db); other.close(); }
    expect(rawTask(f.task.id)).toEqual(before); expect(rawProposal(f.measuring.id)).toMatchObject({ status: 'measuring' });
  });
});
