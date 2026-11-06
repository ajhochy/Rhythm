import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { AgentScheduledTasksRepository } from '../../repositories/agent_scheduled_tasks_repository';
import {
  applyApprovedProposalAsync,
  resetProposalPluginsForTests,
} from '../org_proposal_apply_service';
import { computeNextRun } from '../agentSchedulerService';
import { createTaskPolicyHumanFixture, type TaskPolicyHumanFixture } from '../../__tests__/helpers/task_policy_human_fixture';
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => true), listMcp: vi.fn(async () => ({})), listSkills: vi.fn(async () => []) } }));
import { runRecipeScheduleEffectsAsync } from '../org_evaluation_recipe_schedule_effects';

const appliedAt = new Date('2026-01-15T15:00:00.000Z');
let root: string;
let h: TaskPolicyHumanFixture;
let db: Database.Database;
let previous: Database.Database | null;
let previousWorker: string | undefined;
let previousDbPath: string | undefined;
let previousDbClient: string | undefined;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(appliedAt);
  root = mkdtempSync('/private/tmp/rhythm-evaluation-appliers-');
  const path = join(root, 'rhythm.db');
  db = new Database(path);
  runMigrations(db);
  previous = setDb(db);
  previousWorker = process.env.RHYTHM_EVALUATION_WORKER;
  previousDbPath = process.env.DB_PATH;
  previousDbClient = process.env.DB_CLIENT;
  process.env.RHYTHM_EVALUATION_WORKER = '1';
  process.env.DB_PATH = path;
  process.env.DB_CLIENT = 'sqlite';
  resetProposalPluginsForTests();
  h = await createTaskPolicyHumanFixture();
});

