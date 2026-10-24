import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runMigrations } from '../../database/migrations';
import { AgentOrgProposalsRepository } from '../agent_org_proposals_repository';
import { OrgProposalRevisionRepository } from '../org_proposal_revision_repository';

const timestamp = '2026-10-23T00:00:00.000Z';
const ownerUserId = 41;
const targetRef = 'agent_config:revision-target';

let db: Database.Database;
let proposals: AgentOrgProposalsRepository;
let revisions: OrgProposalRevisionRepository;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  db.prepare(`INSERT INTO users (id, name, email) VALUES (?, ?, ?)`).run(
    ownerUserId,
    'Revision owner',
    'revision-owner@example.invalid',
  );
  proposals = new AgentOrgProposalsRepository(db);
  revisions = new OrgProposalRevisionRepository(db);
});

afterEach(() => db.close());

async function createEvaluatedProposal(input: { id?: string; owner?: number | null; target?: string } = {}) {
  const ownerUserIdForProposal = input.owner === undefined ? ownerUserId : input.owner;
  const proposal = await proposals.createAsync({
    id: input.id ?? 'revision-proposal',
    kind: 'refine-config',
    risk: 'high',
    status: 'proposed',
    title: 'Evaluated proposal awaiting reviewer feedback',
    ownerUserId: ownerUserIdForProposal,
    targetRef: input.target ?? targetRef,
  });
  db.prepare(`INSERT INTO org_evaluation_jobs
    (id, source_audit_run_id, owner_user_id, status, max_tokens, validation_reserve_tokens,
     original_hash, target_ref, target_revision, input_json, qualified_proposal_id, created_at, updated_at)
    VALUES (?, NULL, ?, 'qualified', 100000, 20000, ?, ?, '7', '{}', ?, ?, ?)`)
    .run(`evaluation-${proposal.id}`, ownerUserIdForProposal, 'a'.repeat(64),
      input.target ?? targetRef, proposal.id, timestamp, timestamp);
  return proposal;
}

