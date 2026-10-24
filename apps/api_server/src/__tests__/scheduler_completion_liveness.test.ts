import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runScheduledAgent, resetRunStarted, signalRunStarted, waitForRunStarted } = vi.hoisted(() => {
  let resolveRunStarted!: () => void;
  let runStarted!: Promise<void>;
  const resetRunStarted = () => {
    runStarted = new Promise<void>((resolve) => { resolveRunStarted = resolve; });
  };
  resetRunStarted();
  return {
    runScheduledAgent: vi.fn(),
    resetRunStarted,
    signalRunStarted: () => resolveRunStarted(),
    waitForRunStarted: () => runStarted,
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
import { env } from '../config/env';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
  resetRunStarted();
  runScheduledAgent.mockReset();
  process.env.AGENT_SCHEDULER_IGNORE_POWER_STATE = '1';
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AGENT_SCHEDULER_IGNORE_POWER_STATE;
  setDb(null);
  db.close();
});

describe('scheduler completion liveness', () => {
  it('writes a terminal result when both completion CAS attempts lose schedule edits', async () => {
    // Bug this catches: a second lost completion CAS left the task permanently running and undispatchable.
    let resolveRun!: (result: { status: 'done'; sessionId: string }) => void;
    runScheduledAgent.mockImplementation(() => {
      signalRunStarted();
      return new Promise((resolve) => { resolveRun = resolve; });
    });
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'Completion liveness', scheduleType: 'daily', scheduledTime: '08:00', timezone: 'UTC',
      nextRunAt: new Date(Date.now() - 60_000).toISOString(), prompt: 'Run once.',
    });
    const localSpy = vi.spyOn(env, 'agentLocal', 'get').mockReturnValue(true);
    const { startAgentSchedulerJob } = await import('../services/agentSchedulerService');
    const job = startAgentSchedulerJob();
    job?.stop();
    await waitForRunStarted();

    await tasks.updateAsync(task.id, { scheduledTime: '09:00' });
    vi.spyOn(AgentScheduledTasksRepository.prototype, 'updateIfScheduleUnchangedAsync')
      .mockResolvedValue(null);
    resolveRun({ status: 'done', sessionId: '' });

    await vi.waitFor(async () => {
      expect((await tasks.findByIdAsync(task.id))?.lastRunStatus).toBe('completed_no_op');
    });
    expect((await tasks.findByIdAsync(task.id))?.scheduledTime).toBe('09:00');
    localSpy.mockRestore();
  });
});
