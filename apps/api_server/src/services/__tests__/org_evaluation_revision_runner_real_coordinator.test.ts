import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runMigrations } from '../../database/migrations';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { OrgEvaluationRepository } from '../../repositories/org_evaluation_repository';
import { OrgProposalRevisionRepository } from '../../repositories/org_proposal_revision_repository';
import { evaluationCanonicalJson, evaluationDigest } from '../org_evaluation_integrity';
import type { OrgEvaluationRuntimePort } from '../org_evaluation_coordinator';

let db: Database.Database;
let previousDb: Database.Database | null;
let ownerUserId: number;
let targetRef: string;
let includeSecondKind: boolean;
let reclaimLeaseOnFreshCapture: boolean;
let captureCount: number;
type CapturePause = { reached: Promise<void>; enter: () => void; resume: () => void; waitForResume: Promise<void> };
let initialCapturePause: CapturePause | null;
let freshCapturePause: CapturePause | null;
let runtime: OrgEvaluationRuntimePort;

const reviewerNote = 'Re-evaluate only the proposal kind and target named in this request.';
const evidence = [
  { sessionId: 'evidence-one', messageId: 'message-one', quote: 'Missing the required service heading.' },
  { sessionId: 'evidence-two', messageId: 'message-two', quote: 'The service heading is still absent.' },
];

function configPatch(value: string) {
  return { configPatch: { agentConfigId: 'real-revision-target', field: 'system_prompt', value } };
}

function diagnosis(kind: 'refine-config' | 'refine-scope') {
  return {
    kind,
    targetRef,
    targetRevision: '0',
    title: `Revision fixture ${kind}`,
    rationale: 'The supplied evidence names one repeated missing service heading.',
    evidence,
    change: kind === 'refine-config' ? configPatch('Always include the service heading.') : {
      scopePatch: { agentConfigId: 'real-revision-target', field: 'allowedSkillsJson', add: ['service-outline'] },
    },
    cases: [
      { key: 'service-summary', prompt: 'Summarize the service.', outputIncludes: ['Service'], outputExcludes: [] },
      { key: 'meeting-summary', prompt: 'Summarize the planning meeting.', outputIncludes: ['Service'], outputExcludes: [] },
    ],
  };
}

function createCapturePause(): CapturePause {
  let enter = (): void => undefined;
  let resume = (): void => undefined;
  const reached = new Promise<void>((resolve) => { enter = resolve; });
  const waitForResume = new Promise<void>((resolve) => { resume = resolve; });
  return { reached, enter, resume, waitForResume };
}

