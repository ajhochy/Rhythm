// Pure next-run computation, kept free of scheduler side-effect imports so appliers and
// evaluators can reuse the exact production schedule semantics without loading the engine,
// research, or design modules.
import { logger } from '../utils/logger';

// ── next_run computation ──────────────────────────────────────────────────

/**
 * Compute the next run datetime (naive UTC ISO string) from a schedule.
 *
 * Translated from Odysseus `src/task_scheduler.py:compute_next_run()`.
 * Timezone-aware: interprets scheduled_time / scheduled_day in the task's
 * timezone, then converts back to UTC for storage.
 */
export function computeNextRun(opts: {
  scheduleType: string;
  scheduledTime?: string | null;
  scheduledDay?: number | null;
  cronExpression?: string | null;
  runAt?: string | null;
  timezone?: string;
  after?: Date;
}): string | null {
  const { scheduleType, scheduledTime, scheduledDay, cronExpression, runAt, timezone, after } = opts;
  const afterDate = after ?? new Date();

  try {
    // Resolve local "now" in the task's timezone
    const tz = timezone ?? 'America/Los_Angeles';

    const localNow = new Date(
      afterDate.toLocaleString('en-US', { timeZone: tz }),
    );

    const toUtcIso = (d: Date): string => {
      // d is a "local-looking" Date from toLocaleString; we need to compute
      // the true UTC offset and convert properly.
      // Strategy: use Intl to format the original afterDate in the target tz,
      // compute the offset, and apply it.
      const offset = afterDate.getTime() - localNow.getTime();
      const utc = new Date(d.getTime() + offset);
      // Recurring schedules are minute-granular, so their derived storage
      // value must not depend on when this calculation happens within a second.
      utc.setUTCMilliseconds(0);
      return utc.toISOString();
    };

    if (scheduleType === 'once') {
      if (!runAt) return null;
      const runDate = new Date(runAt);
      if (runDate <= afterDate) return null;
      return runDate.toISOString();
    }

    if (scheduleType === 'cron') {
      if (!cronExpression) return null;
      // node-cron has no standalone next(); keep the existing minute scan but
      // match each candidate against WALL-CLOCK fields in the task timezone.
      return _computeNextCron(cronExpression, afterDate, tz);
    }

    if (!scheduledTime) return null;

    const parts = scheduledTime.split(':');
    if (parts.length < 2) return null;
    const hour = parseInt(parts[0], 10);
    const minute = parseInt(parts[1], 10);
    if (isNaN(hour) || isNaN(minute) || hour > 23 || minute > 59) return null;

    if (scheduleType === 'daily') {
      let candidate = new Date(localNow);
      candidate.setHours(hour, minute, 0, 0);
      if (candidate <= localNow) candidate = new Date(candidate.getTime() + 86400_000);
      return toUtcIso(candidate);
    }

    if (scheduleType === 'weekly') {
      const targetDay = scheduledDay ?? 0; // 0=Sunday in JS Date
      let candidate = new Date(localNow);
      candidate.setHours(hour, minute, 0, 0);
      const currentDay = localNow.getDay(); // 0=Sunday
      let daysAhead = targetDay - currentDay;
      if (daysAhead < 0 || (daysAhead === 0 && candidate <= localNow)) daysAhead += 7;
      candidate = new Date(candidate.getTime() + daysAhead * 86400_000);
      return toUtcIso(candidate);
    }

    if (scheduleType === 'monthly') {
      const targetDate = scheduledDay ?? 1;
      let candidate = new Date(localNow);
      const lastDay = new Date(localNow.getFullYear(), localNow.getMonth() + 1, 0).getDate();
      candidate.setDate(Math.min(targetDate, lastDay));
      candidate.setHours(hour, minute, 0, 0);
      if (candidate <= localNow) {
        // Advance to next month
        const next = new Date(localNow.getFullYear(), localNow.getMonth() + 1, 1);
        const nextLastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
        next.setDate(Math.min(targetDate, nextLastDay));
        next.setHours(hour, minute, 0, 0);
        return toUtcIso(next);
      }
      return toUtcIso(candidate);
    }

    return null;
  } catch (err) {
    logger.warn(`[AgentScheduler] computeNextRun error: ${String(err)}`);
    return null;
  }
}

const _cronTzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function _cronTzFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = _cronTzFormatterCache.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      weekday: 'short',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    _cronTzFormatterCache.set(tz, formatter);
  }
  return formatter;
}

const _cronWeekdayToNumber: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function _cronLocalFields(instant: Date, tz: string) {
  const parts = _cronTzFormatter(tz).formatToParts(instant);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? '';
  return {
    minute: parseInt(part('minute'), 10),
    hour: parseInt(part('hour'), 10),
    dayOfMonth: parseInt(part('day'), 10),
    month: parseInt(part('month'), 10),
    dayOfWeek: _cronWeekdayToNumber[part('weekday')] ?? 0,
  };
}

/**
 * Compute next cron fire time by advancing minute-by-minute.
 * Cron expressions are wall-clock time in `tz`, not UTC. Each UTC candidate is
 * rendered in that timezone and matched on the local fields, so DST shifts are
 * handled automatically without adding a new dependency.
 */
function _computeNextCron(expression: string, after: Date, tz: string): string | null {
  // Advance in 1-minute steps up to 366 days = ~527,040 iterations (worst case)
  // This is acceptable for a scheduled background job.
  const MAX_ITERATIONS = 527_040;
  let candidate = new Date(after.getTime() + 60_000); // start 1 minute ahead
  candidate.setUTCSeconds(0, 0);

  // Parse the 5-field cron expression
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minPart, hourPart, domPart, monPart, rawDowPart] = parts;
  const dowPart = rawDowPart.replace(/\b7\b/g, '0');

  const matchField = (value: number, field: string, min: number): boolean => {
    if (field === '*') return true;
    for (const part of field.split(',')) {
      if (part.includes('/')) {
        const [range, step] = part.split('/');
        const stepNum = parseInt(step, 10);
        const rangeStart = range === '*' ? min : parseInt(range, 10);
        if (!isNaN(stepNum) && value >= rangeStart && (value - rangeStart) % stepNum === 0) return true;
      } else if (part.includes('-')) {
        const [lo, hi] = part.split('-').map(Number);
        if (value >= lo && value <= hi) return true;
      } else {
        if (parseInt(part, 10) === value) return true;
      }
    }
    return false;
  };

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const local = _cronLocalFields(candidate, tz);

    if (
      matchField(local.minute, minPart, 0) &&
      matchField(local.hour, hourPart, 0) &&
      matchField(local.dayOfMonth, domPart, 1) &&
      matchField(local.month, monPart, 1) &&
      matchField(local.dayOfWeek, dowPart, 0)
    ) {
      return candidate.toISOString();
    }

    candidate = new Date(candidate.getTime() + 60_000);
  }

  return null;
}
