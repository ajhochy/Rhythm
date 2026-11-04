import { describe, expect, it } from 'vitest';
import { buildOrgEvaluationReviewGuidance, projectOrgEvaluationReviewGuidance,
  validateOrgEvaluationVerificationPlan } from '../org_evaluation_review_guidance';

describe('Org evaluation deterministic review guidance', () => {
  const final = { kind: 'refine-config', changeJson: JSON.stringify({ configPatch: { field: 'system_prompt', value: 'private original' } }) };
  const plan = () => buildOrgEvaluationReviewGuidance({ ...final, risk: 'high' });
  const provenance = () => ({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
    verificationPlanVersion: 1, verificationPlanSource: 'org-evaluation-server', verificationPlan: plan() });

  it('selects public action categories without disclosing payloads across all supported kinds', () => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['create-agent', {}, /new agent profile/], ['grant-delegation', {}, /delegation roster/],
      ['expand-delegation', {}, /delegation roster/], ['broaden-scope', {}, /additions/],
      ['tighten-scope', {}, /removals/], ['prune-scope', {}, /removals/],
      ['create-recipe', {}, /new recipe/], ['refine-recipe', {}, /recipe steps/],
      ['refine-skill', {}, /skill instructions/], ['consolidate-skill', {}, /survivor skill/],
      ['external-adoption', { candidateKind: 'skill' }, /source provenance/],
      ['webhook-wiring', {}, /webhook target/], ['refine-config', { configPatch: { field: 'model', value: 'PRIVATE_MODEL' } }, /model selection/],
      ['refine-scope', {}, /scope settings/], ['workflow-prompt-fix', {}, /skill instructions/],
      ['refine-task', { taskPatch: { field: 'cronExpression', value: 'PRIVATE_CRON' } }, /recurring schedule/],
      ['publish-skill-to-org', { action: 'publish' }, /organization publication/],
      ['tool-install', {}, /managed tool/],
    ];
    for (const [kind, change, intent] of cases) {
      const result = buildOrgEvaluationReviewGuidance({ kind, risk: 'high', changeJson: JSON.stringify({ ...change,
        body: 'PRIVATE_BODY', expectedOutput: 'PRIVATE_ANSWER', command: 'PRIVATE_COMMAND',
        evidence: [{ quote: 'PRIVATE_QUOTE' }], hiddenValidation: 'PRIVATE_HIDDEN' }) });
      expect(result.steps[0]).toMatch(intent);
      expect(validateOrgEvaluationVerificationPlan(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain('PRIVATE_');
      expect(result.expectedOutcome).toContain('does not establish a fresh ordinary-use result');
    }
  });

  it('keeps publication direction and effect-only evidence distinct from quality', () => {
    for (const action of ['publish', 'unpublish']) {
      const result = buildOrgEvaluationReviewGuidance({ kind: 'publish-skill-to-org', risk: 'high', changeJson: JSON.stringify({ action }) });
      expect(result.expectedOutcome).toContain(action === 'publish' ? 'is published.' : 'is unpublished.');
      expect(result.expectedOutcome).toContain('does not establish task quality');
      expect(result.rollback).toContain('Automatic reversal is not established');
    }
  });

  it('does not promise inverse operations for created, delegated or external resources', () => {
    for (const kind of ['create-agent', 'create-recipe', 'grant-delegation', 'expand-delegation', 'webhook-wiring', 'tool-install', 'external-adoption']) {
      const result = buildOrgEvaluationReviewGuidance({ kind, risk: 'high', changeJson: JSON.stringify({ candidateKind: 'mcp' }) });
      expect(result.rollback).toContain('Automatic reversal is not established');
      expect(result.rollback).not.toContain('It attempts to restore');
    }
    const consolidated = buildOrgEvaluationReviewGuidance({ kind: 'consolidate-skill', risk: 'low', changeJson: '{}' });
    expect(consolidated.rollback).toContain('both source skills and their managed files');
    expect(consolidated.rollback).toContain('active');
    expect(consolidated.rollback).toContain('conflict');
    expect(consolidated.risk).toContain('Low risk. Human review is required.');
  });

  it('selects final task and configuration fields without exposing their values', () => {
    for (const [field, label] of Object.entries({ prompt: 'instructions', description: 'description', scheduledTime: 'scheduled time', agentConfigId: 'assigned agent' })) {
      const result = buildOrgEvaluationReviewGuidance({ kind: 'refine-task', risk: 'high', changeJson: JSON.stringify({ taskPatch: { field, value: 'PRIVATE' } }) });
      expect(result.expectedOutcome).toContain(label);
      expect(result.rollback).toContain('usable saved state');
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
    }
    const delegated = buildOrgEvaluationReviewGuidance({ kind: 'refine-config', risk: 'high', changeJson: JSON.stringify({ configPatch: { field: 'allowedDelegatesJson' } }) });
    expect(delegated.rollback).toContain('Automatic reversal is not established');
  });

  it('refuses unknown kind and direction fields instead of producing plausible instructions', () => {
    for (const [kind, change] of [['unknown', {}], ['refine-config', { configPatch: { field: 'unknown' } }],
      ['refine-task', { taskPatch: { field: '__proto__' } }], ['publish-skill-to-org', { action: 'unknown' }],
      ['external-adoption', { candidateKind: 'unknown' }]] as const) {
      expect(() => buildOrgEvaluationReviewGuidance({ kind, risk: 'high', changeJson: JSON.stringify(change) })).toThrow(/Unsupported review guidance/);
    }
  });

  it('binds guidance to the resolved final and classifier without trusting stored prose or risk', () => {
    const meta = provenance();
    expect(projectOrgEvaluationReviewGuidance(JSON.stringify(meta), final, 'high').state).toBe('ready');
    expect(projectOrgEvaluationReviewGuidance(JSON.stringify(meta), null, 'high')).toEqual({ state: 'malformed' });
    const otherFinal = { ...final, changeJson: JSON.stringify({ configPatch: { field: 'model' } }) };
    expect(projectOrgEvaluationReviewGuidance(JSON.stringify(meta), otherFinal, 'high')).toEqual({ state: 'malformed' });
    meta.verificationPlan.risk = meta.verificationPlan.risk.replace('High', 'Low');
    expect(projectOrgEvaluationReviewGuidance(JSON.stringify(meta), final, 'low')).toEqual({ state: 'malformed' });
  });

  it('keeps genuinely absent history distinct from a partial or malformed guidance contract', () => {
    expect(projectOrgEvaluationReviewGuidance(null, null, 'high')).toEqual({ state: 'missing' });
    expect(projectOrgEvaluationReviewGuidance('{}', null, 'high')).toEqual({ state: 'missing' });
    for (const raw of ['{', '[]', 'null', '{"verificationPlanVersion":1}']) {
      expect(projectOrgEvaluationReviewGuidance(raw, final, 'high')).toEqual({ state: 'malformed' });
    }
  });

  it('enforces UTF-8, serialized-size and closed-shape limits without truncation', () => {
    const valid = plan();
    expect(validateOrgEvaluationVerificationPlan({ ...valid, steps: ['🙂'.repeat(256)] })).toBe(true);
    for (const value of [{ ...valid, steps: ['🙂'.repeat(257)] }, { ...valid, steps: [] },
      { ...valid, steps: Array(7).fill('step') }, { ...valid, risk: ' ' },
      { ...valid, rollback: 'x'.repeat(2049) }, { ...valid, extra: 'no' },
      { steps: Array(6).fill('\n'.repeat(1023) + 'a'), expectedOutcome: '\n'.repeat(2047) + 'a',
        rollback: '\n'.repeat(2047) + 'a', risk: '\n'.repeat(2047) + 'a' }]) {
      expect(validateOrgEvaluationVerificationPlan(value)).toBe(false);
    }
  });
});