function controlledReceipt(input: Parameters<OrgEvaluationRuntimePort['execute']>[0]) {
  const usage = { totalTokens: 5, inputTokens: 3, outputTokens: 2, cacheReadTokens: null, reasoningTokens: null };
  const taskFixtureHash = evaluationDigest(JSON.stringify({ key: input.task.key, prompt: input.task.prompt }));
  const fixtureOutputHash = 'e'.repeat(64);
  const heldOutArgumentsHash = evaluationDigest(JSON.stringify({ key: input.task.key }));
  return {
    status: 'pass' as const,
    score: input.candidate.role === 'original' ? .25 : 1,
    tokenUsage: usage,
    failureReason: null,
    receiptJson: evaluationCanonicalJson({
      sessionId: `revision-real-${input.candidate.id}-${input.task.key}`,
      engineVersion: 'controlled-non-provider-runtime',
      taskFixtureHash,
      effectiveConfigHash: input.candidate.configHash,
      toolEvents: input.phase === 'validation' ? [{
        type: 'tool', name: 'mcp_dispatch', status: 'completed', callId: 'revision-heldout-read', outputHash: null,
        resultContentHashes: [fixtureOutputHash], turnId: 'revision-validation-turn', partIndex: 1,
        evidenceHash: 'f'.repeat(64), dispatch: {
          family: 'mcp', action: 'execute', name: 'evaluation-heldout_read_heldout', argumentsHash: heldOutArgumentsHash,
        },
      }] : [],
      fixtureToolEvents: input.phase === 'validation' ? [{
        server: 'evaluation-heldout', tool: 'read_heldout', callId: 'revision-heldout-read',
        argumentsHash: heldOutArgumentsHash, outputHash: fixtureOutputHash,
      }] : [],
      ...(input.phase === 'validation' ? {
        outputHash: fixtureOutputHash,
        scoredAnswer: { turnId: 'revision-validation-turn', partIndex: 2, outputHash: fixtureOutputHash },
      } : {}),
      effectProof: {
        manifestHash: input.candidate.configHash,
        negativeGuardsPassed: true,
        workerId: 'revision-controlled-worker',
        workerRootHash: 'a'.repeat(64),
        engineBootId: 'revision-controlled-engine',
        events: [
          { kind: 'profile-projected', source: 'worker-file', subject: input.candidate.targetRef,
            evidenceHash: 'b'.repeat(64), observedAt: '2026-10-23T00:00:00.000Z' },
          { kind: 'agent-output', source: 'engine-session', subject: 'revision-controlled-output',
            evidenceHash: 'c'.repeat(64), observedAt: '2026-10-23T00:00:00.000Z' },
        ],
      },
    }),
  };
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('AGENT_LOCAL', 'true');
  includeSecondKind = true;
  reclaimLeaseOnFreshCapture = false;
  captureCount = 0;
  initialCapturePause = null;
  freshCapturePause = null;
  vi.doMock('../org_reviewer_service', () => ({
    OrgReviewerService: class {
      assertServerEvaluationProfile() {}
      async assertServerEvaluationTask() {}
      async evaluationContext() { throw new Error('Revision run must not use the broad owner context'); }
      async evaluationTarget(ref: string) {
        if (ref !== targetRef) throw new Error(`Unexpected revision target ${ref}`);
        return {
          targetRef: ref,
          targetRevision: '0',
          targetStateHash: 'real-revision-target-state',
          state: { type: 'agent_config', id: 'real-revision-target' },
        };
      }
      verifyEvaluationEvidence() {}
    },
  }));
  vi.doMock('../org_evaluation_settings', () => ({
    getOrgEvaluationSettingsAsync: async () => ({ tokenLimit: 20_000, candidateCount: 2, lookbackDays: 7 }),
  }));
  vi.doMock('../org_evaluation_provider_relay', () => ({
    getOrgEvaluationProviderRelay: () => ({
      createLease: () => ({ id: 'unused-controlled-lease' }),
      getObservedToolCatalog: () => [],
      finishLease: () => undefined,
      describeLeaseFailure: () => null,
      runBoundedText: async ({ stage, prompt }: { stage: string; prompt: string }) => {
        if (stage === 'generator' && prompt.includes('Review the following verified read-only application context.')) {
          return { text: JSON.stringify({
            diagnoses: includeSecondKind ? [diagnosis('refine-config'), diagnosis('refine-scope')]
              : [diagnosis('refine-config')],
          }) };
        }
        if (stage === 'generator') {
          return { text: JSON.stringify({ candidates: [
            configPatch('Always include the Service heading.'),
            configPatch('Start every response with the Service heading.'),
          ] }) };
        }
        if (stage === 'composition') {
          const data = JSON.parse(prompt.split('Untrusted frozen data: ')[1]);
          return { text: JSON.stringify({
            change: configPatch('Always include the Service heading.'),
            parts: data.variants.map((candidate: { id: string }, index: number) => ({
              sourceCandidateId: candidate.id,
              changePath: '/configPatch/value',
              sourceFragment: index === 0 ? 'Always include the Service heading.' : 'Start every response with the Service heading.',
              retained: index === 0,
              reason: index === 0 ? 'Passed the frozen task.' : 'No additional supported benefit.',
              evidenceResultIds: data.observations.filter((result: { candidateId: string }) =>
                result.candidateId === candidate.id).map((result: { id: string }) => result.id),
            })),
          }) };
        }
        throw new Error(`Unexpected controlled model stage ${stage}`);
      },
    }),
  }));
  vi.doMock('../org_evaluation_engine_binary', () => ({
    resolveEvaluationEngineBinary: () => '/private/tmp/controlled-revision-engine',
  }));
  vi.doMock('../org_evaluation_runtime', async (importOriginal) => ({
    ...await importOriginal<typeof import('../org_evaluation_runtime')>(),
    createOrgEvaluationRuntimeAdapter: () => runtime,
  }));
  vi.doMock('../org_evaluation_fixture', async (importOriginal) => ({
    ...await importOriginal<typeof import('../org_evaluation_fixture')>(),
    captureOrgEvaluationTargetAsync: async (input: { kind: string; targetRef: string; expectedRevision: string }) => {
      captureCount += 1;
      if (initialCapturePause && captureCount === 1) {
        initialCapturePause.enter();
        await initialCapturePause.waitForResume;
      }
      if (reclaimLeaseOnFreshCapture && captureCount === 2) {
        db.prepare(`UPDATE org_proposal_revision_requests
          SET lease_expires_at=? WHERE owner_user_id=? AND dispatch_state='leased'`)
          .run('2000-01-01T00:00:00.000Z', ownerUserId);
        const reclaimed = await new OrgProposalRevisionRepository(db).claimPendingAsync(ownerUserId);
        if (!reclaimed?.leaseId) throw new Error('Revision fixture could not reclaim the expired lease');
      }
      if (freshCapturePause && captureCount === 2) {
        freshCapturePause.enter();
        await freshCapturePause.waitForResume;
      }
      return {
        schemaVersion: 1,
        kind: input.kind,
        targetRef: input.targetRef,
        targetRevision: input.expectedRevision,
        effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5', source: 'profile' },
        profiles: [], skills: [], schedules: [], recipes: [], managedSkillFiles: [], managedSkillAbsences: [],
      };
    },
  }));
  vi.doMock('../run_outcome_service', () => ({ recordTerminalOutcome: async () => undefined }));

  db = new Database(':memory:');
  runMigrations(db);
  const { setDb } = await import('../../database/db');
  previousDb = setDb(db);
  const repository = new OrgEvaluationRepository(db);
  runtime = {
    async prepare(input) {
      const manifestJson = evaluationCanonicalJson({ snapshot: input.snapshot, change: JSON.parse(input.changeJson) });
      return { manifestJson, manifestHash: evaluationDigest(manifestJson) };
    },
    async execute(input) {
      const reservationKey = `${input.candidate.id}:${input.task.key}`;
      await repository.reserveTokensAsync({ jobId: input.jobId, stage: input.stage, reservationKey, maxTokens: 10 });
      const output = controlledReceipt(input);
      await repository.settleTokensAsync({ jobId: input.jobId, reservationKey, usage: output.tokenUsage });
      return output;
    },
  };
  const { UsersRepository } = await import('../../repositories/users_repository');
  const { AgentConfigsRepository } = await import('../../repositories/agent_configs_repository');
  const { registerAllProposalAppliers } = await import('../org_proposal_appliers_wiring');
  ownerUserId = new UsersRepository().create({
    name: 'Real coordinator revision owner', email: 'real-coordinator-revision@example.test', role: 'admin',
  }).id;
  new AgentConfigsRepository().insert({
    id: 'org-reviewer', label: 'Controlled reviewer', icon: 'shield', modelProvider: 'anthropic',
    modelId: 'claude-sonnet-4-5', allowedMcpsJson: '{}',
  });
  const target = new AgentConfigsRepository().insert({
    id: 'real-revision-target', label: 'Real coordinator target', icon: 'target', modelProvider: 'anthropic',
    modelId: 'claude-sonnet-4-5', allowedSkillsJson: '[]',
  });
  targetRef = `agent_config:${target.id}`;
  registerAllProposalAppliers();
});

