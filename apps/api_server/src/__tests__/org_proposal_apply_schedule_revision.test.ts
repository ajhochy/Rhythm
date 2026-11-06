import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runScheduledAgent, resetRunStarted, waitForRunStarted, signalRunStarted } = vi.hoisted(() => {
  let resolveRunStarted!: () => void;
  let runStarted!: Promise<void>;
  const resetRunStarted = () => {
    runStarted = new Promise<void>((resolve) => { resolveRunStarted = resolve; });
  };
  resetRunStarted();
  return {
    runScheduledAgent: vi.fn(),
    resetRunStarted,
    waitForRunStarted: () => runStarted,
    signalRunStarted: () => resolveRunStarted(),
  };
});

vi.mock('../services/agent_runner', () => ({
  run: runScheduledAgent,
  _activeRunCount: () => 0,
}));

vi.mock('../services/opencode_engine', () => ({
  opencodeClient: {
    get isReady() { return true; },
    listMcp: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../services/post_apply_lifecycle', () => ({
  sweepPostApplyLifecycleAsync: vi.fn().mockResolvedValue(undefined),
}));

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { UsersRepository } from '../repositories/users_repository';
import { revertProposal } from '../services/org_proposal_apply';
import { computeNextRun } from '../services/schedule_next_run';
import { env } from '../config/env';
import { createTaskPolicyHumanFixture, type TaskPolicyHumanFixture } from './helpers/task_policy_human_fixture';
import { resetProposalPluginsForTests } from '../services/org_proposal_apply_service';

let db: Database.Database;
let previousDb: ReturnType<typeof setDb>;
let h: TaskPolicyHumanFixture;

function nextRunFor(task: Awaited<ReturnType<AgentScheduledTasksRepository['findByIdAsync']>> & {}) {
  if (!task) throw new Error('Expected scheduled task');
  return computeNextRun({
    scheduleType: task.scheduleType,
    scheduledTime: task.scheduledTime,
    scheduledDay: task.scheduledDay,
    cronExpression: task.cronExpression,
    runAt: task.runAt,
    timezone: task.timezone,
  });
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  previousDb = setDb(db);
  resetProposalPluginsForTests(); h = await createTaskPolicyHumanFixture();
  resetRunStarted();
  runScheduledAgent.mockReset();
  process.env.AGENT_SCHEDULER_IGNORE_POWER_STATE = '1';
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AGENT_SCHEDULER_IGNORE_POWER_STATE;
  h.dispose(); resetProposalPluginsForTests(); setDb(previousDb); db.close();
});

describe('refine-task timing revision fences', () => {
  it('leaves a later operator timing edit intact when a revert races it', async () => {
    // Bug this catches: timing revert overwrote a newer operator schedule and derived next_run_at from stale state.
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      createdByUserId: h.actorId, name: 'Daily timing race', scheduleType: 'daily', scheduledTime: '08:00',
      timezone: 'UTC', prompt: 'Run the timing race.',
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposed = await proposals.createAsync({
      ownerUserId: h.actorId, kind: 'refine-task', risk: 'high', title: 'Move daily timing',
      changeJson: JSON.stringify({ taskPatch: { scheduledTaskId: task.id, field: 'scheduledTime', value: '09:00' } }),
    });
    const { measuring } = await h.stage(proposed);
    const authority = await h.human.rollbackAuthority(measuring);

    const afterApproval = await tasks.findByIdAsync(task.id);
    await tasks.updateAsync(task.id, {
      scheduledTime: '10:00',
      nextRunAt: nextRunFor({ ...afterApproval!, scheduledTime: '10:00' }),
    });

    expect(await revertProposal(measuring, { rollbackAuthority: authority })).toBe('conflict');
    const settled = await tasks.findByIdAsync(task.id);
    expect(settled?.scheduledTime).toBe('10:00');
    expect(new Date(settled!.nextRunAt!).getUTCHours()).toBe(10);
    expect((await proposals.findByIdAsync(proposed.id))?.status).toBe('measuring');
  });

  it('uses the dispatch recurrence after an in-flight schedule edit without abandoning the run', async () => {
    // Bug this catches: completion fencing stranded a running task; stale recurrence is the accepted single-process limitation.
    let resolveRun!: (value: { status: 'done'; sessionId: string }) => void;
    runScheduledAgent.mockImplementation(() => {
      signalRunStarted();
      return new Promise((resolve) => { resolveRun = resolve; });
    });
    const owner = new UsersRepository().create({
      name: 'Schedule race owner', email: 'schedule-race@example.test', role: 'admin',
    });
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'In-flight timing race', scheduleType: 'daily', scheduledTime: '08:00', timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 60_000).toISOString(), prompt: 'Run once.', createdByUserId: owner.id,
    });

    const localSpy = vi.spyOn(env, 'agentLocal', 'get').mockReturnValue(true);
    const { startAgentSchedulerJob } = await import('../services/agentSchedulerService');
    const job = startAgentSchedulerJob();
    job?.stop();
    await waitForRunStarted();

    const running = await tasks.findByIdAsync(task.id);
    await tasks.updateAsync(task.id, {
      scheduledTime: '09:00',
      nextRunAt: nextRunFor({ ...running!, scheduledTime: '09:00' }),
    });
    resolveRun({ status: 'done', sessionId: '' });

    await vi.waitFor(async () => {
      expect((await tasks.findByIdAsync(task.id))?.lastRunStatus).not.toBe('running');
    });
    const settled = await tasks.findByIdAsync(task.id);
    expect(settled?.scheduledTime).toBe('09:00');
    expect(new Date(settled!.nextRunAt!).getUTCHours()).toBe(8);
    localSpy.mockRestore();
  });

  it('uses the dispatch recurrence after a claim-time schedule edit without abandoning the run', async () => {
    // Bug this catches: completion fencing stranded a running task; stale recurrence is the accepted single-process limitation.
    let resolveRun!: (value: { status: 'done'; sessionId: string }) => void;
    runScheduledAgent.mockImplementation(() => {
      signalRunStarted();
      return new Promise((resolve) => { resolveRun = resolve; });
    });
    const owner = new UsersRepository().create({
      name: 'Pre-capture race owner', email: 'pre-capture-race@example.test', role: 'admin',
    });
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'Pre-capture timing race', scheduleType: 'daily', scheduledTime: '08:00', timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 60_000).toISOString(), prompt: 'Run once.', createdByUserId: owner.id,
    });
    db.exec(`
      CREATE TRIGGER change_schedule_during_scheduler_claim
      AFTER UPDATE ON agent_scheduled_tasks
      WHEN NEW.id = '${task.id}' AND NEW.last_run_status = 'running'
      BEGIN
        UPDATE agent_scheduled_tasks
        SET scheduled_time = '09:00', next_run_at = '2026-10-24T09:00:00.000Z'
        WHERE id = NEW.id;
      END;
    `);

    const localSpy = vi.spyOn(env, 'agentLocal', 'get').mockReturnValue(true);
    const { startAgentSchedulerJob } = await import('../services/agentSchedulerService');
    const job = startAgentSchedulerJob();
    job?.stop();
    await waitForRunStarted();
    resolveRun({ status: 'done', sessionId: '' });

    await vi.waitFor(async () => {
      expect((await tasks.findByIdAsync(task.id))?.lastRunStatus).not.toBe('running');
    });
    const settled = await tasks.findByIdAsync(task.id);
    expect(settled?.scheduledTime).toBe('09:00');
    expect(new Date(settled!.nextRunAt!).getUTCHours()).toBe(8);
    localSpy.mockRestore();
  });
});
