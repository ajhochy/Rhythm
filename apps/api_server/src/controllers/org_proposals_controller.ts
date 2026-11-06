import { ordinarySkillCreationReceiptOwnerIds, projectCommittedMissingSkillCreationReview, ordinarySkillCreationAccessView, ordinarySkillCreationState as readOrdinarySkillCreationState, prepareCreatedSkillProfileGrant, createdSkillGrantFence } from '../services/org_proposal_missing_skill_writer';
import type { ExactBodyReview } from '../services/org_proposal_body_targets';
import { orgProposalHumanApprovalDisplay } from '../security/org_proposal_human_authority';
import { projectOrgProposalCommittedBodyReview, orgProposalBodyReceiptOwnerIds } from '../services/org_proposal_body_rollback';
/**
 * Authenticated human review queue. Every proposed self-improvement requires
 * an explicit signed human decision under the 2026-11-05 policy. Rollback is
 * a distinct reviewed action over exact saved/current target and file state.
 */

import type { NextFunction, Request, Response } from 'express';
import { projectLegacySkillPreparation, prepareLegacyGeneratedSkillReview } from '../services/generated_skill_review_preparation';
import type { AgentOrgProposal, RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import { projectGeneratedSkillReview } from '../services/generated_skill_review';

import { AppError } from '../errors/app_error';
import { logger } from '../utils/logger';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { ToolSafetyReportsRepository } from '../repositories/tool_safety_reports_repository';
import {
  authorizeOrgProposalHumanApplication,
  orgProposalHumanApprovalChallenge,
} from '../security/org_proposal_human_authority';
import {
  MAX_ORG_PROPOSAL_REVISION_NOTE_BYTES,
  OrgProposalRevisionRepository,
} from '../repositories/org_proposal_revision_repository';
import { revertProposal } from '../services/org_proposal_apply';
import { authorizeOrgProposalRollback, orgProposalRollbackView } from '../security/org_proposal_rollback_authority';
import { measureProposal } from '../services/org_proposal_measure';
import { validateEvidenceBundle } from '../services/proposal_evidence_validator';
import { buildProposalEvidenceAsync } from '../services/proposal_evidence_builder';
import { attachExperimentSummariesAsync } from '../services/proposal_experiment_summary_service';
import { projectToolSafetyReview } from '../services/tool_safety_review_projection';
import {
  hasSecurityNote,
  requiresSecurityNote,
  validateProposalChange,
} from '../services/org_proposal_apply_service';
import { finalizePostApplyLifecycleAsync } from '../services/post_apply_lifecycle';
import { localOperatorUserId } from '../services/local_operator';
import { CONDITIONAL_TOOL_INSTALL_CONFIRMATION } from '../services/tool_install_safety_policy';
import {
  createAndVetToolInstallProposalAsync,
  denyToolInstallProposalAsync,
} from '../services/tool_install_proposal_lifecycle';
import {
  assertExactQualifiedOrgEvaluationProofAsync,
  assertOrgEvaluationApprovalAsync,
  projectOrgEvaluationProposalsAsync,
} from '../services/org_evaluation_approval';

/**
 * IMPORTANT: AgentOrgProposalsRepository's constructor calls getDb() eagerly
 * and caches the returned connection on `this.db` (unlike most repositories
 * in this codebase, which call getDb() lazily per query). A module-level
 * singleton instance here would therefore capture whichever DB connection
 * was live at import time — wrong in tests that call setDb() per test case,
 * and unsafe if the process ever re-initializes its DB connection. Construct
 * a fresh repository per request instead so every call sees the current
 * connection.
 */
function repo(): AgentOrgProposalsRepository {
  return new AgentOrgProposalsRepository();
}

async function ownedHumanProposal(req: Request, id: string) {
  const actor = req.auth?.user;
  if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0) {
    throw AppError.unauthorized('Sign in to review this proposal');
  }
  const proposal = await repo().findByIdAsync(id);
  if (!proposal || (proposal.ownerUserId === null
    ? actor.role !== 'admin' && actor.role !== 'system'
    : proposal.ownerUserId !== actor.id)) throw AppError.notFound('AgentOrgProposal');
  return proposal;
}

