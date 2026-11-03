import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let db: Database.Database;
let previousDb: ReturnType<typeof import('../../database/db')['setDb']>;
let ownerUserId: number;
let targetRef: string;
let targetResolutionFailure: string | null;
let inconclusiveChildReason: string | null;
const reviewerNote = 'Keep the repair focused on the missing service heading.';

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('AGENT_LOCAL', 'true');
  targetResolutionFailure = null;
  inconclusiveChildReason = null;
  vi.doMock('../org_reviewer_service', () => ({
    OrgReviewerService: class {
      assertServerEvaluationProfile() {}
      async assertServerEvaluationTask() {}
      async evaluationContext() {
        throw new Error('Revision dispatch attempted a broad owner scan instead of its exact target batch');
      }
      async evaluationTarget(ref: string) {
        if (targetResolutionFailure) throw new Error(targetResolutionFailure);
        if (ref !== targetRef) throw new Error(`Revision target escaped its durable target: ${ref}`);
        return {
          targetRef: ref,
          targetRevision: '0',
          targetStateHash: 'revision-target-state',
          state: { type: 'agent_config', id: ref.slice('agent_config:'.length) },
        };
      }
      verifyEvaluationEvidence() {}
    },
  }));
  vi.doMock('../org_evaluation_provider_relay', () => ({
    getOrgEvaluationProviderRelay: () => ({
      createLease: () => ({ id: 'controlled-lease' }),
      getObservedToolCatalog: () => [],
      finishLease: () => undefined,
      describeLeaseFailure: () => null,
      runBoundedText: async ({ prompt }: { prompt: string }) => ({
        text: prompt.includes('Trusted reviewer revision context') && prompt.includes(reviewerNote)
          ? 'trusted-revision-context-received'
          : 'missing-trusted-revision-context',
      }),
    }),
  }));
  vi.doMock('../org_evaluation_engine_binary', () => ({
    resolveEvaluationEngineBinary: () => '/private/tmp/controlled-evaluation-engine',
  }));
  vi.doMock('../org_evaluation_runtime', async (importOriginal) => ({
    ...await importOriginal<typeof import('../org_evaluation_runtime')>(),
    createOrgEvaluationRuntimeAdapter: () => ({}),
  }));
  vi.doMock('../org_evaluation_fixture', () => ({
    captureOrgEvaluationTargetAsync: async (input: { kind: string; targetRef: string; expectedRevision: string }) => ({
      schemaVersion: 1,
      kind: input.kind,
      targetRef: input.targetRef,
      targetRevision: input.expectedRevision,
      effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5', source: 'profile' },
      profiles: [], skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    }),
  }));
  vi.doMock('../run_outcome_service', () => ({ recordTerminalOutcome: async () => undefined }));
  vi.doMock('../org_evaluation_coordinator', () => ({
    OrgEvaluationCoordinator: class {
      constructor(private readonly deps: {
        model(input: { jobId: string; stage: string; prompt: string }): Promise<string>;
        capture(input: Record<string, unknown>, owner: number | null): Promise<unknown>;
        verifyEvidence(input: { evidence: Array<{ sessionId: string; messageId: string }> }, owner: number | null): Promise<void>;
      }) {}

      async run(input: {
        ownerUserId: number | null;
        context: Record<string, unknown>;
        revisionOfProposalId?: string;
      }) {
        const revision = input.context.revisionRequest as {
          id: string; proposalId: string; targetRef: string; targetRevision: string;
        } | undefined;
        if (!revision) {
          return { cycle: { status: 'qualified' }, evaluations: [], proposals: [] };
        }
        const batches = input.context.batches;
        const batch = Array.isArray(batches) && batches.length === 1 &&
          batches[0] && typeof batches[0] === 'object' ? batches[0] as Record<string, unknown> : null;
        const exactTarget = batch?.revisionTarget;
        if (!exactTarget || typeof exactTarget !== 'object' ||
            (exactTarget as Record<string, unknown>).targetRef !== revision.targetRef ||
            (exactTarget as Record<string, unknown>).targetRevision !== revision.targetRevision) {
          throw new Error('Revision dispatch did not supply one bounded exact-target batch');
        }
        if (input.revisionOfProposalId !== revision.proposalId) {
          throw new Error('Revision dispatch omitted its deduplication proposal id');
        }
        if (inconclusiveChildReason) {
          return { cycle: { id: 'controlled-revision-cycle', status: 'qualified' },
            evaluations: [{ status: 'inconclusive', failureReason: inconclusiveChildReason }], proposals: [] };
        }
        const reply = await this.deps.model({
          jobId: 'controlled-revision-job', stage: 'generator', prompt: 'Evaluate only the exact revision target.',
        });
        if (reply !== 'trusted-revision-context-received') {
          throw new Error('Revision note was not provided as trusted reviewer context');
        }
        await this.deps.verifyEvidence({
          evidence: [
            { sessionId: 'owned-one', messageId: 'message-one' },
            { sessionId: 'owned-two', messageId: 'message-two' },
          ],
        }, input.ownerUserId);
        await this.deps.capture({
          kind: 'refine-config', targetRef: revision.targetRef, targetRevision: revision.targetRevision,
          title: 'Revised target', rationale: 'Controlled revision fixture', evidence: [],
          change: { configPatch: { agentConfigId: revision.targetRef.slice('agent_config:'.length), field: 'system_prompt', value: 'Revised heading' } },
          cases: [],
        }, input.ownerUserId);
        db.prepare(`INSERT INTO org_evaluation_jobs
          (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
           original_hash,target_ref,target_revision,input_json,created_at,updated_at)
          VALUES ('controlled-revision-cycle',NULL,?,'qualified',100000,20000,?,?,?,?,?,?)`).run(
          input.ownerUserId, 'c'.repeat(64), 'org-review-cycle:controlled-revision-cycle', '1',
          JSON.stringify({ context: { revisionRequest: { id: revision.id } } }),
          '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z',
        );
        const { AgentOrgProposalsRepository } = await import('../../repositories/agent_org_proposals_repository');
        const changeJson = JSON.stringify({
          configPatch: { agentConfigId: revision.targetRef.slice('agent_config:'.length), field: 'system_prompt', value: 'Revised heading' },
        });
        const proposal = await new AgentOrgProposalsRepository().createAsync({
          auditRunId: 'controlled-revision-cycle', kind: 'refine-config', risk: 'high', status: 'proposed', title: 'Revised target evaluation',
          targetRef: revision.targetRef, ownerUserId: input.ownerUserId,
          changeJson,
          provenanceJson: JSON.stringify({
            source: 'org-reviewer-evaluated', humanReviewRequired: true,
            evaluation: {
              evaluationId: 'controlled-revision-child', originalHash: 'd'.repeat(64), finalCandidateHash: 'e'.repeat(64),
            },
          }),
          dedupKey: `controlled-revision:${revision.proposalId}`,
        });
        db.prepare(`INSERT INTO org_evaluation_jobs
          (id,budget_root_id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
           original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,created_at,updated_at)
          VALUES ('controlled-revision-child','controlled-revision-cycle',NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(
          input.ownerUserId, 'd'.repeat(64), revision.targetRef, revision.targetRevision, '{}',
          'controlled-revision-final', proposal.id,
          '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z',
        );
        db.prepare(`INSERT INTO org_evaluation_candidates
          (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
           change_json,parent_candidate_ids_json,created_at)
          VALUES ('controlled-revision-final','controlled-revision-child','final',0,'refine-config',?,?,?,?, '[]',?)`).run(
          revision.targetRef, 'e'.repeat(64), '{}', changeJson, '2026-10-23T00:00:00.000Z',
        );
        return { cycle: { id: 'controlled-revision-cycle', status: 'qualified' }, evaluations: [{ status: 'qualified' }], proposals: [proposal] };
      }
    },
  }));

  const { runMigrations } = await import('../../database/migrations');
  const { setDb } = await import('../../database/db');
  const { AgentConfigsRepository } = await import('../../repositories/agent_configs_repository');
  const { UsersRepository } = await import('../../repositories/users_repository');
  db = new Database(':memory:');
  runMigrations(db);
  previousDb = setDb(db);
  ownerUserId = new UsersRepository().create({
    name: 'Revision runner owner', email: 'revision-runner-owner@example.test', role: 'admin',
  }).id;
  new AgentConfigsRepository().insert({
    id: 'org-reviewer', label: 'Controlled reviewer', icon: 'shield', modelProvider: 'anthropic',
    modelId: 'claude-sonnet-4-5', allowedMcpsJson: '{}',
  });
  const target = new AgentConfigsRepository().insert({
    id: 'revision-runner-target', label: 'Revision target', icon: 'target', modelProvider: 'anthropic',
    modelId: 'claude-sonnet-4-5', allowedSkillsJson: '[]',
  });
  targetRef = `agent_config:${target.id}`;
});

afterEach(async () => {
  const { setDb } = await import('../../database/db');
  setDb(previousDb ?? null);
  db?.close();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function queueRevisionRequest() {
  const { AgentOrgProposalsRepository } = await import('../../repositories/agent_org_proposals_repository');
  const { OrgProposalRevisionRepository } = await import('../../repositories/org_proposal_revision_repository');
  const proposal = await new AgentOrgProposalsRepository(db).createAsync({
    id: 'old-revision-proposal', kind: 'refine-config', risk: 'high', status: 'proposed',
    title: 'Old evaluated proposal', targetRef, ownerUserId,
    changeJson: JSON.stringify({ configPatch: { agentConfigId: 'revision-runner-target', field: 'system_prompt', value: 'Old heading' } }),
    provenanceJson: JSON.stringify({
      source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: { evaluationId: 'old-revision-evaluation', originalHash: 'a'.repeat(64), finalCandidateHash: 'b'.repeat(64) },
    }),
  });
  db.prepare(`INSERT INTO org_evaluation_jobs
    (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
     original_hash,target_ref,target_revision,input_json,qualified_proposal_id,created_at,updated_at)
    VALUES ('old-revision-evaluation',NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?)`).run(
    ownerUserId, 'a'.repeat(64), targetRef, '0', JSON.stringify({
      snapshot: { targetRef, targetRevision: '0' },
      problem: {
        evidence: [
          { sessionId: 'owned-one', messageId: 'message-one', quote: 'missing heading' },
          { sessionId: 'owned-two', messageId: 'message-two', quote: 'still missing heading' },
        ],
        change: { configPatch: { agentConfigId: 'revision-runner-target', field: 'system_prompt', value: 'Old heading' } },
      },
    }), proposal.id, '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z',
  );
  const requested = await new OrgProposalRevisionRepository(db).requestRevisionAsync({
    proposalId: proposal.id, ownerUserId, reviewerNote,
  });
  if (requested.status !== 'created') throw new Error(`Fixture revision request failed: ${requested.status}`);
  return { proposal, request: requested.revisionRequest };
}

describe('Org Reviewer revision dispatch', () => {
  it('consumes one pending revision once, uses its trusted note, and evaluates only its exact target', async () => {
    // Bug this catches: a pending revision was ignored by a broad scan or dispatched twice against an unrelated target.
    const fixture = await queueRevisionRequest();
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');
    const first = await runOrgEvaluationReview({
      prompt: 'Review revisions', agentConfigId: 'org-reviewer', ownerUserId,
    });
    expect(first.status, first.error).toBe('done');
    const { OrgProposalRevisionRepository } = await import('../../repositories/org_proposal_revision_repository');
    const revisions = new OrgProposalRevisionRepository(db);
    expect(await revisions.findByProposalIdAsync(fixture.proposal.id)).toMatchObject({
      dispatchState: 'completed', reviewerNote, targetRef,
      cycleId: 'controlled-revision-cycle',
    });
    expect(await revisions.listPendingAsync(ownerUserId)).toEqual([]);
    expect(await revisions.claimPendingAsync(ownerUserId)).toBeNull();
    const generated = db.prepare(`SELECT target_ref,status FROM agent_org_proposals
      WHERE dedup_key=?`).get(`controlled-revision:${fixture.proposal.id}`);
    expect(generated).toEqual({ target_ref: targetRef, status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM agent_org_proposals WHERE dedup_key=?')
      .get(`controlled-revision:${fixture.proposal.id}`)).toEqual({ count: 1 });
  });

  it('releases a failed revision lease so the next reviewer invocation can durably replace it', async () => {
    // Bug this catches: target validation failed after claim, leaving the retired proposal permanently dispatched.
    const fixture = await queueRevisionRequest();
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');
    targetResolutionFailure = 'controlled target resolution failure';

    const failed = await runOrgEvaluationReview({
      prompt: 'Review revisions', agentConfigId: 'org-reviewer', ownerUserId,
    });

    expect(failed).toMatchObject({ status: 'error', error: 'controlled target resolution failure' });
    const { OrgProposalRevisionRepository } = await import('../../repositories/org_proposal_revision_repository');
    const revisions = new OrgProposalRevisionRepository(db);
    expect(await revisions.findByProposalIdAsync(fixture.proposal.id)).toMatchObject({ dispatchState: 'pending' });

    targetResolutionFailure = null;
    const resumed = await runOrgEvaluationReview({
      prompt: 'Review revisions', agentConfigId: 'org-reviewer', ownerUserId,
    });

    expect(resumed.status, resumed.error).toBe('done');
    expect(await revisions.findByProposalIdAsync(fixture.proposal.id)).toMatchObject({
      dispatchState: 'completed', cycleId: 'controlled-revision-cycle',
    });
  });

  it('names the inconclusive child reason when a qualified revision cycle yields no proposal', async () => {
    // Bug this catches: the paid revise run reported only "did not persist one durable replacement proposal",
    // hiding why the exact-target child stayed inconclusive.
    const fixture = await queueRevisionRequest();
    inconclusiveChildReason = 'Composed proposal did not pass safe execution';
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');
    const failed = await runOrgEvaluationReview({ prompt: 'Review revisions', agentConfigId: 'org-reviewer', ownerUserId });
    expect(failed).toMatchObject({ status: 'error', error:
      'Revision evaluation did not persist one durable replacement proposal: Composed proposal did not pass safe execution' });
    const { OrgProposalRevisionRepository } = await import('../../repositories/org_proposal_revision_repository');
    expect(await new OrgProposalRevisionRepository(db).findByProposalIdAsync(fixture.proposal.id))
      .toMatchObject({ dispatchState: 'pending' });
  });

  // Bug this catches: restart reconciliation left a second qualified proposal-less revision root behind before retrying.
  it('marks every orphaned qualified revision cycle inconclusive before retrying its request', async () => {
    const fixture = await queueRevisionRequest();
    const { OrgProposalRevisionRepository } = await import('../../repositories/org_proposal_revision_repository');
    const revisions = new OrgProposalRevisionRepository(db);
    const stopped = await revisions.claimPendingAsync(ownerUserId);
    if (!stopped?.leaseId) throw new Error('Expected a leased revision request');
    db.prepare(`UPDATE org_proposal_revision_requests SET lease_expires_at=? WHERE id=?`)
      .run('2000-01-01T00:00:00.000Z', stopped.id);
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
       original_hash,target_ref,target_revision,input_json,created_at,updated_at)
      VALUES ('orphaned-revision-cycle',NULL,?,'qualified',100000,20000,?,?,?,?,?,?)`).run(
      ownerUserId, 'd'.repeat(64), 'org-review-cycle:orphaned-revision-cycle', '1',
      JSON.stringify({ context: { revisionRequest: { id: fixture.request.id } } }),
      '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z',
    );
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
       original_hash,target_ref,target_revision,input_json,created_at,updated_at)
      VALUES ('second-orphaned-revision-cycle',NULL,?,'qualified',100000,20000,?,?,?,?,?,?)`).run(
      ownerUserId, 'e'.repeat(64), 'org-review-cycle:second-orphaned-revision-cycle', '1',
      JSON.stringify({ context: { revisionRequest: { id: fixture.request.id } } }),
      '2026-10-23T00:00:00.000Z', '2026-10-23T00:00:00.000Z',
    );
    targetResolutionFailure = 'stop after orphan reconciliation';
    const { runOrgEvaluationReview } = await import('../org_evaluation_review_runner');

    const retried = await runOrgEvaluationReview({
      prompt: 'Review revisions', agentConfigId: 'org-reviewer', ownerUserId,
    });

    expect(retried).toMatchObject({ status: 'error', error: 'stop after orphan reconciliation' });
    expect(db.prepare(`SELECT id,status,failure_reason FROM org_evaluation_jobs
      WHERE id IN ('orphaned-revision-cycle','second-orphaned-revision-cycle') ORDER BY id`).all()).toEqual([
      {
        id: 'orphaned-revision-cycle',
        status: 'inconclusive',
        failure_reason: 'Revision request was reclaimed without one durable replacement proposal',
      },
      {
        id: 'second-orphaned-revision-cycle',
        status: 'inconclusive',
        failure_reason: 'Revision request was reclaimed without one durable replacement proposal',
      },
    ]);
    expect(await revisions.findByProposalIdAsync(fixture.proposal.id)).toMatchObject({ dispatchState: 'pending' });
  });
});