describe('OrgProposalRevisionRepository', () => {
  it('does not create a revision request for a system-global evaluated proposal', async () => {
    // Bug this catches: direct repository use retired a NULL-owned proposal into a request no paired scheduler could claim.
    const proposal = await createEvaluatedProposal({ id: 'global-revision-proposal', owner: null });

    const result = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId: null,
      reviewerNote: 'Do not dispatch this unsupported system-global revision.',
    });

    expect(result).toEqual({ status: 'not-revisable' });
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({ status: 'proposed', ownerUserId: null });
    expect(db.prepare('SELECT COUNT(*) AS count FROM org_proposal_revision_requests').get()).toEqual({ count: 0 });
  });

  it('does not lease a legacy system-global revision request', async () => {
    // Bug this catches: a legacy NULL-owned request could still restart global revision dispatch after the route closed it.
    const proposal = await createEvaluatedProposal({ id: 'legacy-global-revision-proposal', owner: null });
    db.prepare(`INSERT INTO org_proposal_revision_requests
      (id, proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note, dispatch_state, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?, 'pending', ?, ?)`).run(
      'legacy-global-revision-request', proposal.id, `evaluation-${proposal.id}`, targetRef,
      'Legacy global revision request.', timestamp, timestamp,
    );

    expect(await revisions.listPendingAsync(null)).toEqual([]);
    expect(await revisions.claimPendingAsync(null)).toBeNull();
    expect(await revisions.findByProposalIdAsync(proposal.id)).toMatchObject({ dispatchState: 'pending', ownerUserId: null });
    db.prepare(`UPDATE org_proposal_revision_requests
      SET dispatch_state='leased', lease_token='legacy-global-lease', lease_expires_at='2099-01-01T00:00:00.000Z'
      WHERE id='legacy-global-revision-request'`).run();
    expect(await revisions.createForRevisionLeaseAsync({
      requestId: 'legacy-global-revision-request', leaseId: 'legacy-global-lease',
      proposal: {
        id: 'legacy-global-replacement', kind: 'refine-config', risk: 'high', status: 'proposed',
        title: 'Unsupported global replacement', targetRef, ownerUserId: null,
      },
    })).toBeNull();
  });

  // Bug this catches: revising a proposal changed its state without a durable owner-scoped request tied to the exact evaluation target.
  it('atomically stores the owner-scoped request and retires the evaluated proposal from approval', async () => {
    const proposal = await createEvaluatedProposal();

    const result = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Prefer the safer configuration variant and retest it.',
    });

    expect(result.status).toBe('created');
    if (result.status !== 'created') throw new Error('Expected revision request creation');
    expect(result.proposal).toMatchObject({ id: proposal.id, status: 'revision-requested' });
    expect(result.proposal.revision).toBe((proposal.revision ?? 0) + 1);
    expect(result.revisionRequest).toMatchObject({
      proposalId: proposal.id,
      evaluationId: `evaluation-${proposal.id}`,
      ownerUserId,
      targetRef,
      reviewerNote: 'Prefer the safer configuration variant and retest it.',
      dispatchState: 'pending',
      dispatchedAt: null,
    });
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({ status: 'revision-requested' });
    await expect(proposals.updateStatusAsync(proposal.id, 'approved')).rejects.toThrow(
      /Illegal agent_org_proposals status transition/,
    );
    expect(db.prepare(`SELECT proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note, dispatch_state
      FROM org_proposal_revision_requests WHERE proposal_id = ?`).get(proposal.id)).toEqual({
      proposal_id: proposal.id,
      evaluation_id: `evaluation-${proposal.id}`,
      owner_user_id: ownerUserId,
      target_ref: targetRef,
      reviewer_note: 'Prefer the safer configuration variant and retest it.',
      dispatch_state: 'pending',
    });
  });

  // Bug this catches: an authenticated reviewer could infer or mutate another owner's proposal through the revise path.
  it('does not disclose or mutate a foreign owner proposal', async () => {
    const proposal = await createEvaluatedProposal();

    const result = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId: ownerUserId + 1,
      reviewerNote: 'This note must not cross the owner boundary.',
    });

    expect(result).toEqual({ status: 'not-found-or-not-owned' });
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({ status: 'proposed' });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM org_proposal_revision_requests`).get()).toEqual({ count: 0 });
  });

  // Bug this catches: an unevaluated queue row could be retired into a revision request with no immutable evaluation lineage.
  it('leaves a proposal approvable when no matching qualified evaluation exists', async () => {
    const proposal = await proposals.createAsync({
      id: 'unevaluated-proposal', kind: 'refine-config', risk: 'high', status: 'proposed',
      title: 'No evaluated lineage', ownerUserId, targetRef,
    });

    const result = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Do not create a revision without an evaluated origin.',
    });

    expect(result).toEqual({ status: 'not-evaluated' });
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({ status: 'proposed' });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM org_proposal_revision_requests`).get()).toEqual({ count: 0 });
  });

  // Bug this catches: a failed request-row insert left the old proposal retired even though no revision could ever be dispatched.
  it('rolls back the lifecycle change when durable request creation fails', async () => {
    const proposal = await createEvaluatedProposal({ id: 'atomic-revision-proposal' });
    db.exec(`CREATE TRIGGER reject_revision_request_insert
      BEFORE INSERT ON org_proposal_revision_requests
      BEGIN SELECT RAISE(ABORT, 'revision request fixture abort'); END;`);

    await expect(revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'This request intentionally exercises rollback.',
    })).rejects.toThrow('revision request fixture abort');

    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({ status: 'proposed' });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM org_proposal_revision_requests`).get()).toEqual({ count: 0 });
  });

  // Bug this catches: two review passes consume the same pending revision request and launch duplicate reevaluations.
  it('leases a pending request exactly once for its owner', async () => {
    const proposal = await createEvaluatedProposal({ id: 'claim-once-proposal' });
    const created = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Use the alternate prompt framing for this target.',
    });
    if (created.status !== 'created') throw new Error('Expected revision request creation');

    const first = await revisions.claimPendingAsync(ownerUserId);
    const second = await revisions.claimPendingAsync(ownerUserId);

    expect(first).toMatchObject({ id: created.revisionRequest.id, dispatchState: 'leased' });
    expect(first?.leaseId).toEqual(expect.any(String));
    expect(first?.dispatchedAt).toEqual(expect.any(String));
    expect(second).toBeNull();
    expect(await revisions.findByProposalIdAsync(proposal.id)).toMatchObject({ dispatchState: 'leased' });
  });

  // Bug this catches: a live reviewer lease could expire during a long bounded evaluation and be reclaimed into duplicate work.
  it('renews only its own live lease before another runner can reclaim it', async () => {
    const proposal = await createEvaluatedProposal({ id: 'renewable-revision-proposal' });
    const created = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Keep this revision lease alive during its bounded evaluation.',
    });
    if (created.status !== 'created') throw new Error('Expected revision request creation');
    const claimed = await revisions.claimPendingAsync(ownerUserId);
    if (!claimed?.leaseId) throw new Error('Expected a leased revision request');
    const nearExpiry = new Date(Date.now() + 5_000).toISOString();
    db.prepare(`UPDATE org_proposal_revision_requests SET lease_expires_at=? WHERE id=?`)
      .run(nearExpiry, claimed.id);

    const renewed = await revisions.renewLeaseAsync({ requestId: claimed.id, leaseId: claimed.leaseId });

    expect(renewed).toMatchObject({ id: claimed.id, dispatchState: 'leased', leaseId: claimed.leaseId });
    expect(Date.parse(renewed!.leaseExpiresAt!)).toBeGreaterThan(Date.parse(nearExpiry));
    expect(await revisions.claimPendingAsync(ownerUserId)).toBeNull();
    expect(await revisions.renewLeaseAsync({ requestId: claimed.id, leaseId: 'stale-lease' })).toBeNull();
  });

  it('reclaims an expired lease after a stopped runner and completes only with a durable replacement', async () => {
    // Bug this catches: a crashed runner left a retired proposal dispatched forever, with no restart recovery or durable outcome binding.
    const proposal = await createEvaluatedProposal({ id: 'restartable-revision-proposal' });
    const created = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Retry the bounded revision after the stopped runner.',
    });
    if (created.status !== 'created') throw new Error('Expected revision request creation');

    const first = await revisions.claimPendingAsync(ownerUserId);
    expect(first).toMatchObject({ id: created.revisionRequest.id, dispatchState: 'leased' });
    db.prepare(`UPDATE org_proposal_revision_requests
      SET lease_expires_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', created.revisionRequest.id);

    const restarted = await revisions.claimPendingAsync(ownerUserId);
    expect(restarted).toMatchObject({ id: created.revisionRequest.id, dispatchState: 'leased' });
    expect(restarted?.leaseId).not.toBe(first?.leaseId);
    expect(await revisions.completeLeaseFromDurableOutcomeAsync({
      requestId: created.revisionRequest.id, leaseId: restarted!.leaseId!,
    })).toBeNull();
    expect(await revisions.findByProposalIdAsync(proposal.id)).toMatchObject({ dispatchState: 'leased' });

    const cycleId = 'restart-revision-cycle';
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id, source_audit_run_id, owner_user_id, status, max_tokens, validation_reserve_tokens,
       original_hash, target_ref, target_revision, input_json, created_at, updated_at)
      VALUES (?, NULL, ?, 'qualified', 100000, 20000, ?, ?, '1', ?, ?, ?)`)
      .run(cycleId, ownerUserId, 'b'.repeat(64), `org-review-cycle:${cycleId}`,
        JSON.stringify({ context: { revisionRequest: { id: created.revisionRequest.id } } }), timestamp, timestamp);
    const replacementChange = JSON.stringify({ configPatch: { field: 'system_prompt', value: 'Recovered revision' } });
    const replacement = await proposals.createAsync({
      id: 'restart-revision-replacement', auditRunId: cycleId, kind: 'refine-config', risk: 'high',
      status: 'proposed', title: 'Durable replacement', ownerUserId, targetRef, changeJson: replacementChange,
      provenanceJson: JSON.stringify({
        source: 'org-reviewer-evaluated', humanReviewRequired: true,
        evaluation: {
          evaluationId: 'restart-revision-child', originalHash: 'c'.repeat(64), finalCandidateHash: 'd'.repeat(64),
        },
      }),
    });
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id,budget_root_id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
       original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,created_at,updated_at)
      VALUES ('restart-revision-child',?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(
      cycleId, ownerUserId, 'c'.repeat(64), targetRef, '1', '{}',
      'restart-revision-final', replacement.id, timestamp, timestamp,
    );
    db.prepare(`INSERT INTO org_evaluation_candidates
      (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
       change_json,parent_candidate_ids_json,created_at)
      VALUES ('restart-revision-final','restart-revision-child','final',0,'refine-config',?,?,?,?, '[]',?)`).run(
      targetRef, 'd'.repeat(64), '{}', replacementChange, timestamp,
    );

    const completed = await revisions.completeLeaseFromDurableOutcomeAsync({
      requestId: created.revisionRequest.id, leaseId: restarted!.leaseId!,
    });
    expect(completed).toMatchObject({
      dispatchState: 'completed', cycleId, replacementProposalId: replacement.id,
    });
    expect(await revisions.claimPendingAsync(ownerUserId)).toBeNull();
  });

  it('does not recover a tool revision whose safety promotion failed before restart', async () => {
    // Bug this catches: restart recovery completed a revision whose tool-install replacement was left pending after safety promotion failed.
    const proposal = await createEvaluatedProposal({ id: 'tool-promotion-failure-proposal' });
    const created = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Retry only after the immutable tool-safety evidence is promotable.',
    });
    if (created.status !== 'created') throw new Error('Expected revision request creation');
    const claimed = await revisions.claimPendingAsync(ownerUserId);
    if (!claimed?.leaseId) throw new Error('Expected a leased revision request');

    const cycleId = 'tool-promotion-failure-cycle';
    const childId = 'tool-promotion-failure-child';
    const replacementId = 'tool-promotion-failure-replacement';
    const changeJson = JSON.stringify({
      toolName: 'reviewed-tool', packageSource: 'local-tarball:sha256:fixture',
      installMethod: 'local-tarball', testPrompts: ['version'],
    });
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
       original_hash,target_ref,target_revision,input_json,created_at,updated_at)
      VALUES (?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?)`).run(
      cycleId, ownerUserId, 'b'.repeat(64), `org-review-cycle:${cycleId}`, '1',
      JSON.stringify({ context: { revisionRequest: { id: created.revisionRequest.id } } }), timestamp, timestamp,
    );
    await proposals.createAsync({
      id: replacementId, auditRunId: cycleId, kind: 'tool-install', risk: 'high', status: 'pending',
      title: 'Tool replacement pending failed safety promotion', ownerUserId, targetRef, changeJson,
      provenanceJson: JSON.stringify({
        source: 'org-reviewer-evaluated', humanReviewRequired: true,
        evaluation: { evaluationId: childId, originalHash: 'c'.repeat(64), finalCandidateHash: 'd'.repeat(64) },
      }),
    });
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id,budget_root_id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
       original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,created_at,updated_at)
      VALUES (?,?,NULL,?,'inconclusive',100000,20000,?,?,?,?,?,?,?,?)`).run(
      childId, cycleId, ownerUserId, 'c'.repeat(64), targetRef, '1',
      JSON.stringify({ snapshot: { targetRef, targetRevision: '1' }, problem: { change: JSON.parse(changeJson), evidence: [] } }),
      `${childId}-final`, replacementId, timestamp, timestamp,
    );
    db.prepare(`INSERT INTO org_evaluation_candidates
      (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
       change_json,parent_candidate_ids_json,created_at)
      VALUES (?,?,'final',0,'tool-install',?,?,?,?, '[]',?)`).run(
      `${childId}-final`, childId, targetRef, 'd'.repeat(64), '{}', changeJson, timestamp,
    );

    expect(await revisions.completeLeaseFromDurableOutcomeAsync({
      requestId: created.revisionRequest.id, leaseId: claimed.leaseId,
    })).toBeNull();
    expect(await revisions.findByProposalIdAsync(proposal.id)).toMatchObject({ dispatchState: 'leased' });
    expect(await revisions.releaseLeaseAsync({ requestId: claimed.id, leaseId: claimed.leaseId })).toBe(true);
    expect(await revisions.claimPendingAsync(ownerUserId)).toMatchObject({
      id: created.revisionRequest.id, dispatchState: 'leased',
    });
  });

  // Bug this catches: the just-added wave-one dispatched rows stayed terminal after SQLite upgraded the request table.
  it('upgrades a legacy dispatched request into a retryable pending request', async () => {
    const proposal = await createEvaluatedProposal({ id: 'legacy-dispatched-proposal' });
    db.exec(`DROP TABLE org_proposal_revision_requests;
      CREATE TABLE org_proposal_revision_requests (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL UNIQUE REFERENCES agent_org_proposals(id),
        evaluation_id TEXT NOT NULL REFERENCES org_evaluation_jobs(id),
        owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        target_ref TEXT NOT NULL,
        reviewer_note TEXT NOT NULL,
        dispatch_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (dispatch_state IN ('pending', 'dispatched')),
        dispatched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`);
    db.prepare(`INSERT INTO org_proposal_revision_requests
      (id, proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note,
       dispatch_state, dispatched_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'dispatched', ?, ?, ?)`)
      .run('legacy-dispatched-request', proposal.id, `evaluation-${proposal.id}`, ownerUserId,
        targetRef, 'Retry the stranded review.', timestamp, timestamp, timestamp);

    runMigrations(db);

    expect(db.prepare(`SELECT dispatch_state, lease_token, lease_expires_at, cycle_id,
      replacement_proposal_id, completed_at, dispatched_at
      FROM org_proposal_revision_requests WHERE id=?`).get('legacy-dispatched-request')).toEqual({
      dispatch_state: 'pending', lease_token: null, lease_expires_at: null, cycle_id: null,
      replacement_proposal_id: null, completed_at: null, dispatched_at: null,
    });
  });

  // Bug this catches: an interrupted SQLite table rebuild could drop the only revision requests before renaming recovery data.
  it('rolls back a failed legacy-table upgrade without losing its dispatched request', async () => {
    const proposal = await createEvaluatedProposal({ id: 'failed-upgrade-proposal' });
    db.exec(`DROP TABLE org_proposal_revision_requests;
      CREATE TABLE org_proposal_revision_requests (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL UNIQUE REFERENCES agent_org_proposals(id),
        evaluation_id TEXT NOT NULL REFERENCES org_evaluation_jobs(id),
        owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        target_ref TEXT NOT NULL,
        reviewer_note TEXT NOT NULL,
        dispatch_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (dispatch_state IN ('pending', 'dispatched')),
        dispatched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`);
    db.prepare(`INSERT INTO org_proposal_revision_requests
      (id, proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note,
       dispatch_state, dispatched_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'dispatched', ?, ?, ?)`)
      .run('failed-upgrade-request', proposal.id, `evaluation-${proposal.id}`, ownerUserId,
        targetRef, 'Preserve this request when rebuilding.', timestamp, timestamp, timestamp);
    const originalExec = db.exec.bind(db);
    const execSpy = vi.spyOn(db, 'exec').mockImplementation((source: string) => {
      if (source.trim().startsWith('ALTER TABLE org_proposal_revision_requests_recovery RENAME')) {
        throw new Error('forced revision-request rename failure');
      }
      return originalExec(source);
    });

    try {
      expect(() => runMigrations(db)).toThrow('forced revision-request rename failure');
    } finally {
      execSpy.mockRestore();
    }

    expect(db.prepare(`SELECT dispatch_state FROM org_proposal_revision_requests WHERE id=?`)
      .get('failed-upgrade-request')).toEqual({ dispatch_state: 'dispatched' });
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
      .get('org_proposal_revision_requests_recovery')).toBeUndefined();

    runMigrations(db);
    expect(db.prepare(`SELECT dispatch_state FROM org_proposal_revision_requests WHERE id=?`)
      .get('failed-upgrade-request')).toEqual({ dispatch_state: 'pending' });
  });

  // Bug this catches: a prior interrupted wave-one rebuild left legacy requests orphaned in its recovery table.
  it('restores a legacy recovery table when a previous boot recreated an empty canonical table', async () => {
    const proposal = await createEvaluatedProposal({ id: 'orphaned-recovery-proposal' });
    db.exec(`DROP TABLE org_proposal_revision_requests;
      CREATE TABLE org_proposal_revision_requests_recovery (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL UNIQUE REFERENCES agent_org_proposals(id),
        evaluation_id TEXT NOT NULL REFERENCES org_evaluation_jobs(id),
        owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        target_ref TEXT NOT NULL,
        reviewer_note TEXT NOT NULL,
        dispatch_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (dispatch_state IN ('pending', 'dispatched')),
        dispatched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE org_proposal_revision_requests (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL UNIQUE REFERENCES agent_org_proposals(id),
        evaluation_id TEXT NOT NULL REFERENCES org_evaluation_jobs(id),
        owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        target_ref TEXT NOT NULL,
        reviewer_note TEXT NOT NULL,
        dispatch_state TEXT NOT NULL DEFAULT 'pending'
          CHECK (dispatch_state IN ('pending', 'leased', 'completed')),
        lease_token TEXT,
        lease_expires_at TEXT,
        cycle_id TEXT REFERENCES org_evaluation_jobs(id),
        replacement_proposal_id TEXT REFERENCES agent_org_proposals(id),
        completed_at TEXT,
        dispatched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`);
    db.prepare(`INSERT INTO org_proposal_revision_requests_recovery
      (id, proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note,
       dispatch_state, dispatched_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'dispatched', ?, ?, ?)`)
      .run('orphaned-recovery-request', proposal.id, `evaluation-${proposal.id}`, ownerUserId,
        targetRef, 'Recover the stranded wave-one request.', timestamp, timestamp, timestamp);

    runMigrations(db);

    expect(db.prepare(`SELECT dispatch_state FROM org_proposal_revision_requests WHERE id=?`)
      .get('orphaned-recovery-request')).toEqual({ dispatch_state: 'pending' });
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
      .get('org_proposal_revision_requests_recovery')).toBeUndefined();
  });

  // Bug this catches: an empty recovery table from an early interrupted rebuild blocked a valid canonical request forever.
  it('drops an empty legacy recovery table while retaining an already-populated canonical request table', async () => {
    const proposal = await createEvaluatedProposal({ id: 'canonical-survives-empty-recovery' });
    const created = await revisions.requestRevisionAsync({
      proposalId: proposal.id,
      ownerUserId,
      reviewerNote: 'Keep the canonical request while clearing an empty recovery table.',
    });
    if (created.status !== 'created') throw new Error('Expected canonical revision request creation');
    db.exec(`CREATE TABLE org_proposal_revision_requests_recovery (
      id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL UNIQUE REFERENCES agent_org_proposals(id),
      evaluation_id TEXT NOT NULL REFERENCES org_evaluation_jobs(id),
      owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      target_ref TEXT NOT NULL,
      reviewer_note TEXT NOT NULL,
      dispatch_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (dispatch_state IN ('pending', 'dispatched')),
      dispatched_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`);

    expect(() => runMigrations(db)).not.toThrow();

    expect(db.prepare(`SELECT id,dispatch_state FROM org_proposal_revision_requests WHERE id=?`)
      .get(created.revisionRequest.id)).toEqual({ id: created.revisionRequest.id, dispatch_state: 'pending' });
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
      .get('org_proposal_revision_requests_recovery')).toBeUndefined();
  });

});
