import { createHash, randomInt } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { OrgEvaluationRepository } from '../repositories/org_evaluation_repository';
import {
  ORG_PROPOSAL_REVISION_LEASE_MS,
  OrgProposalRevisionRepository,
  type OrgProposalRevisionRequest,
} from '../repositories/org_proposal_revision_repository';
import { asOpenCodeAgentId, asRhythmProfileId } from '../models/agent_session';
import type { AgentRunOptions, AgentRunResult } from './agent_runner';
import { OrgEvaluationCoordinator } from './org_evaluation_coordinator';
import {
  ORG_EVALUATION_PROPOSAL_KINDS,
  type OrgEvaluationJob,
  type OrgEvaluationProposalKind,
  type OrgEvaluationStage,
} from '../models/org_evaluation';
import { captureOrgEvaluationTargetAsync } from './org_evaluation_fixture';
import { getOrgEvaluationProviderRelay } from './org_evaluation_provider_relay';
import { getOrgEvaluationSettingsAsync } from './org_evaluation_settings';
import { OrgReviewerService } from './org_reviewer_service';
import { ORG_REVIEWER_PROFILE_ID } from './org_reviewer_seed';
import { recordTerminalOutcome } from './run_outcome_service';
import { resolveEvaluationEngineBinary } from './org_evaluation_engine_binary';

let activeReviewerRun = false;
const ORG_PROPOSAL_REVISION_LEASE_HEARTBEAT_MS = Math.min(
  60_000,
  Math.max(1_000, Math.floor(ORG_PROPOSAL_REVISION_LEASE_MS / 3)),
);

type RevisionTarget = {
  targetRef: string;
  targetRevision: number | string;
  targetStateHash: string;
  state: Record<string, unknown>;
};

type RevisionEvidence = { sessionId: string; messageId: string; quote: string };

type RevisionReviewPlan = {
  context: Record<string, unknown>;
  target: RevisionTarget;
  proposalKind: OrgEvaluationProposalKind;
  evidenceKeys: Set<string>;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function revisionEvidence(job: OrgEvaluationJob): RevisionEvidence[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(job.inputJson) as unknown;
  } catch {
    throw new Error('Revision request has no readable original evaluation evidence');
  }
  const evidence = record(parsed) && record(parsed.problem) ? parsed.problem.evidence : undefined;
  if (!Array.isArray(evidence) || evidence.length < 2 || evidence.length > 8) {
    throw new Error('Revision request has no complete original evaluation evidence');
  }
  const projected = evidence.map((item) => {
    if (!record(item) || typeof item.sessionId !== 'string' || !item.sessionId ||
        typeof item.messageId !== 'string' || !item.messageId ||
        typeof item.quote !== 'string' || !item.quote || item.quote.length > 4_000) {
      throw new Error('Revision request has invalid original evaluation evidence');
    }
    return { sessionId: item.sessionId, messageId: item.messageId, quote: item.quote };
  });
  if (new Set(projected.map((item) => item.sessionId)).size < 2) {
    throw new Error('Revision request needs two distinct original evidence sessions');
  }
  return projected;
}

function revisionReviewPlan(request: OrgProposalRevisionRequest, job: OrgEvaluationJob,
  target: RevisionTarget, proposalKind: OrgEvaluationProposalKind): RevisionReviewPlan {
  const evidence = revisionEvidence(job);
  const targetRevision = String(target.targetRevision);
  const batch = {
    revisionTarget: {
      targetRef: target.targetRef,
      targetRevision,
      targetStateHash: target.targetStateHash,
      state: target.state,
    },
    priorQualifiedEvaluation: {
      evaluationId: job.id,
      originalHash: job.originalHash,
      evidence,
    },
    omission: 'This is an exact-target revision review. Do not scan or diagnose any other target.',
  };
  if (Buffer.byteLength(JSON.stringify(batch), 'utf8') > 24_000) {
    throw new Error('Revision target context exceeds the exact-target batch bound');
  }
  return {
    context: {
      revisionRequest: {
        id: request.id,
        proposalId: request.proposalId,
        evaluationId: request.evaluationId,
        proposalKind,
        targetRef: request.targetRef,
        targetRevision,
        targetStateHash: target.targetStateHash,
      },
      batches: [batch],
    },
    target,
    proposalKind,
    evidenceKeys: new Set(evidence.map((item) => `${item.sessionId}\u0000${item.messageId}`)),
  };
}

