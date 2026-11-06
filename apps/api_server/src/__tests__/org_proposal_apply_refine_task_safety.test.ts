import { createOrgProposalApplicationHuman, type OrgProposalApplicationHuman } from './helpers/org_proposal_application_human';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import {
  applyApprovedProposalAsync,
  registerProposalApplier,
  registerProposalValidator,
  resetProposalPluginsForTests,
} from '../services/org_proposal_apply_service';
import { registerAllProposalAppliers } from '../services/org_proposal_appliers_wiring';

let db: Database.Database;

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
  resetProposalPluginsForTests();
  human = await createOrgProposalApplicationHuman(1);
  registerAllProposalAppliers({ registerProposalApplier, registerProposalValidator });
});

afterEach(() => {
  human?.restore();
  resetProposalPluginsForTests();
  db.close();
});

async function createRefineTaskProposal(input: {
  taskId: string;
  field: 'prompt' | 'scheduledTime' | 'cronExpression';
  value: string;
}) {
  return await new AgentOrgProposalsRepository().createAsync({
    kind: 'refine-task',
    risk: 'high',
    title: `Refine ${input.field}`,
    targetRef: `scheduled_task:${input.taskId}`,
    changeJson: JSON.stringify({
      taskPatch: {
        scheduledTaskId: input.taskId,
        field: input.field,
        value: input.value,
      },
    }),
    dedupKey: `refine-task-safety:${input.taskId}:${input.field}`,
  });
}

describe('refine-task apply safety', () => {
  it('does not mark a proposal applied when its target is deleted after the applier reads it', async () => {
    // Bug this catches: a deleted task made updateAsync return null, but the applier still advanced its proposal to measuring.
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'Deletion race target',
      scheduleType: 'daily',
      scheduledTime: '08:00',
      timezone: 'UTC',
      nextRunAt: '2026-10-24T08:00:00.000Z',
      prompt: 'Original instructions',
    });
    const proposal = await createRefineTaskProposal({
      taskId: task.id,
      field: 'prompt',
      value: 'Revised instructions',
    });

    db.exec(`
      CREATE TRIGGER delete_refine_task_before_update
      BEFORE UPDATE ON agent_scheduled_tasks
      WHEN OLD.id = '${task.id}'
      BEGIN
        DELETE FROM agent_scheduled_tasks WHERE id = OLD.id;
        SELECT RAISE(IGNORE);
      END;
    `);

    const outcome = await approve({
      proposal,
      decidedByUserId: 1,
    }).catch(() => null);
    const persisted = await new AgentOrgProposalsRepository().findByIdAsync(proposal.id);

    expect(outcome?.kind).not.toBe('applied');
    expect(persisted?.status).toMatch(/^(failed|reconciliation-required)$/);
    expect(await tasks.findByIdAsync(task.id)).toBeNull();
  });

  it.each([
    {
      field: 'scheduledTime' as const,
      originalValue: '08:00',
      invalidValue: '99:99',
      scheduleType: 'daily',
      taskInput: { scheduledTime: '08:00' },
    },
    {
      field: 'cronExpression' as const,
      originalValue: '0 8 * * *',
      invalidValue: 'not-a-cron',
      scheduleType: 'cron',
      taskInput: { cronExpression: '0 8 * * *' },
    },
  ])('rejects invalid legacy $field timing without disabling the schedule', async ({
    field,
    originalValue,
    invalidValue,
    scheduleType,
    taskInput,
  }) => {
    // Bug this catches: legacy approved timing patches persisted next_run_at NULL and silently removed enabled schedules from findDueAsync.
    const tasks = new AgentScheduledTasksRepository();
    const nextRunAt = '2026-10-24T08:00:00.000Z';
    const task = await tasks.createAsync({
      name: `Invalid ${field} target`,
      scheduleType,
      timezone: 'UTC',
      nextRunAt,
      prompt: 'Run this safely.',
      ...taskInput,
    });
    const proposal = await createRefineTaskProposal({
      taskId: task.id,
      field,
      value: invalidValue,
    });

    const outcome = await approve({ proposal, decidedByUserId: 1 });
    const persistedTask = await tasks.findByIdAsync(task.id);
    const persistedProposal = await new AgentOrgProposalsRepository().findByIdAsync(proposal.id);

    expect(outcome).toMatchObject({ kind: 'conflict' });
    expect(persistedTask?.[field]).toBe(originalValue);
    expect(persistedTask?.nextRunAt).toBe(nextRunAt);
    expect(persistedProposal?.status).toBe('proposed');
  });
});

async function approve(input: Parameters<typeof applyApprovedProposalAsync>[0]) {
  return applyApprovedProposalAsync({ ...input, authority: await human.authority(input.proposal) });
}

let human: OrgProposalApplicationHuman;