afterEach(() => {
  resetProposalPluginsForTests();
  h.dispose(); setDb(previous);
  db.close();
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
  if (previousWorker === undefined) delete process.env.RHYTHM_EVALUATION_WORKER;
  else process.env.RHYTHM_EVALUATION_WORKER = previousWorker;
  if (previousDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = previousDbPath;
  if (previousDbClient === undefined) delete process.env.DB_CLIENT;
  else process.env.DB_CLIENT = previousDbClient;
});

describe('evaluated refine-task schedule timing', () => {
  // Bug this catches: refine-task apply and revert persisted clock milliseconds into hashed next_run_at values.
  it('persists normalized recurring next runs across sub-second apply and revert clocks', async () => {
    vi.setSystemTime(new Date('2026-01-15T15:00:00.123Z'));
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      createdByUserId: h.actorId, name: 'Sub-second evaluation digest',
      scheduleType: 'daily',
      scheduledTime: '06:30',
      timezone: 'America/Los_Angeles',
      prompt: 'Produce the digest.',
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      ownerUserId: h.actorId, kind: 'refine-task',
      risk: 'high',
      title: 'Move digest to 07:30',
      targetRef: `scheduled_task:${task.id}`,
      changeJson: JSON.stringify({ taskPatch: {
        scheduledTaskId: task.id,
        field: 'scheduledTime',
        value: '07:30',
      } }),
    });

    const outcome = await applyApprovedProposalAsync({
      proposal,
      decidedByUserId: h.actorId, authority: await h.human.authority(proposal),
      finalizePostApply: async () => null,
      measure: async () => 'skipped',
    });
    expect(outcome.kind).toBe('applied');
    if (outcome.kind !== 'applied') throw new Error('Expected refine-task approval to apply');
    expect((await tasks.findByIdAsync(task.id))?.nextRunAt).toBe('2026-01-15T15:30:00.000Z');

    vi.setSystemTime(new Date('2026-01-15T15:00:00.987Z'));
    expect(await h.rollback(outcome.proposal)).toBe('reverted');
    expect((await tasks.findByIdAsync(task.id))?.nextRunAt).toBe('2026-01-16T14:30:00.000Z');
  });

  // Bug this catches: approval changed a daily wall-clock field but left production dispatch at the old next_run_at.
  it('atomically persists the shared-scheduler next run for an approved Los Angeles time change', async () => {
    const tasks = new AgentScheduledTasksRepository();
    const oldNextRunAt = '2026-01-16T14:30:00.000Z';
    const task = await tasks.createAsync({
      createdByUserId: h.actorId, name: 'Daily evaluation digest',
      scheduleType: 'daily',
      scheduledTime: '06:30',
      timezone: 'America/Los_Angeles',
      nextRunAt: oldNextRunAt,
      prompt: 'Produce the digest.',
    });
    const changeJson = JSON.stringify({ taskPatch: {
      scheduledTaskId: task.id,
      field: 'scheduledTime',
      value: '07:30',
    } });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      ownerUserId: h.actorId, kind: 'refine-task',
      risk: 'high',
      title: 'Move digest to 07:30',
      targetRef: `scheduled_task:${task.id}`,
      changeJson,
    });

    const outcome = await applyApprovedProposalAsync({
      proposal,
      decidedByUserId: h.actorId, authority: await h.human.authority(proposal),
      finalizePostApply: async () => null,
      measure: async () => 'skipped',
    });

    expect(outcome.kind).toBe('applied');
    expect(JSON.parse((await proposals.findByIdAsync(proposal.id))?.beforeSnapshotJson ?? '{}')).toMatchObject({
      scheduledTaskId: task.id,
      field: 'scheduledTime',
      priorValue: '06:30',
      timingAppliedAt: appliedAt.toISOString(),
    });
    const expectedNextRunAt = computeNextRun({
      scheduleType: task.scheduleType,
      scheduledTime: '07:30',
      scheduledDay: task.scheduledDay,
      cronExpression: task.cronExpression,
      runAt: task.runAt,
      timezone: task.timezone,
      after: appliedAt,
    });
    const persisted = await tasks.findByIdAsync(task.id);
    expect(persisted).toMatchObject({
      scheduledTime: '07:30',
      nextRunAt: expectedNextRunAt,
    });
    expect(expectedNextRunAt).toBe('2026-01-15T15:30:00.000Z');
    expect(persisted?.nextRunAt).not.toBe(oldNextRunAt);
  });

  // Bug this catches: forced-due routing used hypothetical recurrence math to qualify a stale persisted dispatch time.
  it('marks stale persisted timing unverified even when the copied task can be forced due', async () => {
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({
      name: 'Stale timed task',
      scheduleType: 'daily',
      scheduledTime: '07:30',
      timezone: 'America/Los_Angeles',
      nextRunAt: '2026-01-16T14:30:00.000Z',
      prompt: 'Produce timing evidence.',
    });
    const changeJson = JSON.stringify({ taskPatch: {
      scheduledTaskId: task.id,
      field: 'scheduledTime',
      value: '07:30',
    } });
    const proposal = await new AgentOrgProposalsRepository().createAsync({
      id: 'stale-timing-candidate',
      ownerUserId: h.actorId, kind: 'refine-task',
      risk: 'high',
      title: 'Move timed task',
      targetRef: `scheduled_task:${task.id}`,
      changeJson,
      beforeSnapshotJson: JSON.stringify({
        scheduledTaskId: task.id,
        field: 'scheduledTime',
        priorValue: '06:30',
        timingAppliedAt: appliedAt.toISOString(),
      }),
    });

    const effects = await runRecipeScheduleEffectsAsync({
      kind: 'refine-task',
      targetRef: `scheduled_task:${task.id}`,
      changeJson,
      candidateId: proposal.id,
      timingAfter: appliedAt,
      db,
      workspacePath: root,
      runEngineTask: async () => ({
        sessionId: 'private-stale-timing-session',
        output: 'The forced child still ran.',
        toolEvents: [],
      }),
    });

    expect(effects.events.map((event) => event.kind)).toContain('schedule-timing-unverified');
    expect(effects.events.map((event) => event.kind)).not.toContain('schedule-timing-verified');
    expect(effects.inconclusiveReason).toBe('schedule_timing_persisted_next_run_mismatch');
    expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers WHERE scheduled_task_id = ?')
      .get(task.id)).toEqual({ n: 1 });
  });
});
