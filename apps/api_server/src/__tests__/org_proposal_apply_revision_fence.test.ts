import { createHash } from 'node:crypto';
import express from 'express';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { evaluationCanonicalJson, evaluationDigest } from '../services/org_evaluation_integrity';
import { startTestServer } from './helpers/real_server';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';

const timestamp = '2026-10-23T00:00:00.000Z';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

let db: Database.Database;
let baseUrl: string;
let close: (() => Promise<void>) | undefined;
let previousDb: ReturnType<typeof import('../database/db')['setDb']>;
let profileId: string;
let ownerUserId: number;
let approvalHeaders: Record<string, string>;
let humanProof: OrgProposalRouteHuman;

async function createEvaluatedProposal() {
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
  const effectiveConfigJson = JSON.stringify({ final: 'race-candidate' });
  const finalCandidateHash = digest(effectiveConfigJson);
  const proposal = await new AgentOrgProposalsRepository(db).createAsync({
    id: 'proposal-apply-revision-fence',
    kind: 'refine-config',
    risk: 'high',
    status: 'proposed',
    title: 'Revision-fenced proposal apply',
    targetRef,
    changeJson,
    ownerUserId,
    provenanceJson: JSON.stringify({
      source: 'org-reviewer-evaluated',
      humanReviewRequired: true,
      evaluation: { evaluationId: 'revision-fence-job', originalHash, finalCandidateHash },
    }),
  });
  db.prepare(`INSERT INTO org_evaluation_jobs
    (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
     original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,
     created_at,updated_at)
    VALUES (?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(
    'revision-fence-job', ownerUserId, originalHash, targetRef, '0',
    JSON.stringify({ snapshot, problem: { change: JSON.parse(changeJson), evidence: [] } }),
    'revision-fence-final', proposal.id, timestamp, timestamp,
  );
  db.prepare(`INSERT INTO org_evaluation_candidates
    (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
     change_json,parent_candidate_ids_json,created_at)
    VALUES (?,?,'final',0,'refine-config',?,?,?,?, '[]',?)`).run(
    'revision-fence-final', 'revision-fence-job', targetRef,
    finalCandidateHash, effectiveConfigJson, changeJson, timestamp,
  );
  return { proposal, originalHash, finalCandidateHash };
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('AGENT_LOCAL', 'true');
  const { runMigrations } = await import('../database/migrations');
  const { setDb } = await import('../database/db');
  const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
  const { UsersRepository } = await import('../repositories/users_repository');
  const { registerAllProposalAppliers } = await import('../services/org_proposal_appliers_wiring');
  const { resetProposalPluginsForTests } = await import('../services/org_proposal_apply_service');
  const { default: orgProposalsRouter } = await import('../routes/org_proposals_routes');
  const { errorHandler } = await import('../middleware/error_handler');
  db = new Database(':memory:');
  runMigrations(db);
  previousDb = setDb(db);
  resetProposalPluginsForTests();
  registerAllProposalAppliers();
  ownerUserId = new UsersRepository().create({
    name: 'Revision fence owner', email: 'revision-fence@example.test', role: 'admin',
  }).id;
  const { SessionsRepository } = await import('../repositories/sessions_repository');
  humanProof = await createOrgProposalRouteHuman();
  const ownerSession = await new SessionsRepository().createAsync(ownerUserId);
  approvalHeaders = { Authorization: `Bearer ${ownerSession.token}`, ...humanProof.capabilityHeader };
  profileId = new AgentConfigsRepository().insert({
    label: 'Revision fence profile', icon: 'shield', modelProvider: 'anthropic',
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
  const { resetProposalPluginsForTests } = await import('../services/org_proposal_apply_service');
  resetProposalPluginsForTests();
  setDb(previousDb ?? null);
  db?.close();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('proposal apply revision fence', () => {
  it('preclaims a proposed row before a concurrent revise can reach the target', async () => {
    // Bug this catches: revise could retire a proposal after its applier had already mutated the live profile.
    const fixture = await createEvaluatedProposal();
    const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
    const { registerProposalApplier } = await import('../services/org_proposal_apply_service');
    let enteredApplier!: () => void;
    let releaseApplier!: () => void;
    const applierEntered = new Promise<void>((resolve) => { enteredApplier = resolve; });
    const applierReleased = new Promise<void>((resolve) => { releaseApplier = resolve; });
    registerProposalApplier('refine-config', async () => {
      enteredApplier();
      await applierReleased;
      new AgentConfigsRepository().update(profileId, { modelId: 'anthropic/applied' });
      return { measurable: false };
    });

    const headers = {
      'content-type': 'application/json',
      ...approvalHeaders,
    };
    const decision = await humanProof.displayedDecision(baseUrl, headers, fixture.proposal.id);
    const pendingApproval = new AbortController();
    const approvalDeadline = setTimeout(() => pendingApproval.abort(), 4_000);
    const approval = fetch(`${baseUrl}/agent-org-proposals/${fixture.proposal.id}/approve`, {
      method: 'POST',
      signal: pendingApproval.signal,
      headers,
      body: JSON.stringify({
        ...decision,
        expectedEvaluationId: 'revision-fence-job',
        originalHash: fixture.originalHash,
        finalCandidateHash: fixture.finalCandidateHash,
      }),
    });
    let released = false;
    try {
      await Promise.race([
        applierEntered,
        approval.then((response) => {
          throw new Error(`Approval finished before the fenced applier: HTTP ${response.status}`);
        }),
      ]);
      const revise = await fetch(`${baseUrl}/agent-org-proposals/${fixture.proposal.id}/revise`, {
        method: 'POST', signal: pendingApproval.signal, headers, body: JSON.stringify({ note: 'Keep the qualified target unchanged.' }),
      });
      releaseApplier();
      released = true;
      const approved = await approval;

      expect(revise.status).toBe(409);
      expect(approved.status).toBe(200);
      expect(new AgentConfigsRepository().getById(profileId)?.modelId).toBe('anthropic/applied');
      expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id = ?').get(fixture.proposal.id))
        .toEqual({ status: 'applied' });
      expect(db.prepare('SELECT count(*) AS count FROM org_proposal_revision_requests WHERE proposal_id = ?')
        .get(fixture.proposal.id)).toEqual({ count: 0 });
    } finally {
      clearTimeout(approvalDeadline);
      if (!released) releaseApplier();
      pendingApproval.abort();
      await approval.catch(() => undefined);
    }
  });
});