function revisionNote(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      typeof (body as Record<string, unknown>).note !== 'string') {
    throw AppError.badRequest('Revision requires a non-blank reviewer note');
  }
  const note = (body as Record<string, unknown>).note as string;
  const trimmed = note.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_ORG_PROPOSAL_REVISION_NOTE_BYTES) {
    throw AppError.badRequest(
      `Revision reviewer note must be non-blank and at most ${MAX_ORG_PROPOSAL_REVISION_NOTE_BYTES} bytes`,
    );
  }
  return trimmed;
}

function hasOrdinarySkillCreationReceipt(proposal: AgentOrgProposal): boolean {
  try {
    const snapshot: unknown = JSON.parse(proposal.beforeSnapshotJson ?? 'null');
    return !!snapshot && typeof snapshot === 'object' &&
      ['ordinarySkillCreationReceipt', 'ordinarySkillCreationReconciliation'].some(key => Object.prototype.hasOwnProperty.call(snapshot, key));
  } catch { return /"ordinarySkillCreation(?:Receipt|Reconciliation)"\s*:/.test(proposal.beforeSnapshotJson ?? ''); }
}

/** The source fence is read-only; it cannot turn a displayed child into an approval. */
function assertCreatedSkillGrantSource(proposal: AgentOrgProposal): void {
  let provenance: Record<string, unknown> | null = null;
  try { provenance = JSON.parse(proposal.provenanceJson ?? 'null'); }
  catch {
    if ((proposal.provenanceJson ?? '').includes('ordinary-created-skill-grant'))
      throw AppError.conflict('Created skill access source is unavailable');
  }
  if (provenance?.source !== 'ordinary-created-skill-grant') return;
  let change: Record<string, unknown> | null = null;
  try { change = JSON.parse(proposal.changeJson ?? 'null'); } catch { /* Refuse below. */ }
  if (!change || typeof change.agentConfigId !== 'string' || change.field !== 'allowedSkillsJson' ||
      provenance.expectedPriorValue !== null && typeof provenance.expectedPriorValue !== 'string')
    throw AppError.conflict('Created skill access source is unavailable');
  const fence = createdSkillGrantFence(proposal, change.agentConfigId, change.field, provenance.expectedPriorValue);
  if (!fence) throw AppError.conflict('Created skill access source is unavailable');
  fence.assertSourceContext();
}

/** Serialize generated review text, never its filesystem/SQLite custody envelope.
 * This is a pure projection: it does not recapture a target or mint fresh authority. */
function projectGeneratedProposal<T extends AgentOrgProposal>(proposal: T | null) {
  if (!proposal || hasOrdinarySkillCreationReceipt(proposal)) return null;
  let change: Record<string, unknown> | null = null;
  let provenance: Record<string, unknown> | null = null;
  try { change = JSON.parse(proposal.changeJson ?? 'null'); } catch { /* Closed invalid preview below when marked by provenance. */ }
  try { provenance = JSON.parse(proposal.provenanceJson ?? 'null'); } catch { /* Marker in change still identifies generated content. */ }
  if (provenance?.source !== 'automatic-skill-review' &&
      !Object.prototype.hasOwnProperty.call(change ?? {}, 'generatedSkillReview')) return null;
  const generatedSkillReview = projectGeneratedSkillReview(proposal);
  let receipt: Record<string, unknown> | null = null;
  try { receipt = JSON.parse(proposal.beforeSnapshotJson ?? 'null')?.generatedSkillPublication ?? null; } catch { /* No successful receipt claim. */ }
  const committed = receipt?.version === 1 && receipt.outcome === 'committed' &&
    receipt.proposalId === proposal.id && receipt.skillName === generatedSkillReview.skillName &&
    receipt.action === generatedSkillReview.action && receipt.implicitProfileGrant === false &&
    ['pending-engine-reload', 'engine-catalog-confirmed'].includes(String(receipt.projection)) && ['applied', 'measuring', 'active'].includes(proposal.status);
  const generatedSkillState = proposal.status === 'reconciliation-required' ? 'reconciliation-required'
    : committed ? receipt?.projection === 'engine-catalog-confirmed' ? 'catalog-confirmed' : 'committed-pending-reload'
    : proposal.status === 'proposed' ? 'awaiting-human-review' : 'review-required';
  return { ...proposal, changeJson: null, beforeSnapshotJson: null, provenanceJson: null,
    signalRef: null, dedupKey: null, measureReason: null, reconciliationReason: null,
    humanApprovalChallenge: null, humanApprovalConditionalChallenge: null,
    generatedSkillReview, generatedSkillState, legacySkillPreparation: projectLegacySkillPreparation(proposal) };
}

