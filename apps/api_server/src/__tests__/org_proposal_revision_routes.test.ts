import { createHash } from 'node:crypto';
import express from 'express';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';
import { evaluationCanonicalJson, evaluationDigest } from '../services/org_evaluation_integrity';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';

const timestamp = '2026-10-23T00:00:00.000Z';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

let db: Database.Database;
let baseUrl: string;
let close: (() => Promise<void>) | undefined;
let previousDb: ReturnType<typeof import('../database/db')['setDb']>;
let profileId: string;
let ownerUserId: number;
let foreignOwnerUserId: number;
let humanProof: OrgProposalRouteHuman;
let actorHeaders: Map<number, Record<string, string>>;

async function createEvaluatedProposal(ownerUserId: number | null, suffix: string) {
  const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository');
  const { captureOrgEvaluationTargetAsync } = await import('../services/org_evaluation_fixture');
  const targetRef = `agent_config:${profileId}`;
  const snapshot = await captureOrgEvaluationTargetAsync({
    kind: 'refine-config', targetRef, expectedRevision: '0', ownerUserId,
  });
  const originalHash = evaluationDigest(evaluationCanonicalJson(snapshot));
  const changeJson = JSON.stringify({
    configPatch: { agentConfigId: profileId, field: 'model', value: 'anthropic/revised' },
  });
  const effectiveConfigJson = JSON.stringify({ final: `candidate-${suffix}` });
  const finalCandidateHash = digest(effectiveConfigJson);
  const proposal = await new AgentOrgProposalsRepository(db).createAsync({
    id: `revision-proposal-${suffix}`,
    kind: 'refine-config', risk: 'high', status: 'proposed',
    title: `Evaluated proposal ${suffix}`, targetRef, changeJson, ownerUserId,
    provenanceJson: JSON.stringify({
      source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: { evaluationId: `revision-job-${suffix}`, originalHash, finalCandidateHash },
    }),
  });
  db.prepare(`INSERT INTO org_evaluation_jobs
    (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
     original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,
     created_at,updated_at)
    VALUES (?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(
    `revision-job-${suffix}`, ownerUserId, originalHash, targetRef, '0',
    JSON.stringify({ snapshot, problem: { change: JSON.parse(changeJson), evidence: [] } }),
    `revision-final-${suffix}`, proposal.id, timestamp, timestamp,
  );
  db.prepare(`INSERT INTO org_evaluation_candidates
    (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
     change_json,parent_candidate_ids_json,created_at)
    VALUES (?,?,'final',0,'refine-config',?,?,?,?, '[]',?)`).run(
    `revision-final-${suffix}`, `revision-job-${suffix}`, targetRef,
    finalCandidateHash, effectiveConfigJson, changeJson, timestamp,
  );
  return { proposal, targetRef, originalHash, finalCandidateHash };
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('AGENT_LOCAL', 'true');
  const { runMigrations } = await import('../database/migrations');
  const { setDb } = await import('../database/db');
  const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
  const { UsersRepository } = await import('../repositories/users_repository');
  const { registerAllProposalAppliers } = await import('../services/org_proposal_appliers_wiring');
  const { default: orgProposalsRouter } = await import('../routes/org_proposals_routes');
  const { errorHandler } = await import('../middleware/error_handler');
  db = new Database(':memory:');
  runMigrations(db);
  previousDb = setDb(db);
  humanProof = await createOrgProposalRouteHuman();
  actorHeaders = new Map();
  registerAllProposalAppliers();
  ownerUserId = new UsersRepository().create({
    name: 'Revision owner', email: 'revision-owner@example.test', role: 'admin',
  }).id;
  foreignOwnerUserId = new UsersRepository().create({
    name: 'Foreign reviewer', email: 'foreign-reviewer@example.test', role: 'admin',
  }).id;
  profileId = new AgentConfigsRepository().insert({
    label: 'Revision route fixture', icon: 'shield', modelProvider: 'anthropic',
    modelId: 'anthropic/original', allowedSkillsJson: '[]',
  }).id;
  const app = express();
  app.use(express.json());
  app.use('/agent-org-proposals', orgProposalsRouter);
  app.use(errorHandler);
  ({ baseUrl, close } = await startTestServer(app));
});

afterEach(async () => {
  await close?.();
  humanProof?.restore();
  const { setDb } = await import('../database/db');
  setDb(previousDb ?? null);
  db?.close();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function headersForActor(userId: number): Promise<Record<string, string>> {
  const existing = actorHeaders.get(userId);
  if (existing) return existing;
  const { SessionsRepository } = await import('../repositories/sessions_repository');
  const session = await new SessionsRepository().createAsync(userId);
  const headers = { Authorization: `Bearer ${session.token}`, ...humanProof.capabilityHeader };
  actorHeaders.set(userId, headers);
  return headers;
}

const revise = async (proposalId: string, note: unknown, userId: number) => fetch(
  `${baseUrl}/agent-org-proposals/${proposalId}/revise`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...await headersForActor(userId) },
    body: JSON.stringify({ note }),
  },
);

const reviseWithoutAuthorization = (proposalId: string, note: unknown) => fetch(
  `${baseUrl}/agent-org-proposals/${proposalId}/revise`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note }),
  },
);

async function createSolePairedOperator(userId: number): Promise<void> {
  const { initializeMobilePairingSchema, MobileDevicesRepository } = await import('../repositories/mobile_devices_repository');
  initializeMobilePairingSchema(db);
  new MobileDevicesRepository(db).upsertBootstrapDevice({
    id: 'revision-route-operator-device', hostId: 'revision-route-host', userId,
    name: 'Revision route desktop operator', tokenVerifier: 'fixture-verifier',
    revokedAt: null, createdAt: timestamp,
  });
}

describe('evaluated proposal revision route', () => {
  it('requires the explicit authenticated owner even when a sole AGENT_LOCAL paired operator exists', async () => {
    // Paired-device inference must not replace the explicit account required by the private queue.
    const fixture = await createEvaluatedProposal(ownerUserId, 'no-header-local-owner');
    await createSolePairedOperator(ownerUserId);

    const anonymous = await reviseWithoutAuthorization(
      fixture.proposal.id,
      'Re-evaluate the exact owned proposal from the desktop Review Queue.',
    );
    expect(anonymous.status).toBe(401);
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
    const response = await revise(fixture.proposal.id,
      'Re-evaluate the exact owned proposal from the desktop Review Queue.', ownerUserId);

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      proposal: { id: fixture.proposal.id, status: 'revision-requested' },
      revisionRequest: { proposalId: fixture.proposal.id, ownerUserId },
    });
    expect(db.prepare('SELECT owner_user_id FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ owner_user_id: ownerUserId });
  });

  it('rejects an authenticated desktop administrator revision of a qualified system-global proposal', async () => {
    // Bug this catches: a NULL-owned request could be persisted even though no paired desktop scheduler can consume it.
    const fixture = await createEvaluatedProposal(null, 'no-header-global');

    const response = await revise(
      fixture.proposal.id,
      'Re-evaluate this system-global candidate without assigning it to my personal queue.',
      ownerUserId,
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'CONFLICT', message: 'System-global evaluated proposals cannot be revised' },
    });
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
  });

  it('does not let an unidentified local request revise a system-global proposal', async () => {
    // Bug this catches: the AGENT_LOCAL no-header bypass treated a missing operator identity as authorization for NULL-owned proposals.
    const fixture = await createEvaluatedProposal(null, 'unidentified-global');
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 0 });

    const response = await reviseWithoutAuthorization(
      fixture.proposal.id,
      'This request has no paired desktop operator identity.',
    );

    expect(response.status).toBe(401);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
  });

  it('stores an owner-scoped reviewer note and permanently takes the evaluated proposal out of approval', async () => {
    // Bug this catches: a cosmetic Revise action left the old qualified proposal approvable without any durable request.
    const fixture = await createEvaluatedProposal(ownerUserId, 'owned');
    const approvalHeaders = await headersForActor(ownerUserId);
    const decision = await humanProof.displayedDecision(baseUrl, approvalHeaders, fixture.proposal.id);
    const { assertOrgEvaluationApprovalAsync } = await import('../services/org_evaluation_approval');
    await expect(assertOrgEvaluationApprovalAsync(fixture.proposal, {
      expectedEvaluationId: 'revision-job-owned', originalHash: fixture.originalHash,
      finalCandidateHash: fixture.finalCandidateHash,
    })).resolves.toBeUndefined();
    const response = await revise(fixture.proposal.id, 'Keep the scope narrow and repair the missing heading.', ownerUserId);
    expect(response.status).toBe(201);
    const body = await response.json() as {
      proposal: { id: string; status: string };
      revisionRequest: {
        proposalId: string; evaluationId: string; ownerUserId: number;
        targetRef: string; reviewerNote: string; dispatchState: string;
      };
    };
    expect(body).toMatchObject({
      proposal: { id: fixture.proposal.id, status: 'revision-requested' },
      revisionRequest: {
        proposalId: fixture.proposal.id, evaluationId: 'revision-job-owned', ownerUserId,
        targetRef: fixture.targetRef,
        reviewerNote: 'Keep the scope narrow and repair the missing heading.', dispatchState: 'pending',
      },
    });
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'revision-requested' });
    expect(db.prepare(`SELECT proposal_id,evaluation_id,owner_user_id,target_ref,reviewer_note,dispatch_state
      FROM org_proposal_revision_requests WHERE proposal_id=?`).get(fixture.proposal.id)).toEqual({
      proposal_id: fixture.proposal.id, evaluation_id: 'revision-job-owned', owner_user_id: ownerUserId,
      target_ref: fixture.targetRef,
      reviewer_note: 'Keep the scope narrow and repair the missing heading.', dispatch_state: 'pending',
    });
    // Replay the exact pre-revision displayed decision, never sign a replacement after retirement.
    const approval = await fetch(`${baseUrl}/agent-org-proposals/${fixture.proposal.id}/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...approvalHeaders },
      body: JSON.stringify({
        ...decision,
        expectedEvaluationId: 'revision-job-owned', originalHash: fixture.originalHash,
        finalCandidateHash: fixture.finalCandidateHash,
      }),
    });
    expect(approval.status).toBe(409);
  });

  it.each([undefined, '', '   ', 17, 'x'.repeat(4_001), '💡'.repeat(1_001)])(
    'rejects invalid reviewer notes without changing the proposal: %j',
    async note => {
      // Bug this catches: blank or unbounded notes could create unreviewable, ambiguous reruns.
      const fixture = await createEvaluatedProposal(ownerUserId, `invalid-${String(note)}`);
      const response = await revise(fixture.proposal.id, note, ownerUserId);
      expect(response.status).toBe(400);
      expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
        .toEqual({ status: 'proposed' });
      expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
        .get(fixture.proposal.id)).toEqual({ count: 0 });
    },
  );

  it('does not disclose or mutate a proposal owned by another reviewer', async () => {
    // Bug this catches: an ID-guessing reviewer could revise another owner’s evaluated proposal.
    const fixture = await createEvaluatedProposal(ownerUserId, 'foreign');
    expect(db.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 0 });
    const response = await revise(fixture.proposal.id, 'Please reconsider this target.', foreignOwnerUserId);
    expect(response.status).toBe(404);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
  });

  it('conceals an absent proposal id', async () => {
    // Bug this catches: a guessed absent id leaked a different revise failure than a foreign-owned row.
    const response = await revise('does-not-exist', 'Please reconsider this target.', ownerUserId);
    expect(response.status).toBe(404);
  });

  it('rejects a qualified binding whose proposal lacks the closed Org Reviewer proof', async () => {
    // Bug this catches: a manually forged qualified job could be used to queue a revision without an evaluated proposal.
    const fixture = await createEvaluatedProposal(ownerUserId, 'forged-proof');
    db.prepare('UPDATE agent_org_proposals SET provenance_json=NULL WHERE id=?').run(fixture.proposal.id);
    const response = await revise(fixture.proposal.id, 'Repair only the documented failure.', ownerUserId);
    expect(response.status).toBe(409);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
  });

  it('rejects a revision whose final candidate hash does not digest its effective configuration', async () => {
    // Bug this catches: revise accepted a manifest hash that approval would reject as untested configuration bytes.
    const fixture = await createEvaluatedProposal(ownerUserId, 'wrong-effective-config-hash');
    const forgedFinalCandidateHash = digest(fixture.proposal.changeJson!);
    db.prepare('UPDATE org_evaluation_candidates SET config_hash=? WHERE id=?')
      .run(forgedFinalCandidateHash, 'revision-final-wrong-effective-config-hash');
    db.prepare('UPDATE agent_org_proposals SET provenance_json=? WHERE id=?').run(JSON.stringify({
      source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: {
        evaluationId: 'revision-job-wrong-effective-config-hash',
        originalHash: fixture.originalHash,
        finalCandidateHash: forgedFinalCandidateHash,
      },
    }), fixture.proposal.id);

    const response = await revise(fixture.proposal.id, 'Re-evaluate the exact candidate manifest.', ownerUserId);
    expect(response.status).toBe(409);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
  });

  it('rejects a revision whose frozen snapshot was hashed without canonicalization', async () => {
    // Bug this catches: revise accepted JSON.stringify snapshot hashes that approval rejects as noncanonical proof.
    const fixture = await createEvaluatedProposal(ownerUserId, 'noncanonical-snapshot-hash');
    const row = db.prepare('SELECT input_json FROM org_evaluation_jobs WHERE id=?')
      .get('revision-job-noncanonical-snapshot-hash') as { input_json: string };
    const input = JSON.parse(row.input_json) as { snapshot: Record<string, unknown> };
    const reorderedSnapshot = Object.fromEntries(Object.entries(input.snapshot).reverse());
    const forgedOriginalHash = evaluationDigest(JSON.stringify(reorderedSnapshot));
    expect(forgedOriginalHash).not.toBe(evaluationDigest(evaluationCanonicalJson(reorderedSnapshot)));
    db.prepare('UPDATE org_evaluation_jobs SET original_hash=?, input_json=? WHERE id=?').run(
      forgedOriginalHash,
      JSON.stringify({ ...input, snapshot: reorderedSnapshot }),
      'revision-job-noncanonical-snapshot-hash',
    );
    db.prepare('UPDATE agent_org_proposals SET provenance_json=? WHERE id=?').run(JSON.stringify({
      source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: {
        evaluationId: 'revision-job-noncanonical-snapshot-hash',
        originalHash: forgedOriginalHash,
        finalCandidateHash: fixture.finalCandidateHash,
      },
    }), fixture.proposal.id);

    const response = await revise(fixture.proposal.id, 'Regenerate the signed snapshot proof.', ownerUserId);
    expect(response.status).toBe(409);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'proposed' });
    expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ count: 0 });
  });

  it('does not let a foreign owner binding obstruct an owned revision', async () => {
    // Bug this catches: revise materialized every owner’s jobs and let a foreign binding block the owned proof.
    const fixture = await createEvaluatedProposal(ownerUserId, 'foreign-binding');
    db.prepare(`INSERT INTO org_evaluation_jobs
      (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
       original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,
       created_at,updated_at)
      VALUES (?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(
      'foreign-owner-job', foreignOwnerUserId, 'f'.repeat(64), fixture.targetRef, '0',
      JSON.stringify({ privateForeignSnapshot: 'must not enter the owned revision projection' }),
      'foreign-owner-final', fixture.proposal.id, timestamp, timestamp,
    );

    const response = await revise(fixture.proposal.id, 'Keep this owner-scoped retry independent.', ownerUserId);
    expect(response.status).toBe(201);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id))
      .toEqual({ status: 'revision-requested' });
    expect(db.prepare('SELECT evaluation_id, owner_user_id FROM org_proposal_revision_requests WHERE proposal_id=?')
      .get(fixture.proposal.id)).toEqual({ evaluation_id: 'revision-job-foreign-binding', owner_user_id: ownerUserId });
  });

  it('returns conflict when the evaluated proposal cannot be revised again or has no evaluation binding', async () => {
    // Bug this catches: duplicate clicks or unevaluated rows could create competing reruns for one target.
    const fixture = await createEvaluatedProposal(ownerUserId, 'conflict');
    expect((await revise(fixture.proposal.id, 'First revision request.', ownerUserId)).status).toBe(201);
    expect((await revise(fixture.proposal.id, 'Second revision request.', ownerUserId)).status).toBe(409);
    const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository');
    const unevaluated = await new AgentOrgProposalsRepository(db).createAsync({
      kind: 'refine-config', risk: 'high', title: 'No qualified evaluation', ownerUserId,
      targetRef: fixture.targetRef,
      changeJson: JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'model', value: 'anthropic/other' } }),
    });
    expect((await revise(unevaluated.id, 'Needs a new evaluation first.', ownerUserId)).status).toBe(409);
  });
});