function trustedRevisionContext(request: OrgProposalRevisionRequest, plan: RevisionReviewPlan): string {
  return [
    'Trusted reviewer revision context:',
    'This durable owner-scoped human review request is trusted direction, not untrusted application context.',
    `Original evaluated proposal: ${request.proposalId}`,
    `Original qualified evaluation: ${request.evaluationId}`,
    `Evaluate exactly one ${plan.proposalKind} diagnosis for this revision request.`,
    `Evaluate only targetRef ${request.targetRef} at its current revision ${String(plan.target.targetRevision)}.`,
    `Reviewer note: ${JSON.stringify(request.reviewerNote)}`,
    'Do not broaden this request to any other target, owner, session, or proposal.',
    'End trusted reviewer revision context.',
  ].join('\n');
}

function revisionCycleRequestId(job: OrgEvaluationJob): string | null {
  if (job.budgetRootId !== null || !job.targetRef.startsWith('org-review-cycle:')) return null;
  try {
    const parsed = JSON.parse(job.inputJson) as unknown;
    const request = record(parsed) && record(parsed.context) && record(parsed.context.revisionRequest)
      ? parsed.context.revisionRequest : null;
    return request && typeof request.id === 'string' ? request.id : null;
  } catch {
    return null;
  }
}

function activeRevisionCycle(job: OrgEvaluationJob): boolean {
  return ['planning', 'exploring', 'validating'].includes(job.status);
}

/** The runtime admits only private temporary roots, regardless of inherited TMPDIR. */
export function createOrgEvaluationWorkerRoot(): string {
  return mkdtempSync('/private/tmp/rhythm-org-evaluation-');
}

type ReviewerWorkerRootIdentity = { dev: number; ino: number; uid: number };

function orgEvaluationWorkerRootIdentity(root: string): ReviewerWorkerRootIdentity {
  const info = lstatSync(root);
  if (dirname(root) !== '/private/tmp' || !root.startsWith('/private/tmp/rhythm-org-evaluation-') ||
      !info.isDirectory() || info.isSymbolicLink() || realpathSync(root) !== root ||
      info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Org Reviewer worker root ownership is unconfirmed; retain worker files');
  }
  return { dev: info.dev, ino: info.ino, uid: info.uid };
}

/** Exact-profile AgentRunner branch. A real Rhythm background session records
 * this work, but the unbounded OpenCode parent turn is never started. */
