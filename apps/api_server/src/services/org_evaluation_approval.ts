import { AppError } from '../errors/app_error';
import type { AgentOrgProposal } from '../models/agent_org_proposal';
import type { OrgEvaluationCandidate, OrgEvaluationJob } from '../models/org_evaluation';
import { OrgEvaluationRepository } from '../repositories/org_evaluation_repository';
import { OrgProposalRevisionRepository } from '../repositories/org_proposal_revision_repository';
import { captureOrgEvaluationTargetAsync, type OrgEvaluationTargetSnapshot } from './org_evaluation_fixture';
import { armOrgEvaluationApplyFence } from './org_evaluation_apply_fence';
import { evaluationCanonicalJson, evaluationDigest } from './org_evaluation_integrity';
import { projectOrgEvaluationReviewGuidance, type OrgEvaluationReviewGuidance } from './org_evaluation_review_guidance';

type EvaluationProof = { evaluationId: string; originalHash: string; finalCandidateHash: string };
type Provenance = { source?: unknown; humanReviewRequired?: unknown; evaluation?: unknown };
type ExactProofResolution =
  | { kind: 'legacy' }
  | { kind: 'invalid' }
  | { kind: 'qualified'; proof: ExactQualifiedOrgEvaluationProof };

export interface ExactQualifiedOrgEvaluationProof {
  evaluationId: string;
  originalHash: string;
  finalCandidateHash: string;
  job: OrgEvaluationJob;
  final: OrgEvaluationCandidate;
  snapshot: OrgEvaluationTargetSnapshot;
  originalChange: Record<string, unknown>;
  evidenceSessionIds: string[];
}

const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function provenance(proposal: AgentOrgProposal): Provenance | null {
  if (!proposal.provenanceJson) return null;
  try {
    const parsed: unknown = JSON.parse(proposal.provenanceJson);
    return record(parsed) ? parsed as Provenance : null;
  } catch { return null; }
}

function proof(value: unknown): EvaluationProof | null {
  if (!record(value)) return null;
  return typeof value.evaluationId === 'string' && value.evaluationId.length > 0 &&
    hash(value.originalHash) && hash(value.finalCandidateHash)
    ? {
      evaluationId: value.evaluationId,
      originalHash: value.originalHash,
      finalCandidateHash: value.finalCandidateHash,
    }
    : null;
}

function ownerKey(ownerUserId: number | null): string {
  return ownerUserId === null ? 'owner:null' : `owner:${ownerUserId}`;
}

function evaluationInput(job: OrgEvaluationJob): {
  snapshot: OrgEvaluationTargetSnapshot;
  originalChange: Record<string, unknown>;
  evidenceSessionIds: string[];
} | null {
  try {
    const input: unknown = JSON.parse(job.inputJson);
    if (!record(input) || !record(input.snapshot) || !record(input.problem) || !record(input.problem.change)) {
      return null;
    }
    const evidence = input.problem.evidence;
    const evidenceSessionIds = Array.isArray(evidence) && evidence.every(item =>
      record(item) && typeof item.sessionId === 'string' && item.sessionId.length > 0)
      ? evidence.map(item => (item as { sessionId: string }).sessionId)
      : [];
    return {
      snapshot: input.snapshot as unknown as OrgEvaluationTargetSnapshot,
      originalChange: input.problem.change,
      evidenceSessionIds,
    };
  } catch {
    return null;
  }
}

/**
 * Validates the durable proof shared by the queue projection, approval, and
 * revision paths. It intentionally does not capture the live target: approval
 * adds that freshness check immediately before applying, while revise needs to
 * retire only a durably exact qualified predecessor.
 */
async function resolveExactQualifiedProofAsync(
  proposal: AgentOrgProposal,
  repository: OrgEvaluationRepository,
  jobs: OrgEvaluationJob[],
): Promise<ExactProofResolution> {
  const meta = provenance(proposal);
  const bound = jobs.filter(job => job.qualifiedProposalId === proposal.id);
  const evaluated = meta?.source === 'org-reviewer-evaluated' || bound.length > 0;
  if (!evaluated) return { kind: 'legacy' };
  const stored = proof(meta?.evaluation);
  if (meta?.source !== 'org-reviewer-evaluated' || meta.humanReviewRequired !== true || !stored || bound.length !== 1) {
    return { kind: 'invalid' };
  }
  const job = bound[0];
  if (job.ownerUserId !== proposal.ownerUserId || job.id !== stored.evaluationId || job.status !== 'qualified' ||
      job.originalHash !== stored.originalHash || job.targetRef !== proposal.targetRef) {
    return { kind: 'invalid' };
  }
  const root = job.budgetRootId ? jobs.find(candidate => candidate.id === job.budgetRootId) : job;
  if (!root || root.ownerUserId !== proposal.ownerUserId || root.status !== 'qualified' || root.budgetRootId ||
      jobs.some(sibling => sibling.budgetRootId === root.id &&
        ['planning', 'exploring', 'validating'].includes(sibling.status))) {
    return { kind: 'invalid' };
  }
  const final = (await repository.listCandidatesAsync(job.id)).find(candidate =>
    candidate.id === job.finalCandidateId && candidate.role === 'final');
  if (!final || final.kind !== proposal.kind || final.targetRef !== proposal.targetRef ||
      final.configHash !== stored.finalCandidateHash ||
      evaluationDigest(final.effectiveConfigJson) !== final.configHash ||
      !proposal.changeJson || final.changeJson !== proposal.changeJson) {
    return { kind: 'invalid' };
  }
  const input = evaluationInput(job);
  if (!input || evaluationDigest(evaluationCanonicalJson(input.snapshot)) !== job.originalHash) {
    return { kind: 'invalid' };
  }
  const budget = await repository.getBudgetAsync(job.id);
  if (budget.hasUnknownUsage || budget.outstandingTokens > 0 || budget.settledTokens > budget.maxTokens) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'qualified',
    proof: {
      evaluationId: stored.evaluationId,
      originalHash: stored.originalHash,
      finalCandidateHash: stored.finalCandidateHash,
      job,
      final,
      ...input,
    },
  };
}

