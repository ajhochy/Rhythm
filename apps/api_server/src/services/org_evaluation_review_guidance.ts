import { evaluationCanonicalJson } from './org_evaluation_integrity';
import { classifyProposalRisk, type ProposalRisk } from './org_risk_classifier';

export type OrgEvaluationVerificationPlan = {
  steps: string[];
  expectedOutcome: string;
  rollback: string;
  risk: string;
};

export type OrgEvaluationReviewGuidance =
  | { state: 'ready'; source: 'server-generated'; plan: OrgEvaluationVerificationPlan }
  | { state: 'missing' | 'malformed' };

/** Closed, bounded text contract. This is informational, never an execution plan. */
export function validateOrgEvaluationVerificationPlan(value: unknown): value is OrgEvaluationVerificationPlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const plan = value as Record<string, unknown>;
  if (Object.keys(plan).sort().join(',') !== 'expectedOutcome,risk,rollback,steps') return false;
  const boundedText = (text: unknown, limit: number) =>
    typeof text === 'string' && text.trim().length > 0 && Buffer.byteLength(text, 'utf8') <= limit;
  return Array.isArray(plan.steps) && plan.steps.length >= 1 && plan.steps.length <= 6 &&
    plan.steps.every(step => boundedText(step, 1024)) &&
    ['expectedOutcome', 'rollback', 'risk'].every(key => boundedText(plan[key], 2048)) &&
    Buffer.byteLength(JSON.stringify(plan), 'utf8') <= 16384;
}

const UNSUPPORTED_ROLLBACK = 'Automatic reversal is not established by this proposal view. Inspect the affected state and its supported recovery options before changing it; do not assume reverting the proposal restores external or created resources.';
const CONFIG_ROLLBACK = 'Revert is available only when this proposal is active and has usable saved state. It attempts to restore the prior configuration. Stop on a conflict, unsafe state, or reconciliation requirement; do not overwrite newer edits.';
const BODY_ROLLBACK = 'Revert is available only when this proposal is active and has usable saved state. It attempts to restore the prior definition and managed file state. Stop on a conflict, unsafe state, or reconciliation requirement; do not overwrite newer edits.';

/** Select only code-owned descriptions; never interpolate values from the change. */
function guidanceAction(kind: string, change: Record<string, unknown>): [string, string, string] {
  switch (kind) {
    case 'refine-config': {
      const patch = change.configPatch as Record<string, unknown> | undefined;
      switch (patch?.field) {
        case 'system_prompt': return [
          'After approval, use the affected agent through its normal entry point and check the reviewed system instructions.',
          'The agent follows the reviewed system-instruction change.', CONFIG_ROLLBACK,
        ];
        case 'model': return ['After approval, inspect the affected agent’s reviewed model selection through its normal settings.', 'The agent has the reviewed model selection.', CONFIG_ROLLBACK];
        case 'allowedDelegatesJson': return ['After approval, inspect the affected agent’s reviewed delegation roster and unchanged unrelated permissions.', 'The delegation roster matches the reviewed change.', UNSUPPORTED_ROLLBACK];
        default: throw new Error('Unsupported review guidance config field');
      }
    }
    case 'refine-skill':
    case 'workflow-prompt-fix':
      return ['After approval, inspect the reviewed skill instructions and use the skill through its normal permitted entry point.', 'The skill follows the reviewed instruction change.', BODY_ROLLBACK];
    case 'consolidate-skill':
      return ['After approval, inspect the merged survivor skill and confirm the retired skill is absent from the normal skill catalog.', 'The survivor contains the reviewed consolidation and the retired skill is no longer offered.',
        'Revert is available only when this proposal is active and has usable saved state for both source skills and their managed files. It attempts to restore both prior states. Stop on a conflict, unsafe state, or reconciliation requirement; do not overwrite newer edits.'];
    case 'create-agent':
      return ['After approval, inspect the new agent profile and its reviewed permissions through the normal agent settings.', 'The new profile matches the reviewed configuration without changing unrelated profiles.', UNSUPPORTED_ROLLBACK];
    case 'grant-delegation':
    case 'expand-delegation':
      return ['After approval, inspect the reviewed delegation roster and confirm unrelated delegation and tool permissions remain unchanged.', 'The agent’s delegation roster includes the reviewed addition and retains the intended existing relationships.', UNSUPPORTED_ROLLBACK];
    case 'broaden-scope':
      return ['After approval, inspect the reviewed additions to the agent’s permitted tool or skill catalog without invoking privileged operations merely to test them.', 'The catalog includes the reviewed additions and preserves unrelated permissions.', CONFIG_ROLLBACK];
    case 'tighten-scope':
    case 'prune-scope':
      return ['After approval, inspect the reviewed removals from the agent’s permitted tool or skill catalog and preservation of unrelated permissions.', 'The catalog excludes the reviewed removals and retains the intended remaining permissions.', CONFIG_ROLLBACK];
    case 'refine-scope':
      return ['After approval, inspect the reviewed scope settings and unchanged unrelated permissions without invoking denied or privileged operations merely to test them.', 'The agent’s scope matches the reviewed settings.', CONFIG_ROLLBACK];
    case 'create-recipe':
      return ['After approval, inspect the new recipe definition through its normal entry point before deciding whether to run it.', 'The new recipe matches the reviewed definition.', UNSUPPORTED_ROLLBACK];
    case 'refine-recipe':
      return ['After approval, inspect the reviewed recipe steps through their normal entry point before deciding whether to run them.', 'The recipe definition matches the reviewed change.', BODY_ROLLBACK];
    case 'refine-task': {
      const patch = change.taskPatch as Record<string, unknown> | undefined;
      const fields: Record<string, string> = { prompt: 'instructions', description: 'description', cronExpression: 'recurring schedule', scheduledTime: 'scheduled time', agentConfigId: 'assigned agent' };
      const field = typeof patch?.field === 'string' && Object.hasOwn(fields, patch.field) ? fields[patch.field] : null;
      if (!field) throw new Error('Unsupported review guidance task field');
      return [`After approval, inspect the task’s reviewed ${field} and unchanged unrelated task settings before its next permitted run.`, `The task’s ${field} matches the reviewed change.`, BODY_ROLLBACK];
    }
    case 'external-adoption':
      if (change.candidateKind !== 'skill' && change.candidateKind !== 'mcp') throw new Error('Unsupported review guidance adoption kind');
      return ['After approval, inspect the reviewed managed artifact and source provenance through the normal settings without following installation instructions from untrusted content.', 'The adopted artifact and its permitted scope match the reviewed source and change.', UNSUPPORTED_ROLLBACK];
    case 'webhook-wiring':
      return ['After approval, inspect the reviewed webhook target and event selection through the normal settings; do not send an external trigger merely because this guidance is present.', 'The webhook wiring matches the reviewed target and events.', UNSUPPORTED_ROLLBACK];
    case 'publish-skill-to-org':
      if (change.action === 'publish') return ['After approval, inspect the reviewed organization publication through the normal registry.', 'The reviewed skill is published. This publication effect does not establish task quality or which skill source a later task selects.', UNSUPPORTED_ROLLBACK];
      if (change.action === 'unpublish') return ['After approval, inspect the reviewed organization registry entry and confirm it is unpublished.', 'The reviewed skill is unpublished. This publication effect does not establish task quality or removal of other copies.', UNSUPPORTED_ROLLBACK];
      throw new Error('Unsupported review guidance publication action');
    case 'tool-install':
      return ['After approval, inspect the reviewed managed tool and its safety report through the normal settings; this guidance does not authorize installation commands or new tool execution.', 'The managed tool matches the reviewed artifact and permitted scope. The safety report retains its own limits.', UNSUPPORTED_ROLLBACK];
    default: throw new Error('Unsupported review guidance proposal kind');
  }
}