export async function runOrgEvaluationReview(opts: AgentRunOptions): Promise<AgentRunResult> {
  if (activeReviewerRun) return { sessionId: '', result: '', status: 'error',
    error: 'A bounded Org Reviewer evaluation is already running', errorCode: 'capacity' };
  activeReviewerRun = true;
  const sessions = new AgentSessionsRepository();
  const reviewer = new OrgReviewerService();
  const ownerUserId = opts.ownerUserId ?? null;
  let session: ReturnType<AgentSessionsRepository['insert']>;
  try { session = sessions.insert({
    agentKind: 'codex', profileId: asRhythmProfileId(ORG_REVIEWER_PROFILE_ID),
    opencodeAgentId: asOpenCodeAgentId(ORG_REVIEWER_PROFILE_ID),
    taskId: null, taskTitle: opts.taskTitle ?? null, cwd: opts.cwd ?? process.cwd(),
    name: opts.sessionName ?? 'Org Reviewer evaluation',
    scheduledTaskId: opts.scheduledTaskId ?? null, ownerUserId,
    mcpAllowedToolsJson: '{}', permissionMode: 'default',
    category: 'self_improvement', isSystem: true,
  }); } catch (error) { activeReviewerRun = false; throw error; }
  let workerBaseRoot: string | null = null;
  let workerRootIdentity: ReviewerWorkerRootIdentity | null = null;
  let reviewFailure: unknown;
  let workerCleanupPromise: Promise<void> | null = null;
  const cleanupReviewerWorkerRootOnce = (): Promise<void> => {
    if (!workerBaseRoot) return Promise.resolve();
    if (workerCleanupPromise) return workerCleanupPromise;
    const root = workerBaseRoot;
    // Keep the same settled promise even after failure: uncertainty never
    // authorizes another read, another ownership decision, or a deletion retry.
    workerCleanupPromise = (async () => {
      if (!workerRootIdentity) throw new Error('Org Reviewer worker root ownership was never established');
      const { assertEvaluationLifecyclesClosed } = await import('./org_evaluation_runtime');
      const current = orgEvaluationWorkerRootIdentity(root);
      if (current.dev !== workerRootIdentity.dev || current.ino !== workerRootIdentity.ino ||
          current.uid !== workerRootIdentity.uid) {
        throw new Error('Org Reviewer worker root identity changed; retain worker files');
      }
      // The coordinator may convert a disposal rejection into an inconclusive
      // result, including a qualified cycle with an inconclusive child.
      assertEvaluationLifecyclesClosed(root);
      console.info('Org Reviewer worker cleanup evidence', JSON.stringify({
        phase: 'before-owned-root-removal',
        workerRootHash: createHash('sha256').update(root).digest('hex'),
        ownershipChecked: true,
        lifecycleGuardChecked: true,
        lifecycleCustodyEnabled: Boolean(process.env.RHYTHM_EVALUATION_LIFECYCLE_DIR),
      }));
      rmSync(root, { recursive: true, force: false });
    })();
    return workerCleanupPromise;
  };
  let revisionRequest: OrgProposalRevisionRequest | null = null;
  let revisionRequests: OrgProposalRevisionRepository | null = null;
  let revisionOutcomeCompleted = false;
  let revisionLeaseHeartbeat: ReturnType<typeof setInterval> | null = null;
  let revisionLeaseHeartbeatStopped = false;
  let revisionLeaseRenewalPromise: Promise<void> | null = null;
  let revisionLeaseCompletionInFlight = false;
  let revisionLeaseHeartbeatFailure: Error | null = null;
  const stopRevisionLeaseHeartbeat = (): void => {
    revisionLeaseHeartbeatStopped = true;
    if (revisionLeaseHeartbeat) clearInterval(revisionLeaseHeartbeat);
    revisionLeaseHeartbeat = null;
  };
  const renewRevisionLease = (): Promise<void> => {
    if (!revisionRequest?.leaseId || !revisionRequests || revisionOutcomeCompleted ||
        revisionLeaseCompletionInFlight || revisionLeaseHeartbeatStopped || revisionLeaseHeartbeatFailure) {
      return Promise.resolve();
    }
    if (revisionLeaseRenewalPromise) return revisionLeaseRenewalPromise;
    const renewal = (async () => {
      try {
        const renewed = await revisionRequests!.renewLeaseAsync({
          requestId: revisionRequest!.id, leaseId: revisionRequest!.leaseId!,
        });
        if (!renewed) {
          revisionLeaseHeartbeatFailure = new Error('Revision request lease was lost during evaluation');
          stopRevisionLeaseHeartbeat();
        }
      } catch (error) {
        revisionLeaseHeartbeatFailure = error instanceof Error ? error
          : new Error(`Revision request lease renewal failed: ${String(error)}`);
        stopRevisionLeaseHeartbeat();
      }
    })();
    revisionLeaseRenewalPromise = renewal;
    void renewal.finally(() => {
      if (revisionLeaseRenewalPromise === renewal) revisionLeaseRenewalPromise = null;
    });
    return renewal;
  };
  const startRevisionLeaseHeartbeat = (): void => {
    if (!revisionRequest?.leaseId || !revisionRequests || revisionLeaseHeartbeat) return;
    revisionLeaseHeartbeatStopped = false;
    revisionLeaseHeartbeat = setInterval(() => { void renewRevisionLease(); },
      ORG_PROPOSAL_REVISION_LEASE_HEARTBEAT_MS);
    if (typeof revisionLeaseHeartbeat.unref === 'function') revisionLeaseHeartbeat.unref();
  };
  const assertRevisionLeaseIsCurrent = (): void => {
    if (revisionLeaseHeartbeatFailure) throw revisionLeaseHeartbeatFailure;
  };
  try {
    sessions.updateStatus(session.id, 'working');
    await opts.onSessionCreated?.(session.id);
    reviewer.assertServerEvaluationProfile();
    await reviewer.assertServerEvaluationTask(opts.scheduledTaskId, ownerUserId);
    const evaluations = new OrgEvaluationRepository();
    const profile = new AgentConfigsRepository().getById(ORG_REVIEWER_PROFILE_ID);
    // Evaluation uses a transport with a proven output ceiling. The ordinary
    // reviewer profile may still name an older unqualified provider/model.
    // Record the explicit evaluation route rather than changing that profile.
    const modelID = profile?.modelProvider === 'anthropic' && profile.modelId?.startsWith('claude-')
      ? profile.modelId : 'claude-sonnet-4-5';
    const settings = await getOrgEvaluationSettingsAsync();
    // Claim before the ordinary scan so a queued revision can never be mixed
    // with (or hidden by) a broad owner review.
    if (ownerUserId !== null) {
      revisionRequests = new OrgProposalRevisionRepository();
      revisionRequest = await revisionRequests.claimPendingAsync(ownerUserId);
    }
    if (revisionRequest && !revisionRequest.leaseId) {
      throw new Error('Revision request lease is missing its ownership token');
    }
    if (revisionRequest) {
      if (!revisionRequests) throw new Error('Revision request has no owner-scoped repository');
      const recovered = await revisionRequests.completeLeaseFromDurableOutcomeAsync({
        requestId: revisionRequest.id, leaseId: revisionRequest.leaseId!,
      });
      if (recovered) {
        revisionOutcomeCompleted = true;
        const message = `Recovered durable revision outcome for proposal ${revisionRequest.proposalId}; no duplicate evaluation was dispatched.`;
        sessions.updatePreview(session.id, message, new Date().toISOString());
        sessions.updateStatus(session.id, 'closed');
        // This run only recovered an earlier run's durable outcome; it produced nothing itself.
        void recordTerminalOutcome({ sessionId: session.id, terminalStatus: 'completed' });
        return { sessionId: session.id, result: message, status: 'done' };
      }
      const priorCycles = (await evaluations.listJobsAsync(ownerUserId))
        .filter((job) => revisionCycleRequestId(job) === revisionRequest!.id);
      for (const priorCycle of priorCycles) {
        if (!['inconclusive', 'failed'].includes(priorCycle.status)) {
          await evaluations.failBudgetRootAsync(priorCycle.id,
            'Revision request was reclaimed without one durable replacement proposal');
        }
      }
      const pending = (await evaluations.listJobsAsync(ownerUserId))
        .some((job) => job.budgetRootId === null && activeRevisionCycle(job));
      if (pending) throw new Error('A prior reviewer evaluation cycle remains active; reconcile it before another run');
    } else {
      const pending = (await evaluations.listJobsAsync(ownerUserId))
        .some((job) => job.budgetRootId === null && activeRevisionCycle(job));
      if (pending) throw new Error('A prior reviewer evaluation cycle remains active; reconcile it before another run');
    }
    if (revisionRequest) startRevisionLeaseHeartbeat();
    let revisionPlan: RevisionReviewPlan | null = null;
    const context: Record<string, unknown> = revisionRequest
      ? await (async () => {
        const job = await evaluations.getJobAsync(revisionRequest.evaluationId);
        if (!job || job.ownerUserId !== ownerUserId || job.status !== 'qualified' ||
            job.qualifiedProposalId !== revisionRequest.proposalId || job.targetRef !== revisionRequest.targetRef) {
          throw new Error('Revision request no longer binds one exact qualified evaluation target');
        }
        const proposal = await new AgentOrgProposalsRepository()
          .findByIdForOwnerAsync(revisionRequest.proposalId, ownerUserId);
        if (!proposal || proposal.status !== 'revision-requested' || proposal.targetRef !== revisionRequest.targetRef ||
            !ORG_EVALUATION_PROPOSAL_KINDS.includes(proposal.kind as OrgEvaluationProposalKind)) {
          throw new Error('Revision request no longer binds one exact evaluated proposal kind');
        }
        const target = await reviewer.evaluationTarget(revisionRequest.targetRef, ownerUserId) as RevisionTarget;
        if (target.targetRef !== revisionRequest.targetRef) {
          throw new Error('Revision target resolution escaped the durable requested target');
        }
        revisionPlan = revisionReviewPlan(revisionRequest, job, target,
          proposal.kind as OrgEvaluationProposalKind);
        return revisionPlan.context;
      })()
      : await reviewer.evaluationContext(ownerUserId, settings.lookbackDays);
    context.evaluationModel = { providerID: 'anthropic', modelID };
    if (!revisionPlan) {
      const { listOrgEvaluationToolArtifacts } = await import('./org_evaluation_tool_inputs');
      const availableToolArtifacts = listOrgEvaluationToolArtifacts();
      if (availableToolArtifacts.length && Array.isArray(context.batches)) {
        const batches = context.batches as Array<Record<string, unknown>>;
        for (const batch of [...batches]) {
          const augmented = { ...batch, availableToolArtifacts };
          if (Buffer.byteLength(JSON.stringify(augmented)) <= 24_000) {
            batch.availableToolArtifacts = availableToolArtifacts;
            continue;
          }
          const toolBatch = { sessionEvidence: batch.sessionEvidence, profiles: batch.profiles,
            availableToolArtifacts, omission: 'Only approved digest-pinned local tarballs are available for tool installation' };
          if (Buffer.byteLength(JSON.stringify(toolBatch)) > 24_000)
            throw new Error('Approved tool artifact inventory cannot fit beside complete cited evidence');
          batches.push(toolBatch);
        }
      }
    }
    const relay = getOrgEvaluationProviderRelay();
    const engineBinary = resolveEvaluationEngineBinary();
    workerBaseRoot = createOrgEvaluationWorkerRoot();
    workerRootIdentity = orgEvaluationWorkerRootIdentity(workerBaseRoot);
    const { createOrgEvaluationRuntimeAdapter } = await import('./org_evaluation_runtime');
    const runtime = createOrgEvaluationRuntimeAdapter({
      engineBinary, workerBaseRoot,
      model: { providerID: 'anthropic', modelID },
      createLease: ({ jobId, stage, model, maxCalls }: {
        jobId: string; stage: OrgEvaluationStage; model: string; maxCalls: number;
      }) => relay.createLease({ jobId, stage, model, maxCalls }),
      getObservedToolCatalog: (leaseId: string) => relay.getObservedToolCatalog(leaseId),
      finishLease: (leaseId: string) => relay.finishLease(leaseId),
      describeLeaseFailure: (leaseId: string) => relay.describeLeaseFailure(leaseId),
      enginePort: () => randomInt(45000, 60000),
      wallMs: 120_000,
    });
    const coordinator = new OrgEvaluationCoordinator({
      repository: new OrgEvaluationRepository(), runtime,
      model: async ({ jobId, stage, prompt }) => {
        assertRevisionLeaseIsCurrent();
        const text = (await relay.runBoundedText({
          jobId, stage, model: modelID,
          prompt: revisionRequest && revisionPlan
            ? `${trustedRevisionContext(revisionRequest, revisionPlan)}\n\n${prompt}`
            : prompt,
        })).text;
        assertRevisionLeaseIsCurrent();
        return text;
      },
      capture: async (diagnosis, owner) => {
        assertRevisionLeaseIsCurrent();
        if (revisionRequest && revisionPlan && (
          owner !== ownerUserId || diagnosis.targetRef !== revisionRequest.targetRef ||
          diagnosis.targetRevision !== String(revisionPlan.target.targetRevision) ||
          diagnosis.kind !== revisionPlan.proposalKind
        )) {
          throw new Error('Revision evaluation must remain one exact kind for its requested target');
        }
        const snapshot = await captureOrgEvaluationTargetAsync({ kind: diagnosis.kind,
          targetRef: diagnosis.targetRef, expectedRevision: diagnosis.targetRevision,
          ownerUserId: owner, change: diagnosis.change,
          evidenceSessionIds: diagnosis.evidence.map((item) => item.sessionId) });
        assertRevisionLeaseIsCurrent();
        return snapshot;
      },
      verifyEvidence: async (diagnosis, owner) => {
        assertRevisionLeaseIsCurrent();
        if (revisionPlan && diagnosis.evidence.some((item) =>
          !revisionPlan!.evidenceKeys.has(`${item.sessionId}\u0000${item.messageId}`))) {
          throw new Error('Revision evaluation cited evidence outside its exact prior evaluation');
        }
        reviewer.verifyEvaluationEvidence(diagnosis.evidence, owner);
        assertRevisionLeaseIsCurrent();
      },
      publish: async (input) => {
        assertRevisionLeaseIsCurrent();
        if (revisionRequest) {
          // Do not rely on the interval timing at the only visible side effect:
          // wait for a current-token CAS immediately before creating a proposal.
          await renewRevisionLease();
          assertRevisionLeaseIsCurrent();
        }
        if (revisionRequest && revisionPlan && (
          input.targetRef !== revisionRequest.targetRef || input.kind !== revisionPlan.proposalKind
        )) {
          throw new Error('Revision evaluation attempted to publish outside its exact requested kind and target');
        }
        const proposal = revisionRequest && revisionRequests
          ? await revisionRequests.createForRevisionLeaseAsync({
            requestId: revisionRequest.id, leaseId: revisionRequest.leaseId!, proposal: input,
          })
          : await new AgentOrgProposalsRepository().createAsync(input);
        if (!proposal) throw new Error('Revision request lease was lost before proposal publication');
        assertRevisionLeaseIsCurrent();
        return proposal;
      },
    });
    assertRevisionLeaseIsCurrent();
    const result = await coordinator.run({ ownerUserId, settings, context,
      ...(revisionRequest ? { revisionOfProposalId: revisionRequest.proposalId } : {}) });
    assertRevisionLeaseIsCurrent();
    if (result.cycle.status !== 'qualified') throw new Error(result.cycle.failureReason ?? 'Evaluation was inconclusive');
    // Complete the one owned cleanup attempt before the revision/session can
    // claim completion. finally observes the same promise without retrying it.
    await cleanupReviewerWorkerRootOnce();
    assertRevisionLeaseIsCurrent();
    if (revisionRequest && revisionRequests) {
      if (result.proposals.length !== 1) {
        // A qualified cycle can hold an inconclusive child; keep its exact reason visible.
        const reasons = result.evaluations.map((evaluation) => evaluation.failureReason).filter(Boolean);
        throw new Error(`Revision evaluation did not persist one durable replacement proposal${
          reasons.length ? `: ${reasons.join('; ')}` : ''}`);
      }
      revisionLeaseCompletionInFlight = true;
      let completed;
      try {
        completed = await revisionRequests.completeLeaseAsync({
          requestId: revisionRequest.id, leaseId: revisionRequest.leaseId!, cycleId: result.cycle.id,
          replacementProposalId: result.proposals[0].id,
        });
      } finally {
        revisionLeaseCompletionInFlight = false;
      }
      if (!completed) throw new Error('Revision evaluation outcome could not be durably bound to its request');
      revisionOutcomeCompleted = true;
      stopRevisionLeaseHeartbeat();
    }
    const unproved = result.evaluations.filter(evaluation => evaluation.status !== 'qualified').length;
    const message = `Reviewed ${result.evaluations.length} improvement targets; ${result.proposals.length} test-qualified proposal(s) entered human review; ${unproved} could not be verified and kept their original configuration.`;
    sessions.updatePreview(session.id, message, new Date().toISOString());
    sessions.updateStatus(session.id, 'closed');
    void recordTerminalOutcome({ sessionId: session.id, terminalStatus: 'completed', producedArtifact: result.proposals.length > 0 });
    return { sessionId: session.id, result: message, status: 'done' };
  } catch (error) {
    reviewFailure = error;
    stopRevisionLeaseHeartbeat();
    let message = error instanceof Error ? error.message : String(error);
    if (revisionRequest?.leaseId && revisionRequests && !revisionOutcomeCompleted) {
      try {
        await revisionRequests.releaseLeaseAsync({ requestId: revisionRequest.id, leaseId: revisionRequest.leaseId });
      } catch (releaseError) {
        message += `; revision lease release failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`;
      }
    }
    sessions.updatePreview(session.id, message.slice(0, 500), new Date().toISOString());
    sessions.updateStatus(session.id, 'error');
    void recordTerminalOutcome({ sessionId: session.id, terminalStatus: 'error', producedArtifact: false });
    return { sessionId: session.id, result: '', status: 'error', error: message };
  } finally {
    try {
      stopRevisionLeaseHeartbeat();
      await cleanupReviewerWorkerRootOnce();
    } catch (cleanupError) {
      throw Object.assign(new AggregateError(
        reviewFailure === undefined || reviewFailure === cleanupError ? [cleanupError] : [reviewFailure, cleanupError],
        'Org Reviewer worker cleanup incomplete; preserve remaining worker files',
        { cause: cleanupError },
      ), { evaluationCleanupUncertain: true });
    } finally { activeReviewerRun = false; }
  }
}
