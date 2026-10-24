/** Compare scheduled-task fire instants with the production scheduler, never a parallel recurrence parser. */
import type { AgentScheduledTask } from '../repositories/agent_scheduled_tasks_repository';
import { computeNextRun } from './schedule_next_run';

export interface ScheduleTimingInput {
  scheduleType: AgentScheduledTask['scheduleType'];
  scheduledTime?: AgentScheduledTask['scheduledTime'];
  scheduledDay?: AgentScheduledTask['scheduledDay'];
  cronExpression?: AgentScheduledTask['cronExpression'];
  runAt?: AgentScheduledTask['runAt'];
  timezone?: AgentScheduledTask['timezone'];
}

export type ScheduleTimingComparison = {
  status: 'changed' | 'unchanged' | 'inconclusive';
  asOf: string | null;
  originalNextRunAts: string[];
  candidateNextRunAts: string[];
  reason?: string;
};

function nextFireInstants(schedule: ScheduleTimingInput, after: Date): string[] | null {
  const first = computeNextRun({ ...schedule, after });
  if (!first) return null;
  const firstDate = new Date(first);
  if (!Number.isFinite(firstDate.getTime())) return null;
  if (schedule.scheduleType === 'once') return [first];
  const second = computeNextRun({ ...schedule, after: firstDate });
  if (!second) return null;
  const secondDate = new Date(second);
  if (!Number.isFinite(secondDate.getTime())) return null;
  return [first, second];
}

/**
 * Calculates the first two recurrence instants through computeNextRun(), so
 * timezone and DST semantics stay identical to actual task dispatch.
 */
export function compareScheduleTiming(input: {
  original: ScheduleTimingInput;
  candidate: ScheduleTimingInput;
  after: Date;
}): ScheduleTimingComparison {
  const asOf = Number.isFinite(input.after.getTime()) ? input.after.toISOString() : null;
  if (!asOf) {
    return { status: 'inconclusive', asOf, originalNextRunAts: [], candidateNextRunAts: [],
      reason: 'invalid_comparison_time' };
  }
  const originalNextRunAts = nextFireInstants(input.original, input.after);
  if (!originalNextRunAts) {
    return { status: 'inconclusive', asOf, originalNextRunAts: [], candidateNextRunAts: [],
      reason: 'original_schedule_has_no_next_fire' };
  }
  const candidateNextRunAts = nextFireInstants(input.candidate, input.after);
  if (!candidateNextRunAts) {
    return { status: 'inconclusive', asOf, originalNextRunAts, candidateNextRunAts: [],
      reason: 'candidate_schedule_has_no_next_fire' };
  }
  const status = originalNextRunAts.length === candidateNextRunAts.length &&
    originalNextRunAts.every((instant, index) => instant === candidateNextRunAts[index])
    ? 'unchanged' : 'changed';
  return { status, asOf, originalNextRunAts, candidateNextRunAts };
}
