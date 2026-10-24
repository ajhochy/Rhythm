import { describe, expect, it } from 'vitest';
import { requiredEffectEvidence, verifyObservedEffects } from '../../models/org_evaluation_effect_evidence';

describe('org evaluation runtime effect evidence', () => {
  it('requires verified timing evidence for cron and scheduled-time task patches', () => {
    const routedEffects = ['schedule-persisted', 'scheduled-task-fired', 'agent-output'];
    const timingChange = JSON.stringify({ taskPatch: {
      scheduledTaskId: 'schedule-1', field: 'cronExpression', value: '0 8 * * 1-5',
    } });

    // Bug this catches: timing proposals could qualify after a routed run even when next-run timing was unverified or inconclusive.
    expect(requiredEffectEvidence('refine-task', timingChange)).toEqual([
      ...routedEffects, 'schedule-timing-verified',
    ]);
    expect(verifyObservedEffects('refine-task', [...routedEffects, 'schedule-timing-unverified'], timingChange))
      .toEqual({ verified: false, missing: ['schedule-timing-verified'] });
    expect(verifyObservedEffects('refine-task', [...routedEffects, 'schedule-timing-inconclusive'], timingChange))
      .toEqual({ verified: false, missing: ['schedule-timing-verified'] });
    expect(verifyObservedEffects('refine-task', [...routedEffects, 'schedule-timing-verified'], timingChange))
      .toEqual({ verified: true, missing: [] });
    expect(requiredEffectEvidence('refine-task', JSON.stringify({ taskPatch: {
      scheduledTaskId: 'schedule-1', field: 'scheduledTime', value: '08:30',
    } }))).toEqual([...routedEffects, 'schedule-timing-verified']);
    expect(requiredEffectEvidence('refine-task', JSON.stringify({ taskPatch: {
      scheduledTaskId: 'schedule-1', field: 'prompt', value: 'New prompt',
    } }))).toEqual(routedEffects);
  });
});