/** Project readable content only after its established source owner check.
 * Invalid/oversized/unavailable custody never turns one row into a queue error. */
function projectExactBodyProposal<T extends RevisionedAgentOrgProposal>(proposal: T, actor: { id: number; role: string }) {
  const ordinaryMarked = hasOrdinarySkillCreationReceipt(proposal);
  if (!ordinaryMarked && (!['refine-skill', 'workflow-prompt-fix', 'consolidate-skill', 'refine-recipe'].includes(proposal.kind)
    || projectGeneratedProposal(proposal))) return null;
  let bodyReview: ExactBodyReview = { kind: 'exact-body-review-v1', contentState: 'invalid' };
  let owners: number[] | null = null;
  let foreign = false;
  let challenge: ReturnType<typeof orgProposalHumanApprovalChallenge> | null = null;
  const pending = proposal.status === 'proposed' || proposal.status === 'failed';
  // A committed/reconciliation marker is never a prospective target. Even an
  // invalid receipt in a later proposed/failed row must remain quarantined.
  let createdSkillAccessReview: ({ kind: 'created-skill-access-v1'; proposalRevision: number } & NonNullable<ReturnType<typeof ordinarySkillCreationAccessView>>) | undefined;
  let ordinarySkillCreationState: 'pending' | 'engine-catalog-confirmed' | undefined;
  try {
    if (ordinaryMarked) {
      owners = ordinarySkillCreationReceiptOwnerIds(proposal);
      if (owners !== null && !owners.some(owner => owner !== actor.id)) {
        bodyReview = projectCommittedMissingSkillCreationReview(proposal, actor.id) ?? bodyReview;
        const access = ordinarySkillCreationAccessView(proposal, actor);
        if (access && bodyReview.contentState === 'complete') {
          createdSkillAccessReview = { kind: 'created-skill-access-v1', proposalRevision: proposal.revision, ...access };
          ordinarySkillCreationState = readOrdinarySkillCreationState(proposal, actor)?.state;
        }
      }
    } else if (pending) {
      // Public text and signature bind ONE exact capture, including its actual owners.
      const displayed = orgProposalHumanApprovalDisplay(proposal, { approverUserId: actor.id });
      bodyReview = displayed.bodyReview ?? bodyReview;
      challenge = displayed.bodyReview?.contentState === 'complete' ? displayed.challenge : null;
    } else {
      owners = orgProposalBodyReceiptOwnerIds(proposal);
      bodyReview = projectOrgProposalCommittedBodyReview(proposal, actor.id) ?? bodyReview;
    }
  } catch (error) {
    foreign = error instanceof AppError && error.statusCode === 403;
    // Scrub the unreviewable row; do not emit custody/error text.
  }
  // Keep the current owner's quarantined ordinary card without revealing a
  // retired source's old title/rationale or allowing a new capture fallback.
  if (ordinaryMarked) foreign = false;
  else foreign ||= owners?.some(owner => owner !== actor.id) ?? false;
  if (foreign) bodyReview = { kind: 'exact-body-review-v1', contentState: 'invalid' };
  const readable = bodyReview.contentState !== 'invalid';
  return { foreign, challenge, actionable: !ordinaryMarked && pending && bodyReview.contentState === 'complete' && challenge !== null,
    projection: { ...proposal, title: readable ? proposal.title : 'Body review unavailable',
      rationale: readable ? proposal.rationale : null, targetRef: readable ? proposal.targetRef : null,
      changeJson: null, beforeSnapshotJson: null, provenanceJson: null, signalRef: null, dedupKey: null,
      measureReason: null, reconciliationReason: null, bodyReview,
      ...(createdSkillAccessReview ? { createdSkillAccessReview, ordinarySkillCreationState } : {}),
      humanApprovalChallenge: null, humanApprovalConditionalChallenge: null } };
}

