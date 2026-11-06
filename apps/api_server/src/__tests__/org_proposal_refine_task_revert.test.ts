import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { revertProposal, scheduledTaskFieldPatch } from '../services/org_proposal_apply';
import { resetProposalPluginsForTests } from '../services/org_proposal_apply_service';
import { createTaskPolicyHumanFixture, type TaskPolicyHumanFixture } from './helpers/task_policy_human_fixture';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { orgProposalRollbackView } from '../security/org_proposal_rollback_authority';
import { computeNextRun } from '../services/schedule_next_run';

let db: Database.Database;
let previousDb: ReturnType<typeof setDb>;
let h: TaskPolicyHumanFixture;
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => true) } }));

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  previousDb = setDb(db);
  resetProposalPluginsForTests();
  h = await createTaskPolicyHumanFixture();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T08:15:00.000Z'));
});

afterEach(() => {
  resetProposalPluginsForTests();
  vi.useRealTimers();
  h.dispose(); setDb(previousDb); db.close();
});

async function applyAndStageTimingProposal(input: {
  field: 'cronExpression' | 'scheduledTime';
  originalValue: string;
  changedValue: string;
  scheduleType: 'cron' | 'daily';
}) {
  const tasks = new AgentScheduledTasksRepository();
  const task = await tasks.createAsync({
    name: `Timing ${input.field}`,
    scheduleType: input.scheduleType,
    cronExpression: input.field === 'cronExpression' ? input.originalValue : undefined,
    scheduledTime: input.field === 'scheduledTime' ? input.originalValue : undefined,
    timezone: 'UTC',
    createdByUserId: h.actorId, prompt: 'Run the scheduled task.',
  });
  const proposals = new AgentOrgProposalsRepository();
  const proposal = await proposals.createAsync({
    ownerUserId: h.actorId, kind: 'refine-task',
    risk: 'high',
    title: `Restore ${input.field} timing`,
    changeJson: JSON.stringify({
      taskPatch: { scheduledTaskId: task.id, field: input.field, value: input.changedValue },
    }),
    dedupKey: `timing-revert:${input.field}`,
  });
  const { measuring } = await h.stage(proposal);
  const postApply = await tasks.findByIdAsync(task.id);
  const outcome = await h.rollback(measuring);
  const restored = await tasks.findByIdAsync(task.id);
  return { outcome, postApply: postApply!, restored: restored! };
}

async function applyAndStageScalarProposal(input: {
  field: 'prompt' | 'description' | 'agentConfigId';
  originalValue: string;
  changedValue: string;
  operatorValue: string;
}) {
  const tasks = new AgentScheduledTasksRepository();
  if (input.field === 'agentConfigId') for (const id of [input.originalValue, input.changedValue, input.operatorValue])
    new AgentConfigsRepository().insert({ id, label: id, icon: 'shield' });
  const task = await tasks.createAsync({
    createdByUserId: h.actorId, name: `Scalar ${input.field}`,
    description: input.field === 'description' ? input.originalValue : undefined,
    scheduleType: 'daily',
    scheduledTime: '08:00',
    timezone: 'UTC',
    prompt: input.field === 'prompt' ? input.originalValue : 'Run the scheduled task.',
    agentConfigId: input.field === 'agentConfigId' ? input.originalValue : null,
  });
  const proposals = new AgentOrgProposalsRepository();
  const proposal = await proposals.createAsync({
    ownerUserId: h.actorId, kind: 'refine-task',
    risk: 'high',
    title: `Restore ${input.field} scalar`,
    changeJson: JSON.stringify({
      taskPatch: { scheduledTaskId: task.id, field: input.field, value: input.changedValue },
    }),
    dedupKey: `scalar-revert:${input.field}`,
  });
  const { measuring } = await h.stage(proposal);
  const authority = await h.human.rollbackAuthority(measuring);
  await tasks.updateAsync(task.id, scheduledTaskFieldPatch(input.field, input.operatorValue));
  const outcome = await revertProposal(measuring, { rollbackAuthority: authority });
  return { outcome, proposalId: proposal.id, taskId: task.id };
}

