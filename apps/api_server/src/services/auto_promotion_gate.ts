/**
 * D4.3 (#1441) — the fail-closed bridge from a durably verified experiment to
 * the existing approval execution path. Availability intentionally defaults
 * to false; the env-backed production implementation belongs to #1442.
 */
import { PromotionTrustStateRepository } from '../repositories/promotion_trust_state_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { ToolSafetyReportsRepository } from '../repositories/tool_safety_reports_repository';
import { PostApplyEventsRepository } from '../repositories/post_apply_events_repository';
import {
  reconstructPostApplyTarget,
} from './org_proposal_apply_service';

export interface AutoPromotionAvailability {
  isAvailable(): boolean | Promise<boolean>;
}

/** Historical preference is retained; global consent never authorizes live apply. */
export const productionAutoPromotionAvailability: AutoPromotionAvailability = {
  isAvailable: () => false,
};

export type AutoPromotionResult = {
  status:
    | 'human-approval-required'
    | 'unavailable'
    | 'ineligible'
    | 'not-verified'
    | 'tool-safety-blocked'
    | 'conflict'
    | 'apply-failed'
    | 'enrollment-pending'
    | 'applied'
    | 'already-applied';
};

export interface AutoPromotionGateDeps {
  availability?: AutoPromotionAvailability;
  trustStateRepo?: PromotionTrustStateRepository;
  proposalsRepo?: AgentOrgProposalsRepository;
  reports?: ToolSafetyReportsRepository;
  postApplyEvents?: PostApplyEventsRepository;
  /** Narrow failure-injection seam; production uses the shared D2 finalizer. */
  finalizePostApply?: typeof import('./post_apply_lifecycle').finalizePostApplyLifecycleAsync;
}


function isAlreadyApplied(status: string): boolean {
  return status === 'applied' || status === 'measuring' || status === 'active';
}

function requiresHumanReview(provenanceJson: string | null): boolean {
  if (!provenanceJson) return false;
  try {
    const provenance: unknown = JSON.parse(provenanceJson);
    if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return true;
    const record = provenance as Record<string, unknown>;
    return record.source === 'org-reviewer' || record.humanReviewRequired === true;
  } catch {
    return true;
  }
}

/**
 * Attempts one verified proposal. Every unavailable dependency, stale/missing
 * safety report, failed CAS, or apply error returns a non-success result and
 * leaves the human review path intact. No proposal-kind allowlist exists here:
 * each existing validator and applier remains authoritative.
 */
export async function attemptAutoPromotionAsync(
  proposalId: string,
  deps: AutoPromotionGateDeps = {},
): Promise<AutoPromotionResult> {
  const availability = deps.availability ?? productionAutoPromotionAvailability;
  try {
    if (!(await availability.isAvailable())) return { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }

  const trust = deps.trustStateRepo ?? new PromotionTrustStateRepository();
  let state;
  try {
    state = await trust.getSingletonAsync();
  } catch {
    return { status: 'unavailable' };
  }
  if (
    !state.autoPromotionEligible ||
    !state.autoPromotionEnabled ||
    state.totalRegressions !== 0 ||
    state.enabledAt === null
  ) return { status: 'ineligible' };

  const proposals = deps.proposalsRepo ?? new AgentOrgProposalsRepository();
  let proposal;
  try {
    proposal = await proposals.findByIdAsync(proposalId);
  } catch {
    return { status: 'not-verified' };
  }
  if (!proposal || proposal.outcomeStatus !== 'verified') return { status: 'not-verified' };
  // Reviewer provenance is server-owned. Neither experiment success nor a
  // global opt-in can replace the human decision required for these proposals.
  if (requiresHumanReview(proposal.provenanceJson)) return { status: 'ineligible' };
  const events = deps.postApplyEvents ?? new PostApplyEventsRepository();
  if (isAlreadyApplied(proposal.status)) {
    const target = reconstructPostApplyTarget(proposal);
    // Truly non-profile mutations have no D2 target and retain their ordinary
    // already-applied state. A recognized profile mutation must prove D2.
    if (!target) return { status: 'already-applied' };
    try {
      if (await events.findByProposalIdAsync(proposal.id)) return { status: 'already-applied' };
      const finalizePostApplyLifecycleAsync = deps.finalizePostApply ??
        (await import('./post_apply_lifecycle')).finalizePostApplyLifecycleAsync;
      const enrolled = await finalizePostApplyLifecycleAsync(proposal, target);
      if (!enrolled || !(await events.findByProposalIdAsync(proposal.id))) {
        return { status: 'enrollment-pending' };
      }
      return { status: 'already-applied' };
    } catch {
      return { status: 'enrollment-pending' };
    }
  }

  // Evidence can qualify a proposal, but only a human can authorize its application.
  return { status: 'human-approval-required' };
}