/** Stable audit actor for an operator using the authenticated local-only bypass. */
export const LOCAL_OPERATOR_ACTOR_ID = 0;

export class OrgProposalsController {
  /** D1.4 — the only authenticated production creation path for tool installs. */
  async createToolInstall(req: Request, res: Response, next: NextFunction) {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.title !== 'string' || body.title.length === 0 ||
          !body.change || typeof body.change !== 'object' || Array.isArray(body.change)) {
        throw AppError.badRequest('tool-install requires a title and a closed change object');
      }
      let proposal;
      try {
        proposal = await createAndVetToolInstallProposalAsync({
          title: body.title,
          change: body.change as Record<string, unknown>,
          rationale: typeof body.rationale === 'string' ? body.rationale : null,
          signalRef: typeof body.signalRef === 'string' ? body.signalRef : null,
          targetRef: typeof body.targetRef === 'string' ? body.targetRef : null,
          dedupKey: typeof body.dedupKey === 'string' ? body.dedupKey : null,
          ownerUserId: req.auth?.user.id ?? null,
        });
      } catch {
        // Never echo caller-controlled payload or sandbox output back to the
        // client; details are fixed-code report reasons where durable.
        throw AppError.badRequest('tool-install proposal validation failed');
      }
      res.status(201).json(proposal);
    } catch (err) {
      next(err);
    }
  }

  /**
   * W6 wiring — POST /:id/experiment. The production DECLARER.
   *
   * An operator supplies the evidence bundle, the two specs, the stopping rule
   * and the exposure cap; this validates the bundle before anything is stored,
   * so an invalid bundle is a 400 here rather than an `inconclusive` discovered
   * a thousand runs later.
   *
   * Deliberately a human path, and deliberately not policy-gated — same
   * authority as approve/revert.
   *
   * C5 — an operator MAY still hand-supply `evidenceBundle` (unchanged
   * behavior: validated exactly as before). When it is omitted, this route
   * calls the deterministic evidence builder (proposal_evidence_builder.ts)
   * to construct one from real durable facts, then validates THAT bundle
   * through the exact same `validateEvidenceBundle` — never a separate,
   * looser path for builder-produced evidence. If no bundle is supplied and
   * none can be built (no qualifying facts, missing target state, an
   * unsupported kind, etc.), this is a 400, not a fabricated bundle.
   */
  async declareExperiment(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const proposal = await ownedHumanProposal(req, id);

      const body = (req.body ?? {}) as Record<string, unknown>;
      let evidenceBundleInput = body.evidenceBundle;
      if (evidenceBundleInput === undefined || evidenceBundleInput === null) {
        const built = await buildProposalEvidenceAsync(proposal);
        if (!built.ok) {
          throw AppError.badRequest(
            `Proposal ${id}: no evidence bundle was supplied and none could be built: ${built.reason}`,
          );
        }
        evidenceBundleInput = built.bundle;
      }
      const validation = validateEvidenceBundle(evidenceBundleInput);
      if (!validation.valid) {
        throw AppError.badRequest(
          `Proposal ${id}: the evidence bundle is not valid: ${validation.reasons.join('; ')}`,
        );
      }

      const { AgentOrgExperimentsRepository } = await import(
        '../repositories/agent_org_experiments_repository'
      );
      let experiment;
      try {
        experiment = await new AgentOrgExperimentsRepository().declareAsync({
          proposalId: id,
          adapter: validation.bundle.experimentAdapter,
          evidenceBundleJson: JSON.stringify(validation.bundle),
          baselineSpecJson: JSON.stringify(body.baselineSpec ?? null),
          candidateSpecJson: JSON.stringify(body.candidateSpec ?? null),
          // The assignment key is what makes the split reproducible, so it is
          // recorded input, never a fresh random value invented per call.
          assignmentKey: String(body.assignmentKey ?? ''),
          stoppingRule: body.stoppingRule as never,
          maxExposure: Number(body.maxExposure),
        });
      } catch (err) {
        // Every throw out of declareAsync is a rejected declaration (a missing
        // field, an unusable stopping rule, a duplicate undecided experiment),
        // not a server fault.
        throw AppError.badRequest(`Proposal ${id}: ${String((err as Error).message ?? err)}`);
      }

      logger.info(
        `[OrgProposalsController] experiment '${experiment.id}' declared for proposal ${id} ` +
        `(adapter=${experiment.adapter}, maxExposure=${experiment.maxExposure})`,
      );
      res.status(201).json(experiment);
    } catch (err) {
      next(err);
    }
  }

  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = req.auth?.user;
      if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0) throw AppError.unauthorized('Sign in to view the proposal queue');
      const status = typeof req.query.status === 'string' ? req.query.status : 'proposed';
      // Candidate bodies can contain private source-session text. Filter
      // before enrichment, including any tool safety or evaluation lookups.
      const proposals = (await repo().listByStatusAsync(status)).filter(proposal =>
        proposal.ownerUserId === actor.id || proposal.ownerUserId === null &&
          (actor.role === 'admin' || actor.role === 'system'));
      // Sign the original repository row and the same durable tool report used
      // for display. Redacted tool apply JSON cannot define approval authority.
      const reports = await new ToolSafetyReportsRepository().findLatestByProposalIdsAsync(
        proposals.filter(proposal => proposal.kind === 'tool-install').map(proposal => proposal.id),
      );
      const reviewable = proposals.flatMap(proposal => {
        const toolSafetyReport = reports.get(proposal.id) ?? null;
        const options = { approverUserId: actor.id, toolSafetyReport };
        const generated = projectGeneratedProposal(proposal);
        const exactBody = projectExactBodyProposal(proposal, actor);
        if (exactBody?.foreign) return [];
        let createdGrantHeld = false;
        try { assertCreatedSkillGrantSource(proposal); } catch { createdGrantHeld = true; }
        // Mint only from the raw row, and only when all exact generated text is displayable.
        const humanApprovalChallenge = createdGrantHeld ? null : exactBody ? exactBody.challenge
          : (!generated || generated.generatedSkillReview.contentState === 'complete' &&
            (proposal.status === 'proposed' || proposal.status === 'failed'))
            ? orgProposalHumanApprovalChallenge(proposal, options) : null;
        return [{
          ...(createdGrantHeld ? { ...proposal, title: 'Skill access review unavailable', rationale: null, targetRef: null,
            changeJson: null, beforeSnapshotJson: null, provenanceJson: null, signalRef: null, dedupKey: null,
            measureReason: null, reconciliationReason: null } : generated ?? exactBody?.projection ?? proposal),
          humanApprovalChallenge,
          // Exact original row + actual signed-in actor, before tool redaction.
          ...orgProposalRollbackView(proposal, actor),
          humanApprovalConditionalChallenge: !generated && !exactBody && proposal.kind === 'tool-install'
            ? orgProposalHumanApprovalChallenge(proposal, {
              ...options, toolSafetyConfirmation: CONDITIONAL_TOOL_INSTALL_CONFIRMATION,
            }) : null,
          ...(proposal.kind === 'tool-install'
            ? { changeJson: null, toolSafety: projectToolSafetyReview(toolSafetyReport) } : {}),
        }];
      });
      // C6-3 — additive per-proposal experiment/deployment summary (collecting
      // progress, eligible/missing counts, treatment integrity, guardrail
      // status, terminal reason, tested spec hashes, stale-before-apply
      // conflict). Every existing field on `proposals` is untouched.
      const withSummaries = await attachExperimentSummariesAsync(reviewable);
      if (status === 'proposed') {
        withSummaries.sort((a, b) => {
          const aConfidence = a.experimentSummary.calibratedConfidence;
          const bConfidence = b.experimentSummary.calibratedConfidence;
          if (aConfidence !== null && bConfidence !== null) return bConfidence - aConfidence;
          if (aConfidence !== null) return -1;
          if (bConfidence !== null) return 1;
          return 0;
        });
      }
      // D1.5: raw tool reports and apply JSON never leave the review boundary.
      res.json(await projectOrgEvaluationProposalsAsync(withSummaries));
    } catch (err) {
      next(err);
    }
  }

  /** Retire an evaluated proposal and queue one owner-scoped exact-target rerun. */
  async revise(req: Request, res: Response, next: NextFunction) {
    try {
      const actorUserId = req.auth?.user.id ?? localOperatorUserId();
      const proposals = repo();
      let proposal = actorUserId === null
        ? null
        : await proposals.findByIdForOwnerAsync(req.params.id, actorUserId);
      const trustedGlobalPrincipal = !!actorUserId && (
        !req.auth || req.auth.user.role === 'admin' || req.auth.user.role === 'system'
      );
      if (!proposal && trustedGlobalPrincipal) {
        proposal = await proposals.findByIdForOwnerAsync(req.params.id, null);
      }
      if (!proposal) throw AppError.notFound('AgentOrgProposal');
      if (proposal.ownerUserId === null) {
        throw AppError.conflict('System-global evaluated proposals cannot be revised');
      }
      await assertExactQualifiedOrgEvaluationProofAsync(proposal);
      const result = await new OrgProposalRevisionRepository().requestRevisionAsync({
        proposalId: req.params.id,
        ownerUserId: proposal.ownerUserId,
        reviewerNote: revisionNote(req.body),
      });
      if (result.status === 'not-found-or-not-owned') throw AppError.notFound('AgentOrgProposal');
      if (result.status === 'not-revisable') {
        throw AppError.conflict(`Proposal ${req.params.id} is not an evaluated proposal awaiting human approval`);
      }
      if (result.status === 'not-evaluated') {
        throw AppError.conflict(`Proposal ${req.params.id} has no exact qualified evaluation to revise`);
      }
      res.status(201).json({ proposal: result.proposal, revisionRequest: result.revisionRequest });
    } catch (err) {
      next(err);
    }
  }

  /** Prepare exact legacy text; this does not authorize or apply it. */
  async prepareGeneratedSkill(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = req.auth?.user;
      if (!actor) throw AppError.unauthorized('Sign in to prepare this review');
      const prepared = await prepareLegacyGeneratedSkillReview(req.params.id, actor.id, req.body);
      res.json({ ...projectGeneratedProposal(prepared),
        humanApprovalChallenge: orgProposalHumanApprovalChallenge(prepared, { approverUserId: actor.id }) });
    } catch (error) { next(error); }
  }

  /** Prepare a separate scope recommendation; this grants no profile access. */
  async prepareCreatedSkillGrant(req: Request, res: Response, next: NextFunction) {
    try {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !Object.prototype.hasOwnProperty.call(body, 'proposalRevision') ||
          !Number.isSafeInteger((body as Record<string, unknown>).proposalRevision) ||
          Number((body as Record<string, unknown>).proposalRevision) < 0)
        throw AppError.badRequest('Skill access preparation requires exactly proposalRevision');
      const proposal = await ownedHumanProposal(req, req.params.id), actor = req.auth!.user;
      const prepared = await prepareCreatedSkillProfileGrant(proposal, actor,
        Number((body as Record<string, unknown>).proposalRevision));
      if (prepared.kind !== 'prepared') { res.json(prepared); return; }
      assertCreatedSkillGrantSource(prepared.proposal);
      res.json({ kind: 'prepared', proposal: { ...prepared.proposal,
        humanApprovalChallenge: orgProposalHumanApprovalChallenge(prepared.proposal, { approverUserId: actor.id }),
        humanApprovalConditionalChallenge: null, ...orgProposalRollbackView(prepared.proposal, actor) } });
    } catch (error) { next(error); }
  }

  async approve(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const proposalsRepo = repo();
      const proposal = await proposalsRepo.findByIdAsync(id);
      // Capability proves the desktop surface, not ownership of every account's
      // queue. Never accept decidedByUserId from request JSON as authority.
      const actor = req.auth?.user;
      if (!actor) throw AppError.unauthorized('Human approver must be signed in');
      if (!proposal || (proposal.ownerUserId === null
        ? actor.role !== 'admin' && actor.role !== 'system'
        : proposal.ownerUserId !== actor.id)) throw AppError.notFound('AgentOrgProposal');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const generated = projectGeneratedProposal(proposal);
      if (generated && generated.generatedSkillReview.contentState !== 'complete') {
        throw AppError.conflict('The complete exact generated skill review is unavailable. Prepare and review it before approval.');
      }
      const exactBody = projectExactBodyProposal(proposal, actor);
      if (exactBody?.foreign) throw AppError.notFound('AgentOrgProposal');
      if (exactBody && !exactBody.actionable) throw AppError.conflict('A complete exact current and resulting body review is required before approval');
      await assertOrgEvaluationApprovalAsync(proposal, body);

      if (proposal.kind !== 'tool-install') {
        if (proposal.status !== 'proposed' && proposal.status !== 'failed') {
          throw AppError.conflict(
            `Proposal ${id} is '${proposal.status}', not 'proposed' (or 'failed', retryable) — cannot approve`,
          );
        }
        if (requiresSecurityNote(proposal) && !hasSecurityNote(proposal)) {
          throw AppError.badRequest(`Proposal ${id} (kind '${proposal.kind}') requires a provenance/security note (provenance_json) before it can be approved`);
        }
        const validation = await validateProposalChange(proposal);
        if (!validation.valid) throw AppError.badRequest(validation.reason ?? `Proposal ${id} failed re-validation at approval time`);
      }

      const decidedByUserId = actor.id;
      const explicitConditionalConfirmation =
        !!req.auth?.user && body.toolSafetyConfirmation === CONDITIONAL_TOOL_INSTALL_CONFIRMATION;
      let outcome;
      try {
        const { applyApprovedProposalAsync } = await import('../services/org_proposal_apply_service');
        // Recheck after asynchronous validation and immediately before entering
        // the existing applier. Scope appliers also enforce their own revision CAS.
        await assertOrgEvaluationApprovalAsync(proposal, body);
        const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
        outcome = await applyApprovedProposalAsync({
          proposal,
          decidedByUserId,
          authority,
          explicitHumanConfirmation: explicitConditionalConfirmation,
          finalizePostApply: finalizePostApplyLifecycleAsync,
          measure: measureProposal,
        });
      } catch (error) {
        if (proposal.kind === 'tool-install') throw AppError.conflict(`Tool-install proposal ${id} cannot be approved at this time`);
        throw error;
      }
      if (outcome.kind === 'conflict') throw AppError.conflict(`Proposal ${id}: ${outcome.reason}`);
      if (outcome.kind === 'reconciliation-required') {
        throw AppError.reconciliationRequired(
          `Proposal ${id}: ${outcome.reason}; ` +
          (outcome.durable ? "the proposal is recorded as 'reconciliation-required'" : 'the reconciliation record itself could NOT be persisted') +
          ' — the proposal, target scope, and projected profile must be inspected before retrying',
        );
      }
      res.json((await projectOrgEvaluationProposalsAsync([projectGeneratedProposal(outcome.proposal) ?? projectExactBodyProposal(outcome.proposal, actor)?.projection ?? outcome.proposal]))[0]);
    } catch (err) {
      next(err);
    }
  }

  /** Explicit human rollback of active/held proposals or an exact committed body receipt. */
  async revert(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const proposal = await ownedHumanProposal(req, id);

      const appliedBody = proposal.status === 'applied' &&
        ['refine-skill', 'workflow-prompt-fix', 'consolidate-skill', 'refine-recipe'].includes(proposal.kind) &&
        orgProposalRollbackView(proposal, req.auth!.user).humanRollbackChallenge !== null;
      if (proposal.status !== 'active' && proposal.status !== 'measuring' && !appliedBody) {
        throw AppError.conflict(
          `Proposal ${id} is not awaiting a supported manual rollback`,
        );
      }

      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw AppError.conflict('A displayed signed rollback decision is required');
      }
      const rollbackAuthority = await authorizeOrgProposalRollback(req, proposal, body);
      const outcome = await revertProposal(proposal, { rollbackAuthority });
      if (outcome === 'unsafe-legacy-scope') {
        throw AppError.conflict(
          `Proposal ${id} uses an unsafe legacy scope snapshot; no changes were made and operator reconciliation is required`,
        );
      }
      if (outcome === 'conflict') {
        throw AppError.conflict(
          `Proposal ${id} could not complete the reviewed rollback; the saved state changed or an exact compensation restored the applied state. Refresh and review again`,
        );
      }
      if (outcome === 'reconciliation-required') {
        throw AppError.reconciliationRequired(
          `Proposal ${id} encountered an indeterminate revert result; the durable database transition may have committed, so the proposal, target scope, and projected profile must be inspected before retrying`,
        );
      }
      if (outcome !== 'reverted') {
        throw AppError.conflict(
          `Proposal ${id} could not be reverted safely; no changes were made and operator reconciliation is required`,
        );
      }

      const reverted = await ownedHumanProposal(req, id);
      if (reverted.status !== 'reverted') throw AppError.reconciliationRequired(
        'The rollback completed but its recorded state changed. Inspect the current proposal before another action',
      );
      res.json((await projectOrgEvaluationProposalsAsync([projectExactBodyProposal(reverted, req.auth!.user)?.projection ?? reverted]))[0]);
    } catch (err) {
      next(err);
    }
  }

  async reject(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const proposal = await ownedHumanProposal(req, id);

      if (proposal.kind === 'tool-install') {
        let rejected;
        try {
          rejected = await denyToolInstallProposalAsync(id, req.auth?.user.id ?? LOCAL_OPERATOR_ACTOR_ID);
        } catch {
          throw AppError.conflict(`Tool-install proposal ${id} cannot be rejected at this time`);
        }
        res.json(projectGeneratedProposal(rejected) ?? (rejected ? projectExactBodyProposal(rejected, req.auth!.user)?.projection : null) ?? rejected);
        return;
      }

      if (proposal.status !== 'proposed') {
        throw AppError.conflict(
          `Proposal ${id} is '${proposal.status}', not 'proposed' — cannot reject`,
        );
      }

      const decidedByUserId = req.auth?.user.id;

      const rejected = await repo().updateStatusAsync(id, 'rejected', { decidedByUserId });
      res.json(projectGeneratedProposal(rejected) ?? (rejected ? projectExactBodyProposal(rejected, req.auth!.user)?.projection : null) ?? rejected);
    } catch (err) {
      next(err);
    }
  }
}
