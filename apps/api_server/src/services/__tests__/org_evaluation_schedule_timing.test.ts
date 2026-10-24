import { describe, expect, it } from 'vitest';
import { compareScheduleTiming } from '../org_evaluation_schedule_timing';

const afterSpringForwardWeekend = new Date('2026-03-06T16:00:00.000Z');

describe('org evaluation schedule timing', () => {
  // Bug this catches: UTC-only comparison missed a changed Los Angeles cron after the DST offset changes.
  it('compares two production-scheduler fires across the Los Angeles spring DST boundary', () => {
    const result = compareScheduleTiming({
      original: { scheduleType: 'cron', cronExpression: '30 6 * * 1-5',
        timezone: 'America/Los_Angeles' },
      candidate: { scheduleType: 'cron', cronExpression: '30 7 * * 1-5',
        timezone: 'America/Los_Angeles' },
      after: afterSpringForwardWeekend,
    });
    expect(result).toEqual({ status: 'changed', asOf: '2026-03-06T16:00:00.000Z',
      originalNextRunAts: ['2026-03-09T13:30:00.000Z', '2026-03-10T13:30:00.000Z'],
      candidateNextRunAts: ['2026-03-09T14:30:00.000Z', '2026-03-10T14:30:00.000Z'] });
  });

  // Bug this catches: changing scheduledTime was treated as a timing change even when cron is the active schedule rule.
  it('reports unchanged when an edited field leaves production cron fire instants identical', () => {
    const result = compareScheduleTiming({
      original: { scheduleType: 'cron', cronExpression: '30 6 * * 1-5', scheduledTime: '06:00',
        timezone: 'America/Los_Angeles' },
      candidate: { scheduleType: 'cron', cronExpression: '30 6 * * 1-5', scheduledTime: '08:00',
        timezone: 'America/Los_Angeles' },
      after: afterSpringForwardWeekend,
    });
    expect(result.status).toBe('unchanged');
    expect(result.originalNextRunAts).toEqual(result.candidateNextRunAts);
  });

  // Bug this catches: an unsupported RRULE-shaped value was silently accepted as timing proof.
  it('returns explicit inconclusive evidence for unsupported recurrence syntax', () => {
    const result = compareScheduleTiming({
      original: { scheduleType: 'cron', cronExpression: 'RRULE:FREQ=DAILY', timezone: 'America/Los_Angeles' },
      candidate: { scheduleType: 'cron', cronExpression: 'RRULE:FREQ=WEEKLY', timezone: 'America/Los_Angeles' },
      after: afterSpringForwardWeekend,
    });
    expect(result).toEqual({ status: 'inconclusive', asOf: '2026-03-06T16:00:00.000Z',
      originalNextRunAts: [], candidateNextRunAts: [], reason: 'original_schedule_has_no_next_fire' });
  });
});
