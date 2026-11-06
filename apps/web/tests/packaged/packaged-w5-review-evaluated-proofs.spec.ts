import { holdOrgDecision, rejectMalformedEvaluationInUi, pauseHeldApprovalUntilRetired } from './helpers/org-human-review';
import { observePrivateActor } from './helpers/org-human-review';
import { test as unverified, type Request } from '@playwright/test';
import { test, expect, assertResponse, expectOwnedApiErrorLine, expectRetiredProposalApprovalConflict, localRows,
  responseFor } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { evaluationCanonicalJson, evaluationDigest } from '../../../api_server/src/services/org_evaluation_integrity';
import { createDeterministicOrgEvaluationFixture } from './helpers/org-evaluation-deterministic-fixture';
import { manifestPathOrNull, sha256, shortNonce, withFixtureDb, type Profile } from './helpers/w2-schedules-fixture';

type Proof = { evaluationId: string; originalHash: string; finalCandidateHash: string };
type Proposal = { id: string; status: string; targetRef: string; source: string | null;
  preReviewEvaluation: (Proof & { status: string }) | null;
  reviewGuidance: { state: string; source?: string; plan?: typeof verificationPlan } };

// Independent seeded expectation: this case proves transport/display, not generation.
const verificationPlan = {
  steps: [
    'After approval, use the affected agent through its normal entry point and check the reviewed system instructions.',
    'Confirm the intended repair during ordinary use and check that unrelated settings remain unchanged.',
    'Review the original and final evaluation records; these suggested checks have not been run by this guidance.',
  ],
  expectedOutcome: 'The agent follows the reviewed system-instruction change. This does not establish a fresh ordinary-use result.',
  rollback: 'Revert is available only when this proposal is active and has usable saved state. It attempts to restore the prior configuration. Stop on a conflict, unsafe state, or reconciliation requirement; do not overwrite newer edits.',
  risk: 'High risk. Human review is required. These suggestions do not authorize execution or change approval checks.',
};

const variants = ['good', 'tampered', 'mismatch', 'unsupported'] as const;
type Variant = typeof variants[number];
const malformed = ['tampered', 'mismatch', 'unsupported'] as const;
const PROOF_REFUSAL = 'Evaluated proposal proof is incomplete or no longer qualified';

