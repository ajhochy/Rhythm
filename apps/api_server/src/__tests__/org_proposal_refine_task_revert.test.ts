import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { revertProposal, scheduledTaskFieldPatch } from '../services/org_proposal_apply';
import {
  applyProposal,
  registerProposalApplier,
  registerProposalValidator,
  resetProposalPluginsForTests,
} from '../services/org_proposal_apply_service';
import { computeNextRun } from '../services/schedule_next_run';

let db: Database.Database;

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
  resetProposalPluginsForTests();
  const { registerAllProposalAppliers } = await import('../services/org_proposal_appliers_wiring');
  registerAllProposalAppliers({ registerProposalApplier, registerProposalValidator });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T08:15:00.000Z'));
});

afterEach(() => {
  resetProposalPluginsForTests();
  vi.useRealTimers();
  db.close();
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
    prompt: 'Run the scheduled task.',
  });
  const proposals = new AgentOrgProposalsRepository();
  const proposal = await proposals.createAsync({
    kind: 'refine-task',
    risk: 'high',
    title: `Restore ${input.field} timing`,
    changeJson: JSON.stringify({
      taskPatch: { scheduledTaskId: task.id, field: input.field, value: input.changedValue },
    }),
    dedupKey: `timing-revert:${input.field}`,
  });
  const applyResult = await applyProposal(proposal);
  const postApply = await tasks.findByIdAsync(task.id);
  const applied = await proposals.updateStatusAsync(proposal.id, 'applied', {
    beforeSnapshotJson: applyResult.beforeSnapshotJson,
    changeJson: applyResult.changeJson,
  });
  const measuring = await proposals.updateStatusAsync(applied!.id, 'measuring');
  const outcome = await revertProposal(measuring!);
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
  const task = await tasks.createAsync({
    name: `Scalar ${input.field}`,
    description: input.field === 'description' ? input.originalValue : undefined,
    scheduleType: 'daily',
    scheduledTime: '08:00',
    timezone: 'UTC',
    prompt: input.field === 'prompt' ? input.originalValue : 'Run the scheduled task.',
    agentConfigId: input.field === 'agentConfigId' ? input.originalValue : null,
  });
  const proposals = new AgentOrgProposalsRepository();
  const proposal = await proposals.createAsync({
    kind: 'refine-task',
    risk: 'high',
    title: `Restore ${input.field} scalar`,
    changeJson: JSON.stringify({
      taskPatch: { scheduledTaskId: task.id, field: input.field, value: input.changedValue },
    }),
    dedupKey: `scalar-revert:${input.field}`,
  });
  const applyResult = await applyProposal(proposal);
  const applied = await proposals.updateStatusAsync(proposal.id, 'applied', {
    beforeSnapshotJson: applyResult.beforeSnapshotJson,
    changeJson: applyResult.changeJson,
  });
  const measuring = await proposals.updateStatusAsync(applied!.id, 'measuring');
  await tasks.updateAsync(task.id, scheduledTaskFieldPatch(input.field, input.operatorValue));
  const outcome = await revertProposal(measuring!);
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
      prompt: 'Run the scheduled task.',
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      kind: 'refine-task', risk: 'high', title: 'Move manual timing',
      changeJson: JSON.stringify({
        taskPatch: { scheduledTaskId: task.id, field: 'scheduledTime', value: '09:00' },
      }),
      dedupKey: 'manual-timing-revert',
    });
    const applyResult = await applyProposal(proposal);
    const applied = await proposals.updateStatusAsync(proposal.id, 'applied', {
      beforeSnapshotJson: applyResult.beforeSnapshotJson,
      changeJson: applyResult.changeJson,
    });
    const measuring = await proposals.updateStatusAsync(applied!.id, 'measuring');
    const queued = await tasks.queueNowAsync(task.id);

    expect(await revertProposal(measuring!)).toBe('conflict');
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
      kind: 'refine-task',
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
    const outcome = await revertProposal(measuring!);

    expect(outcome).toBe('conflict');
    expect((await tasks.findByIdAsync(task.id))?.prompt).toBe('Applied prompt');
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('measuring');
  });
});