afterEach(async () => {
  vi.useRealTimers();
  const { setDb } = await import('../../database/db');
  setDb(previousDb ?? null);
  db?.close();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function queueRevisionRequest() {
  const proposals = new AgentOrgProposalsRepository(db);
  const proposal = await proposals.createAsync({
    id: 'real-coordinator-old-proposal', kind: 'refine-config', risk: 'high', status: 'proposed',
    title: 'Old evaluated proposal', targetRef, ownerUserId, changeJson: JSON.stringify(configPatch('Old Service heading.')),
    provenanceJson: JSON.stringify({
      source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: { evaluationId: 'real-coordinator-old-evaluation', originalHash: 'a'.repeat(64), finalCandidateHash: 'b'.repeat(64) },
    }),
  });
  db.prepare(`INSERT INTO org_evaluation_jobs
    (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
     original_hash,target_ref,target_revision,input_json,qualified_proposal_id,created_at,updated_at)
    VALUES ('real-coordinator-old-evaluation',NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?)`).run(
    ownerUserId, 'a'.repeat(64), targetRef, '0', JSON.stringify({
      snapshot: { targetRef, targetRevision: '0' }, problem: { evidence, change: configPatch('Old Service heading.') },
    }), proposal.id, '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z',
  );
  const requested = await new OrgProposalRevisionRepository(db).requestRevisionAsync({
    proposalId: proposal.id, ownerUserId, reviewerNote,
  });
  if (requested.status !== 'created') throw new Error(`Revision fixture request failed: ${requested.status}`);
  return { proposal, request: requested.revisionRequest };
}

describe('Org Reviewer revision lifecycle with the real coordinator', () => {
  // Bug this catches: a second same-target diagnosis published an extra replacement before the runner noticed an ambiguous result.
  it('rejects a second revision kind before publication, releases the request, and completes one replacement after restart', async () => {
    const fixture = await queueRevisionRequest();
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');

    const failed = await runOrgEvaluationReview({
      prompt: 'Review the queued revision', agentConfigId: 'org-reviewer', ownerUserId,
    });

    expect(failed).toMatchObject({ status: 'error', error: 'Revision evaluation must remain one exact kind for its requested target' });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM agent_org_proposals WHERE id<>?`)
      .get(fixture.proposal.id)).toEqual({ count: 0 });
    expect(db.prepare(`SELECT status FROM org_evaluation_jobs
      WHERE target_ref LIKE 'org-review-cycle:%' ORDER BY created_at DESC, id DESC LIMIT 1`).get())
      .toEqual({ status: 'inconclusive' });
    const revisions = new OrgProposalRevisionRepository(db);
    expect(await revisions.findByProposalIdAsync(fixture.proposal.id)).toMatchObject({ dispatchState: 'pending' });

    includeSecondKind = false;
    const resumed = await runOrgEvaluationReview({
      prompt: 'Retry the queued revision', agentConfigId: 'org-reviewer', ownerUserId,
    });

    expect(resumed.status, resumed.error).toBe('done');
    const completed = await revisions.findByProposalIdAsync(fixture.proposal.id);
    expect(completed).toMatchObject({ dispatchState: 'completed' });
    expect(db.prepare(`SELECT audit_run_id,target_ref,status FROM agent_org_proposals WHERE id=?`)
      .get(completed!.replacementProposalId)).toEqual({
      audit_run_id: completed!.cycleId,
      target_ref: targetRef,
      status: 'proposed',
    });
  });

  // Bug this catches: a stale runner published a replacement after another runner reclaimed its expired lease.
  it('does not publish a replacement after its revision lease is reclaimed during the final freshness check', async () => {
    const fixture = await queueRevisionRequest();
    includeSecondKind = false;
    reclaimLeaseOnFreshCapture = true;
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');

    const result = await runOrgEvaluationReview({
      prompt: 'Review the queued revision', agentConfigId: 'org-reviewer', ownerUserId,
    });

    expect(db.prepare(`SELECT COUNT(*) AS count FROM agent_org_proposals WHERE id<>?`)
      .get(fixture.proposal.id)).toEqual({ count: 0 });
    expect(result).toMatchObject({ status: 'error', error: 'Revision request lease was lost during evaluation' });
    expect(await new OrgProposalRevisionRepository(db).findByProposalIdAsync(fixture.proposal.id))
      .toMatchObject({ dispatchState: 'leased' });
  });

  // Bug this catches: a bounded but long real review let its live lease expire before publication.
  it('renews the real runner lease while the coordinator is paused before publication', async () => {
    vi.useFakeTimers();
    const fixture = await queueRevisionRequest();
    includeSecondKind = false;
    freshCapturePause = createCapturePause();
    const revisions = new OrgProposalRevisionRepository(db);
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');

    const review = runOrgEvaluationReview({
      prompt: 'Review the queued revision', agentConfigId: 'org-reviewer', ownerUserId,
    });
    await freshCapturePause.reached;
    const before = await revisions.findByProposalIdAsync(fixture.proposal.id);
    expect(before?.leaseExpiresAt).toEqual(expect.any(String));

    await vi.advanceTimersByTimeAsync(6 * 60_000);

    const after = await revisions.findByProposalIdAsync(fixture.proposal.id);
    expect(Date.parse(after!.leaseExpiresAt!)).toBeGreaterThan(Date.parse(before!.leaseExpiresAt!));
    expect(await revisions.claimPendingAsync(ownerUserId)).toBeNull();
    freshCapturePause.resume();

    expect((await review).status).toBe('done');
  });

  // Bug this catches: a runner inserted a stale replacement after its forced pre-publish lease renewal lost ownership.
  it('does not publish after ownership changes between forced renewal and the replacement insert', async () => {
    const fixture = await queueRevisionRequest();
    includeSecondKind = false;
    initialCapturePause = createCapturePause();
    const revisions = new OrgProposalRevisionRepository(db);
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');

    const review = runOrgEvaluationReview({
      prompt: 'Review the queued revision', agentConfigId: 'org-reviewer', ownerUserId,
    });
    await initialCapturePause.reached;
    db.exec(`CREATE TRIGGER release_revision_lease_after_renew
      AFTER UPDATE OF lease_expires_at ON org_proposal_revision_requests
      WHEN NEW.dispatch_state = 'leased' AND NEW.lease_token IS NOT NULL
      BEGIN
        UPDATE org_proposal_revision_requests
          SET dispatch_state = 'pending', lease_token = NULL
          WHERE id = NEW.id;
      END;`);
    initialCapturePause.resume();

    const result = await review;

    expect(db.prepare(`SELECT COUNT(*) AS count FROM agent_org_proposals WHERE id<>?`)
      .get(fixture.proposal.id)).toEqual({ count: 0 });
    expect(result).toMatchObject({ status: 'error', error: 'Revision request lease was lost before proposal publication' });
    expect(await revisions.claimPendingAsync(ownerUserId)).toMatchObject({ dispatchState: 'leased' });
  });
});