const title = '[AI GAP:self-improvement-proposals-promotion] Review Queue: malformed or unsupported evaluated verdicts fail closed at approve and revise with a visible incomplete-proof state, a failed reviewer scan shows its reason, a qualified proposal renders its rationale and execution evidence, and Revise retires exactly that proposal durably @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bugs caught:
  // - malformed verdict: a tampered final candidate (bytes no longer hash to the reviewed version), a verdict
  //   whose tested change differs from the queued change, or an unsupported (inconclusive) verdict being
  //   projected as qualified, approvable from the UI, or accepted by POST /approve or /revise with its proof.
  // - malformed scan: a failed Reviewer scan hidden from Evaluation activity, shown without its reason, or
  //   leaving a proposal behind.
  // - O2: the queue card or evaluation detail dropping the rationale, the proof identity, the per-task
  //   original-vs-final validation results, the observed output receipt, or the exact tested change.
  // - evaluated revision: Revise sending to the wrong proposal, not persisting the reviewer note, leaving the
  //   retired original approvable (UI or API), or the retirement not surviving a reload.
  // Seeded state: the evaluation rows are constructed exactly as the stale/revise specs seed a qualified proof
  // (a real one needs a paid Reviewer run); every decision goes through the shipped UI/API.
  test.setTimeout(180_000);
  const { manifest, api } = await observePrivateActor(page);
  const owner = manifest.ownerUserId;
  const nonce = shortNonce();
  const profileId = `smoke-w5proof-${nonce}`;
  const label = `[smoke] w5 proof target ${nonce}`;
  const targetRef = `agent_config:${profileId}`;
  const proposalId = (v: Variant) => `smoke-w5proof-${v}-${nonce}`;
  const evaluationId = (v: Variant) => `smoke-w5proof-eval-${v}-${nonce}`;
  const finalId = (v: Variant) => `smoke-w5proof-final-${v}-${nonce}`;
  const originalId = `smoke-w5proof-original-${nonce}`;
  const cycleId = `smoke-w5proof-cycle-${nonce}`;
  const cycleReason = 'diagnoses[0].kind: unsupported proposal kind';
  const unsupportedReason = `[smoke] ${nonce} independent final validation has not improved on the original`;
  const sourceSessionIds = [`smoke-w5proof-source-${nonce}-a`, `smoke-w5proof-source-${nonce}-b`];
  const { wrong, desired, originalPrompt, repairedPrompt, taskPrompt, corePermissionsJson } = createDeterministicOrgEvaluationFixture(nonce);
  const rationale = (v: Variant) => `[smoke] ${nonce} ${v}: two owned failures kept replying ${wrong} instead of ${desired}.`;
  const taskKey = `exact-reply-${nonce}`;
  const note = `[smoke] ${nonce} re-evaluate only ${targetRef} without broadening scope.`;
  const proofs = new Map<Variant, Proof>();
  const decisions: string[] = [];
  const onRequest = (request: Request) => {
    const match = new URL(request.url()).pathname.match(/^\/agent-org-proposals\/([^/]+)\/(approve|reject|revert|revise)$/);
    if (request.method() === 'POST' && match) decisions.push(`${match[2]} ${match[1]}`);
  };
  let createdProfile = false;
  let seeded = false;
  let pausedApproval: Awaited<ReturnType<typeof pauseHeldApprovalUntilRetired>> | undefined;
  page.on('request', onRequest);
  try {
    const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, icon: 'science', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5',
        systemPrompt: originalPrompt, allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson,
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true }) });
    expect(created.status).toBe(201);
    createdProfile = true;
    const before = await api.json<Profile>(`/agent-configs/${profileId}`);

    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.transaction(() => {
      for (const [index, sessionId] of sourceSessionIds.entries()) {
        db.prepare(`INSERT INTO agent_sessions (id,agent_kind,profile_id,status,cwd,name,owner_user_id,category,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, profileId, profileId, 'error', manifest.fixtureRoot,
          `[smoke] w5 proof failure ${nonce} ${index + 1}`, owner, 'chat', now, now, now);
        for (const [role, text] of [['input', taskPrompt], ['output', wrong]] as const)
          db.prepare('INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,created_at) VALUES (?,?,?,?,?)')
            .run(sessionId, role, text, text, now);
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
      const evidence = messages.map(message => ({ sessionId: String(message.session_id), messageId: String(message.id), quote: wrong }));
      const problem = { kind: 'refine-config', targetRef, targetRevision, title: 'Repair the required exact response',
        rationale: rationale('good'), evidence, change: JSON.parse(change),
        cases: [{ key: taskKey, prompt: taskPrompt, outputIncludes: [desired], outputExcludes: [wrong] }] };
      const candidate = db.prepare(`INSERT INTO org_evaluation_candidates (id,job_id,role,ordinal,kind,target_ref,config_hash,
        effective_config_json,change_json,parent_candidate_ids_json,created_at) VALUES (?,?,?,0,'refine-config',?,?,?,?,'[]',?)`);
      for (const v of variants) {
        const proof = { evaluationId: evaluationId(v), originalHash, finalCandidateHash };
        proofs.set(v, proof);
        // mismatch: the queued change is not the change the verdict tested.
        const queuedChange = v === 'mismatch'
          ? JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: `${repairedPrompt} [smoke] ${nonce} UNTESTED` } })
          : change;
        db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,external,status,title,rationale,signal_ref,target_ref,change_json,
          provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          proposalId(v), 'refine-config', 'high', 0, 'proposed', `[smoke] w5 proof ${v} ${nonce}`, rationale(v),
          JSON.stringify(evidence), targetRef, queuedChange,
          JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true, evaluation: proof,
            verificationPlanVersion: 1, verificationPlanSource: 'org-evaluation-server', verificationPlan }),
          `smoke-w5proof:${nonce}:${v}`, owner, now, now);
        // unsupported: a bound verdict whose status is not 'qualified'.
        db.prepare(`INSERT INTO org_evaluation_jobs (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
          original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,failure_reason,created_at,updated_at)
          VALUES (?,NULL,?,?,100000,20000,?,?,?,?,?,?,?,?,?)`).run(evaluationId(v), owner, v === 'unsupported' ? 'inconclusive' : 'qualified',
          originalHash, targetRef, targetRevision, JSON.stringify({ snapshot, problem }), finalId(v), proposalId(v),
          v === 'unsupported' ? unsupportedReason : null, now, now);
        // tampered: the stored final bytes no longer hash to the reviewed final version.
        candidate.run(finalId(v), evaluationId(v), 'final', targetRef, finalCandidateHash,
          v === 'tampered' ? `${effectiveConfigJson} ` : effectiveConfigJson, change, now);
      }
      candidate.run(originalId, evaluationId('good'), 'original', targetRef, originalHash, evaluationCanonicalJson(snapshot), '{}', now);
      const result = db.prepare(`INSERT INTO org_evaluation_results (id,job_id,candidate_id,phase,task_key,receipt_hash,receipt_json,
        status,score,token_usage_json,failure_reason,created_at) VALUES (?,?,?,'validation',?,?,?,?,?,NULL,NULL,?)`);
      for (const [arm, candidateId, output, status, score] of [
        ['original', originalId, wrong, 'fail', 0], ['final', finalId('good'), desired, 'pass', 1]] as const) {
        const receipt = JSON.stringify({ sessionId: `smoke-w5proof-validation-${arm}-${nonce}`, prompt: taskPrompt, output });
        result.run(`smoke-w5proof-result-${arm}-${nonce}`, evaluationId('good'), candidateId, taskKey, evaluationDigest(receipt), receipt,
          status, score, now);
      }
      // A Reviewer scan whose verdict failed strict parsing: failed, with its reason, and no proposal.
      db.prepare(`INSERT INTO org_evaluation_jobs (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
        original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,failure_reason,created_at,updated_at)
        VALUES (?,NULL,?,'failed',100000,35000,?,?,'1','{}',NULL,NULL,?,?,?)`).run(cycleId, owner, evaluationDigest(cycleId),
        `org-review-cycle:${cycleId}`, cycleReason, now, now);
    })());
    seeded = true;

    const surface = aiSurfaces.find(item => item.slug === 'review')!;
    const queue = await readAiCollection(await openAiSurface(page, surface), surface) as Proposal[];
    expect(queue.find(row => row.id === proposalId('good'))?.preReviewEvaluation, 'the exact proof projects as qualified')
      .toEqual({ ...proofs.get('good')!, status: 'qualified' });
    expect(queue.find(row => row.id === proposalId('good'))?.reviewGuidance)
      .toEqual({ state: 'ready', source: 'server-generated', plan: verificationPlan });
    for (const v of malformed)
      expect(queue.find(row => row.id === proposalId(v)), `${v}: a malformed verdict is never projected as qualified`)
        .toMatchObject({ status: 'proposed', source: 'org-reviewer-evaluated', preReviewEvaluation: null, targetRef });

    // Malformed verdicts: visible incomplete-proof state, no Approve or Revise path in the UI.
    for (const v of malformed) {
      await page.getByTestId(`proposal-${proposalId(v)}`).click();
      const details = page.getByTestId(`proposal-${proposalId(v)}-details`);
      await expect(details).toContainText('Approval unavailable: evaluated version proof is incomplete.');
      await expect(details).toContainText('Deployment: proposed');
      await expect(details.getByTestId('review-guidance')).toContainText('Verification guidance unavailable.');
      await expect(page.getByTestId(`proposal-approve-${proposalId(v)}`)).toBeDisabled();
      await expect(page.getByTestId(`proposal-revise-${proposalId(v)}`)).toHaveCount(0);
    }

    // ...and the server refuses them even when a caller submits the stored proof directly.
    for (const v of malformed) {
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${proposalId(v)}/approve — ${PROOF_REFUSAL} { authUserId: ${owner} }`);
      const held = await holdOrgDecision(page, manifest, proposalId('good'), 'approve');
      const approved = await rejectMalformedEvaluationInUi(page, held, proposalId(v), proofs.get(v)!);
      expect(approved.status(), `${v}: actual native transport must reach the exact real proof refusal`).toBe(409);
      expect(await approved.json()).toEqual({ error: { code: 'CONFLICT', message: PROOF_REFUSAL } });
    }
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${proposalId('tampered')}/revise — ${PROOF_REFUSAL} { authUserId: ${owner} }`);
    const revisedTampered = await api.fetch(`/agent-org-proposals/${proposalId('tampered')}/revise`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note }) });
    expect(revisedTampered.status, 'a tampered verdict cannot be revised into a fresh evaluation').toBe(409);
    const afterRefusals = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(afterRefusals.revision).toBe(before.revision);
    expect(sha256(afterRefusals.systemPrompt ?? '')).toBe(sha256(originalPrompt));

    // O2: the qualified proposal's rationale and proof identity are on its card.
    const good = proofs.get('good')!;
    await page.getByTestId(`proposal-${proposalId('good')}`).click();
    const goodCard = page.getByTestId(`proposal-${proposalId('good')}-details`);
    await expect(goodCard).toContainText(rationale('good'));
    await expect(goodCard).toContainText('refine-config');
    await expect(goodCard).toContainText('high risk');
    await expect(goodCard).toContainText(`Qualified evaluation ${good.evaluationId} · final version ${good.finalCandidateHash}`);
    await expect(page.getByTestId(`proposal-approve-${proposalId('good')}`)).toBeEnabled();

    // O2: the same exact final has readable, inert guidance before and after reload.
    for (const reload of [false, true]) {
      if (reload) {
        await page.reload();
        await page.getByTestId(`proposal-${proposalId('good')}`).click();
      }
      const guidance = goodCard.getByTestId('review-guidance');
      await expect(guidance.getByRole('heading', { name: 'Suggested verification', exact: true })).toBeVisible();
      await expect(guidance.getByRole('heading', { name: 'Rollback limits', exact: true })).toBeVisible();
      await expect(guidance).toContainText('Server-generated');
      await expect(guidance.getByRole('listitem')).toHaveText(verificationPlan.steps);
      for (const value of [verificationPlan.expectedOutcome, verificationPlan.rollback, verificationPlan.risk])
        await expect(guidance).toContainText(value);
      await expect(goodCard).toContainText(`Qualified evaluation ${good.evaluationId} · final version ${good.finalCandidateHash}`);
      await expect(guidance.locator('a,button,script,iframe')).toHaveCount(0);
    }
    // Historical absence and malformed guidance are informational only. Exact CAS
    // on the owned row restores the original provenance before existing actions.
    const originalProvenance = JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: good, verificationPlanVersion: 1, verificationPlanSource: 'org-evaluation-server', verificationPlan });
    for (const state of ['missing', 'malformed'] as const) {
      const changedProvenance = JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
        evaluation: good, ...(state === 'malformed' ? { verificationPlanVersion: 2,
          verificationPlanSource: 'org-evaluation-server', verificationPlan } : {}) });
      withFixtureDb(manifest, db => expect(db.prepare(`UPDATE agent_org_proposals SET provenance_json=?
        WHERE id=? AND owner_user_id=? AND provenance_json=?`).run(changedProvenance, proposalId('good'), owner, originalProvenance).changes).toBe(1));
      try {
        const refreshed = responseFor(page, 'GET', '/agent-org-proposals');
        await page.getByTestId('review-refresh').click();
        const response = await refreshed;
        await assertResponse(response, 'GET', '/agent-org-proposals', 200);
        const rows = await response.json() as Proposal[];
        expect(rows.find(row => row.id === proposalId('good'))).toMatchObject({
          reviewGuidance: { state }, preReviewEvaluation: { ...good, status: 'qualified' } });
        await expect(goodCard.getByTestId('review-guidance')).toContainText('Verification guidance unavailable.');
        await expect(goodCard.getByTestId('review-guidance').getByRole('listitem')).toHaveCount(0);
        await expect(page.getByTestId(`proposal-approve-${proposalId('good')}`)).toBeEnabled();
      } finally {
        withFixtureDb(manifest, db => expect(db.prepare(`UPDATE agent_org_proposals SET provenance_json=?
          WHERE id=? AND owner_user_id=? AND provenance_json=?`).run(originalProvenance, proposalId('good'), owner, changedProvenance).changes).toBe(1));
      }
    }
    const restored = responseFor(page, 'GET', '/agent-org-proposals');
    await page.getByTestId('review-refresh').click();
    const restoredResponse = await restored;
    await assertResponse(restoredResponse, 'GET', '/agent-org-proposals', 200);
    expect(((await restoredResponse.json()) as Proposal[]).find(row => row.id === proposalId('good'))?.reviewGuidance)
      .toEqual({ state: 'ready', source: 'server-generated', plan: verificationPlan });

    // O2: its evaluation shows the per-task original/final validation, the observed output, and the tested change.
    const activity = page.getByRole('region', { name: 'Evaluation activity' });
    const listed = responseFor(page, 'GET', '/agent-org-proposals/evaluations');
    await activity.getByRole('button', { name: 'Refresh evaluations' }).click();
    await assertResponse(await listed, 'GET', '/agent-org-proposals/evaluations', 200);
    const detailLoaded = responseFor(page, 'GET', `/agent-org-proposals/evaluations/${good.evaluationId}`);
    await page.getByTestId(`evaluation-${good.evaluationId}`).click();
    await assertResponse(await detailLoaded, 'GET', `/agent-org-proposals/evaluations/${good.evaluationId}`, 200);
    const evaluation = page.getByTestId(`evaluation-${good.evaluationId}-details`);
    await expect(evaluation).toContainText(`${targetRef} · Improvement qualified`);
    await expect(evaluation).toContainText(good.finalCandidateHash);
    await expect(evaluation).toContainText(`Original · fail · ${taskKey} · score 0`);
    await expect(evaluation).toContainText(`Final · pass · ${taskKey} · score 1`);
    await expect(evaluation.locator('pre').filter({ hasText: `smoke-w5proof-validation-original-${nonce}` })).toContainText(wrong);
    await evaluation.getByText('Exact tested change payload', { exact: true }).click();
    await expect(evaluation.locator('details[open] pre')).toContainText(repairedPrompt);

    // Malformed verdict states are visible with their reasons.
    const scan = page.getByTestId(`evaluation-${cycleId}`);
    await expect(scan).toContainText(`org-review-cycle:${cycleId} · failed · 0 targets evaluated · 0 improvements qualified`);
    await scan.click();
    await expect(page.getByTestId(`evaluation-${cycleId}-details`).getByRole('status')).toHaveText(cycleReason);
    await page.getByTestId(`evaluation-${evaluationId('unsupported')}`).click();
    await expect(page.getByTestId(`evaluation-${evaluationId('unsupported')}-details`)).toContainText(unsupportedReason);
    expect(localRows('SELECT id FROM agent_org_proposals WHERE audit_run_id=?', cycleId), 'a failed scan publishes nothing').toEqual([]);

    // Evaluated revision: Revise retires exactly the selected qualified proposal.
    await page.getByTestId(`proposal-${proposalId('good')}`).click();
    const heldBeforeRevision = await holdOrgDecision(page, manifest, proposalId('good'), 'approve');
    pausedApproval = await pauseHeldApprovalUntilRetired(page, heldBeforeRevision);
    await page.getByTestId(`proposal-revise-${proposalId('good')}`).click();
    await page.getByTestId('proposal-revise-dialog').getByLabel('Revision note').fill(note);
    const revising = responseFor(page, 'POST', `/agent-org-proposals/${proposalId('good')}/revise`);
    await page.getByTestId('proposal-revise-confirm').click();
    const revised = await revising;
    await assertResponse(revised, 'POST', `/agent-org-proposals/${proposalId('good')}/revise`, 201);
    expect(revised.request().postDataJSON()).toEqual({ note });
    expect(await revised.json()).toMatchObject({ proposal: { id: proposalId('good'), status: 'revision-requested', targetRef },
      revisionRequest: { proposalId: proposalId('good'), evaluationId: good.evaluationId, ownerUserId: owner, targetRef,
        reviewerNote: note, dispatchState: 'pending', replacementProposalId: null } });
    await expect(page.getByTestId('review-filter')).toHaveValue('revision-requested');
    const retired = page.getByTestId(`proposal-${proposalId('good')}-details`);
    await expect(retired).toContainText('Revision requested. This evaluated proposal can no longer be approved or applied.');
    await expect(page.getByTestId(`proposal-approve-${proposalId('good')}`)).toHaveCount(0);
    expect(localRows(`SELECT proposal_id,evaluation_id,owner_user_id,reviewer_note,dispatch_state FROM org_proposal_revision_requests
      WHERE proposal_id IN (?,?,?,?) ORDER BY proposal_id`, ...variants.map(proposalId)))
      .toEqual([{ proposal_id: proposalId('good'), evaluation_id: good.evaluationId, owner_user_id: owner, reviewer_note: note, dispatch_state: 'pending' }]);
    expectRetiredProposalApprovalConflict(proposalId('good'), owner);
    const retiredApproval = await pausedApproval.finish();
    expect(retiredApproval.status(), 'the genuine pre-retirement held native request stays non-approvable').toBe(409);

    // Durable across a fresh document: gone from Proposed, still retired under its own filter.
    await page.reload();
    await expect(page.getByTestId(`proposal-${proposalId('tampered')}`)).toBeVisible();
    await expect(page.getByTestId(`proposal-${proposalId('good')}`)).toHaveCount(0);
    const filtered = page.waitForResponse(response => new URL(response.url()).pathname === '/agent-org-proposals'
      && new URL(response.url()).searchParams.get('status') === 'revision-requested', { timeout: 20_000 });
    await page.getByTestId('review-filter').selectOption('revision-requested');
    await assertResponse(await filtered, 'GET', '/agent-org-proposals', 200);
    await page.getByTestId(`proposal-${proposalId('good')}`).click();
    await expect(page.getByTestId(`proposal-${proposalId('good')}-details`)).toContainText('Revision requested.');

    expect(decisions, 'three native malformed proof attempts, one pre-retirement native attempt, exactly one Revise; no successful apply').toEqual([
      ...malformed.map(() => `approve ${proposalId('good')}`),
      `approve ${proposalId('good')}`, `revise ${proposalId('good')}`,
    ]);
    expect(localRows(`SELECT id,status,decided_by_user_id FROM agent_org_proposals WHERE id IN (?,?,?,?) ORDER BY id`, ...variants.map(proposalId)))
      .toEqual([...variants].sort((a, b) => proposalId(a).localeCompare(proposalId(b))).map(v =>
        ({ id: proposalId(v), status: v === 'good' ? 'revision-requested' : 'proposed', decided_by_user_id: null })));
    expect(localRows('SELECT proposal_id FROM agent_org_post_apply_events WHERE proposal_id IN (?,?,?,?)', ...variants.map(proposalId))).toEqual([]);
    const finalProfile = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(finalProfile.revision).toBe(before.revision);
    expect(sha256(finalProfile.systemPrompt ?? '')).toBe(sha256(originalPrompt));
  } finally {
    await pausedApproval?.abort();
    page.off('request', onRequest);
    const errors: string[] = [];
    try {
      if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
        for (const v of variants) {
          const proposal = db.prepare('SELECT target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(proposalId(v));
          if (proposal && (proposal.target_ref !== targetRef || proposal.owner_user_id !== owner)) throw new Error(`foreign proposal ${v}`);
          if (db.prepare('SELECT proposal_id FROM agent_org_post_apply_events WHERE proposal_id=?').all(proposalId(v)).length)
            throw new Error(`proposal ${v} was applied; retaining fixture`);
          for (const request of db.prepare('SELECT owner_user_id,dispatch_state FROM org_proposal_revision_requests WHERE proposal_id=?').all(proposalId(v)))
            if (request.owner_user_id !== owner || request.dispatch_state !== 'pending') throw new Error(`revision request for ${v} was dispatched; retaining fixture`);
          db.prepare('DELETE FROM org_proposal_revision_requests WHERE proposal_id=?').run(proposalId(v));
        }
        for (const id of [...variants.map(evaluationId), cycleId]) {
          const job = db.prepare('SELECT owner_user_id,target_ref FROM org_evaluation_jobs WHERE id=?').get(id);
          if (job && (job.owner_user_id !== owner || (job.target_ref !== targetRef && job.target_ref !== `org-review-cycle:${cycleId}`)))
            throw new Error(`foreign evaluation ${id}`);
          db.prepare('DELETE FROM org_evaluation_results WHERE job_id=?').run(id);
          db.prepare('DELETE FROM org_evaluation_candidates WHERE job_id=?').run(id);
          db.prepare('DELETE FROM org_evaluation_token_reservations WHERE job_id=?').run(id);
          db.prepare('DELETE FROM org_evaluation_jobs WHERE id=?').run(id);
        }
        for (const v of variants) db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND target_ref=?').run(proposalId(v), targetRef);
        for (const id of sourceSessionIds) {
          const session = db.prepare('SELECT name,owner_user_id FROM agent_sessions WHERE id=?').get(id);
          if (!session) continue;
          if (!String(session.name).startsWith(`[smoke] w5 proof failure ${nonce}`) || session.owner_user_id !== owner)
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
