import { holdOrgDecision, assertHeldOrgRequest } from './helpers/org-human-review';
import { observePrivateActor } from './helpers/org-human-review';
import { test as unverified } from '@playwright/test';
import { test, expect, assertResponse, expectOwnedApiErrorLine, localRows, responseFor } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { evaluationCanonicalJson, evaluationDigest } from '../../../api_server/src/services/org_evaluation_integrity';
import { createDeterministicOrgEvaluationFixture } from './helpers/org-evaluation-deterministic-fixture';
import { manifestPathOrNull, sha256, shortNonce, withFixtureDb, type Profile } from './helpers/w2-schedules-fixture';

type Proposal = { id: string; status: string; targetRef: string;
  preReviewEvaluation: { evaluationId: string; originalHash: string; finalCandidateHash: string; status: string } | null };

const title = '[AI GAP:self-improvement-proposals-promotion] O7: approving a qualified evaluated proposal after a human edited its target fails visibly and keeps the human edit byte-identical @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bug: an intervening legitimate edit of the target was overwritten when the older evaluated
  // proposal was approved (journey O7 regression). Also catches the UI reporting success for a
  // refused approval, the proposal leaving 'proposed', and a post-apply/measurement row appearing.
  // Seeded state: the qualified evaluation is constructed exactly as the revise spec seeds it (the
  // paid journey produces a real one); the stale edit and the approval go through the shipped paths.
  const { manifest, api } = await observePrivateActor(page);
  const nonce = shortNonce();
  const profileId = `smoke-stale-${nonce}`;
  const label = `[smoke] stale target ${nonce}`;
  const targetRef = `agent_config:${profileId}`;
  const proposalId = `smoke-stale-proposal-${nonce}`;
  const evaluationId = `smoke-stale-evaluation-${nonce}`;
  const candidateId = `smoke-stale-final-${nonce}`;
  const sourceSessionIds = [`smoke-stale-source-${nonce}-a`, `smoke-stale-source-${nonce}-b`];
  const { wrong, originalPrompt, repairedPrompt, taskPrompt, corePermissionsJson } = createDeterministicOrgEvaluationFixture(nonce);
  const humanPrompt = `${originalPrompt} [smoke] ${nonce} human edit made after the evaluation.`;
  let createdProfile = false;
  let seeded = false;
  const decisions: string[] = [];
  const onRequest = (request: import('@playwright/test').Request) => {
    if (request.method() === 'POST' && /^\/agent-org-proposals\/[^/]+\/(approve|reject|revert|revise)$/.test(new URL(request.url()).pathname))
      decisions.push(new URL(request.url()).pathname);
  };
  page.on('request', onRequest);
  try {
    const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, icon: 'science', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5',
        systemPrompt: originalPrompt, allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson,
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true }) });
    expect(created.status).toBe(201);
    createdProfile = true;

    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.transaction(() => {
      for (const [index, sessionId] of sourceSessionIds.entries()) {
        db.prepare(`INSERT INTO agent_sessions (id,agent_kind,profile_id,status,cwd,name,owner_user_id,category,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, profileId, profileId, 'error', manifest.fixtureRoot,
          `[smoke] stale failure ${nonce} ${index + 1}`, manifest.ownerUserId, 'chat', now, now, now);
        db.prepare('INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,created_at) VALUES (?,?,?,?,?)')
          .run(sessionId, 'input', taskPrompt, taskPrompt, now);
        db.prepare('INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,created_at) VALUES (?,?,?,?,?)')
          .run(sessionId, 'output', wrong, wrong, now);
      }
      const messages = db.prepare(`SELECT id,session_id FROM agent_session_messages WHERE session_id IN (?,?) AND role='output' ORDER BY session_id`)
        .all(...sourceSessionIds);
      const target = db.prepare(`SELECT revision,label,system_prompt,allowed_mcps_json,allowed_skills_json,core_permissions_json,
        allowed_delegates_json,model_provider,model_id,is_manager FROM agent_configs WHERE id=?`).get(profileId)!;
      const targetRevision = String(target.revision);
      const change = JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: repairedPrompt } });
      const snapshot = {
        schemaVersion: 1, kind: 'refine-config', targetRef, targetRevision,
        effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5', source: 'profile' },
        profiles: [{ id: profileId, label: String(target.label), systemPrompt: target.system_prompt,
          revision: Number(target.revision), allowedMcpsJson: target.allowed_mcps_json,
          allowedSkillsJson: target.allowed_skills_json, corePermissionsJson: target.core_permissions_json,
          allowedDelegatesJson: target.allowed_delegates_json, isManager: Boolean(target.is_manager),
          modelProvider: target.model_provider, modelId: target.model_id }],
        skills: [], schedules: [], recipes: [], managedSkillFiles: [], managedSkillAbsences: [],
      };
      const effectiveConfigJson = JSON.stringify({ schemaVersion: 1, executionModel: snapshot.effectiveModel,
        tableHashes: { agent_configs: evaluationDigest(evaluationCanonicalJson({ targetRef, targetRevision, systemPrompt: repairedPrompt })) },
        fileHashes: {} });
      const originalHash = evaluationDigest(evaluationCanonicalJson(snapshot));
      const finalCandidateHash = evaluationDigest(effectiveConfigJson);
      const problem = { kind: 'refine-config', targetRef, targetRevision, title: 'Repair the required exact response',
        rationale: 'Two owner-scoped failures kept the wrong exact response.',
        evidence: messages.map(message => ({ sessionId: String(message.session_id), messageId: String(message.id), quote: wrong })),
        change: JSON.parse(change), cases: [] };
      db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,external,status,title,rationale,signal_ref,target_ref,change_json,
        provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        proposalId, 'refine-config', 'high', 0, 'proposed', `[smoke] stale ${nonce}`, '[smoke] evaluated before a human edit',
        JSON.stringify(problem.evidence), targetRef, change, JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
          evaluation: { evaluationId, originalHash, finalCandidateHash } }), `smoke-stale:${nonce}`, manifest.ownerUserId, now, now);
      db.prepare(`INSERT INTO org_evaluation_jobs (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
        original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,created_at,updated_at)
        VALUES (?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(evaluationId, manifest.ownerUserId, originalHash,
        targetRef, targetRevision, JSON.stringify({ snapshot, problem }), candidateId, proposalId, now, now);
      db.prepare(`INSERT INTO org_evaluation_candidates (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
        change_json,parent_candidate_ids_json,created_at) VALUES (?,?,'final',0,'refine-config',?,?,?,?,'[]',?)`).run(
        candidateId, evaluationId, targetRef, finalCandidateHash, effectiveConfigJson, change, now);
    })());
    seeded = true;

    // The queue projects the proof as qualified, so Approve is genuinely offered.
    const surface = aiSurfaces.find(item => item.slug === 'review')!;
    const queue = await readAiCollection(await openAiSurface(page, surface), surface) as Proposal[];
    const proof = queue.find(row => row.id === proposalId)?.preReviewEvaluation;
    expect(proof, 'seeded evaluation must project as a qualified proof').toMatchObject({ evaluationId, status: 'qualified' });

    // Hold the exact evaluated review before the independent ordinary operator edit.
    const heldApproval = await holdOrgDecision(page, manifest, proposalId, 'approve');

    // A human edits the target the ordinary way after the evaluation.
    const before = await api.json<Profile>(`/agent-configs/${profileId}`);
    const edited = await api.fetch(`/agent-configs/${profileId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: before.revision, systemPrompt: humanPrompt }) });
    expect(edited.status).toBe(200);
    const afterEdit = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(afterEdit.systemPrompt).toBe(humanPrompt);

    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${proposalId}/approve — Evaluated target changed before approval { authUserId: ${manifest.ownerUserId} }`);
    const approval = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/approve`);
    await heldApproval.dialog.getByTestId('proposal-confirm').click();
    const response = await approval;
    assertHeldOrgRequest(response, heldApproval, 409);
    await assertResponse(response, 'POST', `/agent-org-proposals/${proposalId}/approve`, 409);
    const signedProof = response.request().postDataJSON();
    expect({expectedEvaluationId:signedProof.expectedEvaluationId,originalHash:signedProof.originalHash,finalCandidateHash:signedProof.finalCandidateHash}).toEqual({ expectedEvaluationId: evaluationId,
      originalHash: proof!.originalHash, finalCandidateHash: proof!.finalCandidateHash });
    expect(await response.json()).toEqual({ error: { code: 'CONFLICT', message: 'Evaluated target changed before approval' } });
    expect(decisions, 'one approval attempt, no retry').toEqual([`/agent-org-proposals/${proposalId}/approve`]);

    // Fails visibly; nothing deployed or measured; the human edit survives byte-for-byte.
    await expect(page.getByTestId('review-action-error')).toHaveText('Proposal cannot be changed in its current state');
    const finalProfile = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(finalProfile.revision).toBe(afterEdit.revision);
    expect(sha256(finalProfile.systemPrompt ?? '')).toBe(sha256(humanPrompt));
    expect(localRows('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id=?', proposalId))
      .toEqual([{ status: 'proposed', decided_by_user_id: null }]);
    expect(localRows('SELECT proposal_id FROM agent_org_post_apply_events WHERE proposal_id=?', proposalId)).toEqual([]);
    await page.reload();
    await page.getByTestId(`proposal-${proposalId}`).click();
    await expect(page.getByTestId(`proposal-${proposalId}-details`)).toContainText('Deployment: proposed');
  } finally {
    page.off('request', onRequest);
    const errors: string[] = [];
    try {
      if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
        const proposal = db.prepare('SELECT target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(proposalId);
        if (proposal && (proposal.target_ref !== targetRef || proposal.owner_user_id !== manifest.ownerUserId)) throw new Error('foreign proposal');
        if (db.prepare('SELECT proposal_id FROM agent_org_post_apply_events WHERE proposal_id=?').all(proposalId).length)
          throw new Error('stale proposal was applied; retaining fixture');
        const job = db.prepare('SELECT owner_user_id,target_ref FROM org_evaluation_jobs WHERE id=?').get(evaluationId);
        if (job && (job.owner_user_id !== manifest.ownerUserId || job.target_ref !== targetRef)) throw new Error('foreign evaluation');
        db.prepare('DELETE FROM agent_org_proposals WHERE id=?').run(proposalId);
        db.prepare('DELETE FROM org_evaluation_results WHERE job_id=?').run(evaluationId);
        db.prepare('DELETE FROM org_evaluation_candidates WHERE job_id=?').run(evaluationId);
        db.prepare('DELETE FROM org_evaluation_token_reservations WHERE job_id=?').run(evaluationId);
        db.prepare('DELETE FROM org_evaluation_jobs WHERE id=?').run(evaluationId);
        for (const id of sourceSessionIds) {
          const session = db.prepare('SELECT name,owner_user_id FROM agent_sessions WHERE id=?').get(id);
          if (!session) continue;
          if (!String(session.name).startsWith(`[smoke] stale failure ${nonce}`) || session.owner_user_id !== manifest.ownerUserId)
            throw new Error('foreign source session');
          db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(id);
          db.prepare('DELETE FROM agent_sessions WHERE id=?').run(id);
        }
      })());
    } catch (error) { errors.push(`fixture: ${String(error)}`); }
    try {
      if (createdProfile) {
        const current = await api.json<Profile>(`/agent-configs/${profileId}`);
        if (current.label !== label) throw new Error('target label changed');
        const removed = await api.fetch(`/agent-configs/${profileId}`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`profile delete returned ${removed.status}`);
      }
    } catch (error) { errors.push(`profile: ${String(error)}`); }
    expect(errors, 'strict nonce-owned cleanup').toEqual([]);
  }
});