/** Closed DTO: no raw execution receipt or local fixture path reaches the queue row. */
export async function projectOrgEvaluationProposalsAsync<T extends AgentOrgProposal>(proposals: T[]): Promise<Array<T & {
  source: string | null;
  preReviewEvaluation: (EvaluationProof & { status: 'qualified' }) | null;
  reviewGuidance: OrgEvaluationReviewGuidance;
}>> {
  if (!proposals.length) return [];
  const repository = new OrgEvaluationRepository();
  const owners = new Map<string, number | null>();
  for (const proposal of proposals) owners.set(ownerKey(proposal.ownerUserId), proposal.ownerUserId);
  const jobsByOwner = new Map<string, OrgEvaluationJob[]>();
  await Promise.all([...owners.entries()].map(async ([key, ownerUserId]) => {
    jobsByOwner.set(key, await repository.listJobsAsync(ownerUserId));
  }));
  return Promise.all(proposals.map(async proposal => {
    const jobs = jobsByOwner.get(ownerKey(proposal.ownerUserId))!;
    const resolved = await resolveExactQualifiedProofAsync(proposal, repository, jobs);
    const meta = provenance(proposal);
    const evaluated = meta?.source === 'org-reviewer-evaluated' || jobs.some(job => job.qualifiedProposalId === proposal.id);
    return {
      ...proposal,
      source: evaluated ? 'org-reviewer-evaluated' : typeof meta?.source === 'string' ? meta.source : null,
      reviewGuidance: projectOrgEvaluationReviewGuidance(
        proposal.provenanceJson, resolved.kind === 'qualified' ? resolved.proof.final : null, proposal.risk,
      ),
      preReviewEvaluation: resolved.kind === 'qualified'
        ? {
          evaluationId: resolved.proof.evaluationId,
          originalHash: resolved.proof.originalHash,
          finalCandidateHash: resolved.proof.finalCandidateHash,
          status: 'qualified' as const,
        }
        : null,
    };
  }));
}

/**
 * Enforces the exact durable proof common to approval and revision. Legacy
 * proposals retain their historical approval authority only when requested by
 * the approval path; a revision always requires a qualified proof.
 */
export async function assertExactQualifiedOrgEvaluationProofAsync(
  proposal: AgentOrgProposal,
  options: { allowLegacy?: boolean } = {},
): Promise<ExactQualifiedOrgEvaluationProof | null> {
  const repository = new OrgEvaluationRepository();
  const jobs = await repository.listJobsAsync(proposal.ownerUserId);
  const resolved = await resolveExactQualifiedProofAsync(proposal, repository, jobs);
  if (resolved.kind === 'qualified') return resolved.proof;
  if (resolved.kind === 'legacy' && options.allowLegacy) return null;
  throw AppError.conflict(
    resolved.kind === 'legacy'
      ? 'Proposal has no exact qualified Org Reviewer evaluation'
      : 'Evaluated proposal proof is incomplete or no longer qualified',
  );
}

/** Must run before validateProposalChange or any live applier call. */
export async function assertOrgEvaluationApprovalAsync(
  proposal: AgentOrgProposal,
  body: Record<string, unknown>,
): Promise<void> {
  if (proposal.status === 'revision-requested' ||
      await new OrgProposalRevisionRepository().findByProposalIdForOwnerAsync(proposal.id, proposal.ownerUserId)) {
    throw AppError.conflict('A revision was requested for this evaluated proposal; the original cannot be approved');
  }
  const qualified = await assertExactQualifiedOrgEvaluationProofAsync(proposal, { allowLegacy: true });
  if (!qualified) return; // Legacy authority remains unchanged.
  if (!proof({ evaluationId: body.expectedEvaluationId, originalHash: body.originalHash,
    finalCandidateHash: body.finalCandidateHash })) throw AppError.badRequest('Exact evaluated version proof is required');
  if (body.expectedEvaluationId !== qualified.evaluationId || body.originalHash !== qualified.originalHash ||
      body.finalCandidateHash !== qualified.finalCandidateHash) {
    throw AppError.conflict('Evaluated version differs from the reviewed proposal');
  }
  try {
    const current = await captureOrgEvaluationTargetAsync({
      kind: qualified.final.kind, targetRef: qualified.job.targetRef,
      expectedRevision: qualified.job.targetRevision, ownerUserId: qualified.job.ownerUserId,
      change: qualified.originalChange, evidenceSessionIds: qualified.evidenceSessionIds,
    });
    if (evaluationDigest(evaluationCanonicalJson(current)) !== qualified.job.originalHash ||
        evaluationCanonicalJson(qualified.snapshot) !== evaluationCanonicalJson(current)) {
      throw Error('Target bytes changed');
    }
    armOrgEvaluationApplyFence(proposal, qualified.snapshot);
  } catch {
    throw AppError.conflict('Evaluated target changed before approval');
  }
}