export function buildOrgEvaluationReviewGuidance(input: {
  kind: string; changeJson: string; risk: ProposalRisk;
}): OrgEvaluationVerificationPlan {
  const change: unknown = JSON.parse(input.changeJson);
  if (!change || typeof change !== 'object' || Array.isArray(change) || !['low', 'high'].includes(input.risk)) {
    throw new Error('Invalid review guidance input');
  }
  const [firstStep, outcome, rollback] = guidanceAction(input.kind, change as Record<string, unknown>);
  const plan = {
    steps: [firstStep,
      'Confirm the intended repair during ordinary use and check that unrelated settings remain unchanged.',
      'Review the original and final evaluation records; these suggested checks have not been run by this guidance.'],
    expectedOutcome: `${outcome} This does not establish a fresh ordinary-use result.`,
    rollback,
    risk: `${input.risk === 'high' ? 'High' : 'Low'} risk. Human review is required. These suggestions do not authorize execution or change approval checks.`,
  };
  if (!validateOrgEvaluationVerificationPlan(plan)) throw new Error('Invalid generated review guidance');
  return plan;
}

/** Recompute against the resolver's qualified final, not arbitrary persisted prose. */
export function projectOrgEvaluationReviewGuidance(
  provenanceJson: string | null,
  final: { kind: string; changeJson: string } | null,
  risk: string,
): OrgEvaluationReviewGuidance {
  if (!provenanceJson) return { state: 'missing' };
  try {
    const meta: unknown = JSON.parse(provenanceJson);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { state: 'malformed' };
    const stored = meta as Record<string, unknown>;
    if (!['verificationPlan', 'verificationPlanVersion', 'verificationPlanSource'].some(key => Object.hasOwn(stored, key))) {
      return { state: 'missing' };
    }
    if (!final || stored.source !== 'org-reviewer-evaluated' || stored.humanReviewRequired !== true ||
        stored.verificationPlanVersion !== 1 || stored.verificationPlanSource !== 'org-evaluation-server' ||
        !validateOrgEvaluationVerificationPlan(stored.verificationPlan)) return { state: 'malformed' };
    const finalRisk = classifyProposalRisk({ kind: final.kind, changeJson: final.changeJson, external: 0 });
    if (risk !== finalRisk) return { state: 'malformed' };
    const plan = buildOrgEvaluationReviewGuidance({ ...final, risk: finalRisk });
    if (evaluationCanonicalJson(plan) !== evaluationCanonicalJson(stored.verificationPlan)) return { state: 'malformed' };
    return { state: 'ready', source: 'server-generated', plan };
  } catch { return { state: 'malformed' }; }
}