describe('refine-task timing revert', () => {
  it('recomputes next_run_at when reverting a cron expression', async () => {
    // Bug this catches: reverting a cron proposal restored the text but retained the post-apply next_run_at.
    const { outcome, postApply, restored } = await applyAndStageTimingProposal({
      field: 'cronExpression', originalValue: '0 7 * * *', changedValue: '0 9 * * *', scheduleType: 'cron',
    });

    expect(outcome).toBe('reverted');
    expect(restored.cronExpression).toBe('0 7 * * *');
    expect(restored.nextRunAt).toBe(computeNextRun({
      scheduleType: restored.scheduleType,
      scheduledTime: restored.scheduledTime,
      scheduledDay: restored.scheduledDay,
      cronExpression: restored.cronExpression,
      runAt: restored.runAt,
      timezone: restored.timezone,
    }));
    expect(restored.nextRunAt).not.toBe(postApply.nextRunAt);
  });

  it('recomputes next_run_at when reverting a scheduled time', async () => {
    // Bug this catches: reverting a scheduled-time proposal restored the text but retained the post-apply next_run_at.
    const { outcome, postApply, restored } = await applyAndStageTimingProposal({
      field: 'scheduledTime', originalValue: '07:00', changedValue: '09:00', scheduleType: 'daily',
    });

    expect(outcome).toBe('reverted');
    expect(restored.scheduledTime).toBe('07:00');
    expect(restored.nextRunAt).toBe(computeNextRun({
      scheduleType: restored.scheduleType,
      scheduledTime: restored.scheduledTime,
      scheduledDay: restored.scheduledDay,
      cronExpression: restored.cronExpression,
      runAt: restored.runAt,
      timezone: restored.timezone,
    }));
    expect(restored.nextRunAt).not.toBe(postApply.nextRunAt);
  });

  it('preserves a queued Trigger Now run instead of replacing its immediate next_run_at', async () => {
    // Bug this catches: timing revert stranded a manually queued run behind a future recurrence.
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'Manual timing revert', scheduleType: 'daily', scheduledTime: '07:00', timezone: 'UTC',
      createdByUserId: h.actorId, prompt: 'Run the scheduled task.',
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      ownerUserId: h.actorId, kind: 'refine-task', risk: 'high', title: 'Move manual timing',
      changeJson: JSON.stringify({
        taskPatch: { scheduledTaskId: task.id, field: 'scheduledTime', value: '09:00' },
      }),
      dedupKey: 'manual-timing-revert',
    });
    const { measuring } = await h.stage(proposal);
    const authority = await h.human.rollbackAuthority(measuring);
    const queued = await tasks.queueNowAsync(task.id);

    expect(await revertProposal(measuring, { rollbackAuthority: authority })).toBe('conflict');
    expect(orgProposalRollbackView(measuring, { id: h.actorId, role: 'admin' })).toMatchObject({
      humanRollbackChallenge: null, rollbackReview: null, rollbackUnavailableReason: 'rollback-task-run-pending',
    });
    const preserved = await tasks.findByIdAsync(task.id);
    expect(preserved).toMatchObject({
      scheduledTime: '09:00',
      lastRunStatus: 'queued',
      nextRunAt: queued!.nextRunAt,
    });
    expect((await tasks.findDueAsync()).map((due) => due.id)).toContain(task.id);
    await expect(proposals.findByIdAsync(proposal.id)).resolves.toMatchObject({ status: 'measuring' });
  });

  it.each([
    { field: 'prompt' as const, originalValue: 'Original prompt', changedValue: 'Applied prompt', operatorValue: 'Operator prompt' },
    { field: 'description' as const, originalValue: 'Original description', changedValue: 'Applied description', operatorValue: 'Operator description' },
    { field: 'agentConfigId' as const, originalValue: 'original-agent', changedValue: 'applied-agent', operatorValue: 'operator-agent' },
  ])('does not overwrite an operator $field edit during revert', async (input) => {
    // Bug this catches: scalar refine-task reverts restored the old value over a later operator edit.
    const { outcome, proposalId, taskId } = await applyAndStageScalarProposal(input);
    const task = await new AgentScheduledTasksRepository().findByIdAsync(taskId);
    const proposal = await new AgentOrgProposalsRepository().findByIdAsync(proposalId);

    expect(outcome).toBe('conflict');
    expect(task?.[input.field]).toBe(input.operatorValue);
    expect(proposal?.status).toBe('measuring');
  });

  it('refuses a legacy scalar snapshot without its applied-value fence', async () => {
    // Bug this catches: a legacy refine-task snapshot without expectedAppliedValue silently overwrote live task state.
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'Legacy scalar fence',
      scheduleType: 'daily',
      scheduledTime: '08:00',
      timezone: 'UTC',
      prompt: 'Applied prompt',
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      ownerUserId: h.actorId, kind: 'refine-task',
      risk: 'high',
      title: 'Legacy prompt revert',
      changeJson: JSON.stringify({
        taskPatch: { scheduledTaskId: task.id, field: 'prompt', value: 'Applied prompt' },
      }),
      dedupKey: 'legacy-scalar-revert',
    });
    const approved = await proposals.updateStatusAsync(proposal.id, 'approved');
    const applied = await proposals.updateStatusAsync(approved!.id, 'applied', {
      beforeSnapshotJson: JSON.stringify({
        scheduledTaskId: task.id,
        field: 'prompt',
        priorValue: 'Original prompt',
      }),
    });
    const measuring = await proposals.updateStatusAsync(applied!.id, 'measuring');
    const view = orgProposalRollbackView(measuring!, { id: h.actorId, role: 'admin' });
    expect(view).toMatchObject({ humanRollbackChallenge: null, rollbackReview: null, rollbackUnavailableReason: 'rollback-unverifiable-task-snapshot' });
    const outcome = await revertProposal(measuring!);

    expect(outcome).toBe('human-approval-required');
    expect((await tasks.findByIdAsync(task.id))?.prompt).toBe('Applied prompt');
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('measuring');
  });
});
