import { holdOrgDecision, pauseHeldApprovalUntilRetired } from './helpers/org-human-review';
import { observeOrgReviewOwner } from './helpers/org-human-review';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test as unverified } from '@playwright/test';
import { test, expect, API, expectedRevision, responseFor, assertResponse, expectRetiredProposalApprovalConflict } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { evaluationCanonicalJson, evaluationDigest } from '../../../api_server/src/services/org_evaluation_integrity';
import { createDeterministicOrgEvaluationFixture } from './helpers/org-evaluation-deterministic-fixture';
import { assertOwnedReviewerSchedule, terminalReviewerScheduleError,
  type ReviewerScheduleRun, type ReviewerScheduleState } from './org-evaluation-schedule-terminal';

type Row = Record<string, unknown>;
type WritableDb = {
  pragma(value: string): unknown;
  prepare(sql: string): {
    run(...args: unknown[]): unknown;
    get(...args: unknown[]): Row | undefined;
    all(...args: unknown[]): Row[];
  };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
type Settings = { tokenLimit: number; candidateCount: 2 | 3; lookbackDays: 7 | 14 };
type Profile = { id: string; label: string; revision: number; systemPrompt: string | null };
type Proposal = {
  id: string; status: string; targetRef: string; ownerUserId?: number | null;
  preReviewEvaluation?: { evaluationId: string; originalHash: string; finalCandidateHash: string; status: string } | null;
};
type RevisionRequest = {
  id: string; proposalId: string; evaluationId: string; ownerUserId: number;
  targetRef: string; reviewerNote: string; dispatchState: 'pending' | 'leased' | 'completed';
  leaseId: string | null; leaseExpiresAt: string | null;
  cycleId: string | null; replacementProposalId: string | null; completedAt: string | null;
  dispatchedAt: string | null;
};
type Job = {
  id: string; budgetRootId: string | null; ownerUserId: number | null; status: string;
  targetRef: string; targetRevision: string; inputJson: string; qualifiedProposalId: string | null;
};
type Schedule = {
  id: string; name: string; prompt: string; agentConfigId: string; agentKind: string;
  allowedMcpsJson: string | null; allowedSkillsJson: string | null; createdByUserId: number | null;
};

const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI Org Reviewer] private evaluated proposal revision retires old approval and dispatches one exact target @tier:paid-model';

function parseRecord(value: unknown): Row | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Row;
}

function contextForRevision(inputJson: string, requestId: string): Row | null {
  try {
    const input = parseRecord(JSON.parse(inputJson));
    const context = parseRecord(input?.context);
    const revision = parseRecord(context?.revisionRequest);
    return revision?.id === requestId ? revision : null;
  } catch { return null; }
}

// No explicit model flag or disposable fixture means this stays an unverified contract;
// the test additionally requires the fixture's bounded loan before any writes.
if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: RHYTHM_FEATURE_MODEL=1, an exact disposable fixture, and a bounded model loan are required'); });
} else test(title, async ({ page }, testInfo) => {
  // Bug this catches: Revise accepted a proof approval would reject, or let a later Reviewer scan unrelated targets instead of consuming exactly its durable request.
  test.setTimeout(600_000);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const actor = manifest.syntheticActor;
  if (!actor) throw new Error('UNVERIFIED: only a disposable synthetic actor may run a paid revision evaluation');
  const loan = actor.modelLoan as { issuedAt: number; stopAt: number; expires: number } | undefined;
  expect(loan && loan.issuedAt <= Date.now() && loan.stopAt - Date.now() >= 300_000 &&
    loan.stopAt <= loan.expires - 1_200_000 && loan.stopAt - loan.issuedAt <= 600_000,
  'UNVERIFIED: a fresh bounded real-model loan is required before any writes').toBe(true);
  const observedOwner = await observeOrgReviewOwner(page, manifest);
  const api = observedOwner.api;
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  expect(realpathSync(manifest.dbPath)).toBe(manifest.dbPath);
  const Database = requireApi('better-sqlite3') as new (path: string) => WritableDb;
  const openFixtureDb = (): WritableDb => {
    const db = new Database(manifest.dbPath);
    db.pragma('foreign_keys = ON');
    const foreignKeys = db.pragma('foreign_keys') as Array<{ foreign_keys?: unknown }>;
    if (foreignKeys.length !== 1 || foreignKeys[0]?.foreign_keys !== 1) {
      db.close();
      throw new Error('Fixture SQLite connection did not enable foreign-key cleanup');
    }
    return db;
  };
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const profileId = `smoke-revision-${nonce}`;
  const targetRef = `agent_config:${profileId}`;
  const proposalId = `smoke-revision-proposal-${nonce}`;
  const oldEvaluationId = `smoke-revision-evaluation-${nonce}`;
  const oldCandidateId = `smoke-revision-final-${nonce}`;
  const sourceSessionIds = [`smoke-revision-source-${nonce}-a`, `smoke-revision-source-${nonce}-b`];
  const scheduleName = `[smoke] Org Reviewer revision ${nonce}`;
  const { desired: desiredHeading, wrong: badHeading, originalPrompt: oldPrompt,
    repairedPrompt, taskPrompt, corePermissionsJson } = createDeterministicOrgEvaluationFixture(nonce);
  const reviewerNote = `Re-evaluate only ${targetRef}. Repair the required exact ${desiredHeading} response from the recorded failures without broadening scope.`;
  const jobsBefore = new Set((await api.json<{ jobs: Job[] }>('/agent-org-proposals/evaluations')).jobs.map(job => job.id));
  const settingsBefore = await api.json<Settings>('/agent-org-proposals/evaluations/settings');
  const productDefaultSettings: Settings = { tokenLimit: 1_500_000, candidateCount: 2, lookbackDays: 7 };
  expect(settingsBefore, 'fresh private fixtures must start at the product full-cycle default').toEqual(productDefaultSettings);
  // Qualification stays within the approved cap; exhaustion remains an incomplete paid proof.
  const qualificationSettings: Settings = { ...productDefaultSettings, tokenLimit: 100_000 };
  let settingsWritten = false;
  let createdProfile = false;
  let seededRows = false;
  let pausedApproval: Awaited<ReturnType<typeof pauseHeldApprovalUntilRetired>> | undefined;
  let reviewerTaskId: string | null = null;
  let revisionRequestId: string | null = null;
  let seededProof: NonNullable<Proposal['preReviewEvaluation']> | null = null;
  let primaryError: unknown;
  const evidence: Record<string, unknown> = {
    sourceRevision: expectedRevision, ownerUserId: manifest.ownerUserId, profileId, targetRef,
    proposalId, oldEvaluationId, status: 'unrun', jobs: [],
  };

  try {
    const settingsResponse = await api.fetch('/agent-org-proposals/evaluations/settings', {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(qualificationSettings),
    });
    expect(settingsResponse.status, 'the paid revision path must use the approved qualification budget').toBe(200);
    settingsWritten = true;
    expect(await settingsResponse.json()).toEqual(qualificationSettings);

    const created = await api.fetch('/agent-configs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: profileId, label: `[smoke] revision target ${nonce}`, icon: 'science',
        modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5', systemPrompt: oldPrompt,
        allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson,
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true,
      }),
    });
    expect(created.status).toBe(201);
    createdProfile = true;
    const profile = await created.json() as Profile;
    expect(profile).toMatchObject({ id: profileId, systemPrompt: oldPrompt });

    const now = new Date().toISOString();
    const db = openFixtureDb();
    try {
      seededProof = db.transaction((): NonNullable<Proposal['preReviewEvaluation']> => {
        for (const [index, sessionId] of sourceSessionIds.entries()) {
          const name = `[smoke] revision failure ${nonce} ${index + 1}`;
          db.prepare(`INSERT INTO agent_sessions
            (id,agent_kind,profile_id,status,cwd,name,owner_user_id,category,last_activity_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(sessionId, profileId, profileId, 'error', manifest.fixtureRoot,
            name, manifest.ownerUserId, 'chat', now, now, now);
          db.prepare(`INSERT INTO agent_session_messages
            (session_id,role,raw_text,stripped_text,created_at) VALUES (?,?,?,?,?)`).run(
            sessionId, 'user', taskPrompt, taskPrompt, now,
          );
          db.prepare(`INSERT INTO agent_session_messages
            (session_id,role,raw_text,stripped_text,created_at) VALUES (?,?,?,?,?)`).run(
            sessionId, 'assistant', badHeading, badHeading, now,
          );
        }
        const messages = db.prepare(`SELECT id,session_id FROM agent_session_messages
          WHERE session_id IN (?,?) AND role='assistant' ORDER BY session_id`).all(...sourceSessionIds);
        expect(messages).toHaveLength(2);
        const target = db.prepare(`SELECT revision,label,system_prompt,allowed_mcps_json,allowed_skills_json,
          core_permissions_json,allowed_delegates_json,model_provider,model_id,is_manager
          FROM agent_configs WHERE id=?`).get(profileId);
        if (!target) throw new Error('Revision target profile disappeared before its evaluated proposal was seeded');
        const targetRevision = String(target.revision);
        const oldChange = JSON.stringify({
          configPatch: { agentConfigId: profileId, field: 'system_prompt',
            value: repairedPrompt },
        });
        const snapshot = {
          schemaVersion: 1, kind: 'refine-config', targetRef, targetRevision,
          effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5', source: 'profile' },
          profiles: [{ id: profileId, label: String(target.label), systemPrompt: target.system_prompt,
            revision: Number(target.revision), allowedMcpsJson: target.allowed_mcps_json,
            allowedSkillsJson: target.allowed_skills_json, corePermissionsJson: target.core_permissions_json,
            allowedDelegatesJson: target.allowed_delegates_json, isManager: Boolean(target.is_manager),
            modelProvider: target.model_provider, modelId: target.model_id }],
          skills: [], schedules: [], recipes: [], managedSkillFiles: [],
          managedSkillAbsences: [],
        };
        // Mirror the immutable effective-manifest envelope, not proposal-change bytes.
        const effectiveConfigJson = JSON.stringify({
          schemaVersion: 1,
          executionModel: snapshot.effectiveModel,
          tableHashes: {
            agent_configs: evaluationDigest(evaluationCanonicalJson({
              targetRef,
              targetRevision,
              systemPrompt: repairedPrompt,
            })),
          },
          fileHashes: {},
        });
        const originalHash = evaluationDigest(evaluationCanonicalJson(snapshot));
        const finalCandidateHash = evaluationDigest(effectiveConfigJson);
        const proof = { evaluationId: oldEvaluationId, originalHash, finalCandidateHash, status: 'qualified' };
        const problem = {
          kind: 'refine-config', targetRef, targetRevision,
          title: 'Repair the required exact response', rationale: 'Two owner-scoped failures kept the wrong exact response.',
          evidence: messages.map((message) => ({ sessionId: String(message.session_id), messageId: String(message.id),
            quote: badHeading })),
          change: JSON.parse(oldChange),
          cases: [
            { key: `heading-${nonce}-a`, prompt: taskPrompt, outputIncludes: [desiredHeading], outputExcludes: [badHeading] },
            { key: `heading-${nonce}-b`, prompt: taskPrompt, outputIncludes: [desiredHeading], outputExcludes: [badHeading] },
          ],
        };
        db.prepare(`INSERT INTO agent_org_proposals
          (id,audit_run_id,kind,risk,external,status,title,rationale,signal_ref,target_ref,change_json,
           before_snapshot_json,provenance_json,dedup_key,baseline_score,post_score,measure_reason,
           decided_by_user_id,owner_user_id,diagnosis_confidence,diagnosis_confidence_version,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          proposalId, null, 'refine-config', 'high', 0, 'proposed', 'Evaluated heading repair',
          'Qualified before a reviewer requested a new exact evaluation.', JSON.stringify(problem.evidence), targetRef,
          oldChange, null, JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
            evaluation: { evaluationId: oldEvaluationId, originalHash, finalCandidateHash } }),
          `smoke-revision-old:${nonce}`, null, null, null, null, manifest.ownerUserId, null, null, now, now,
        );
        db.prepare(`INSERT INTO org_evaluation_jobs
          (id,source_audit_run_id,owner_user_id,status,max_tokens,validation_reserve_tokens,
           original_hash,target_ref,target_revision,input_json,final_candidate_id,qualified_proposal_id,created_at,updated_at)
          VALUES (?,NULL,?,'qualified',100000,20000,?,?,?,?,?,?,?,?)`).run(
          oldEvaluationId, manifest.ownerUserId, originalHash, targetRef, targetRevision,
          JSON.stringify({ snapshot, problem }), oldCandidateId, proposalId, now, now,
        );
        db.prepare(`INSERT INTO org_evaluation_candidates
          (id,job_id,role,ordinal,kind,target_ref,config_hash,effective_config_json,
           change_json,parent_candidate_ids_json,created_at)
          VALUES (?,?,'final',0,'refine-config',?,?,?,?, '[]',?)`).run(
          oldCandidateId, oldEvaluationId, targetRef, finalCandidateHash,
          effectiveConfigJson, oldChange, now,
        );
        return proof;
      })();
      seededRows = true;
    } finally { db.close(); }
    if (!seededProof) throw new Error('Revision seed did not retain its exact approval proof');

    const approvalEligible = (await api.json<Proposal[]>('/agent-org-proposals?status=proposed'))
      .find(proposal => proposal.id === proposalId);
    const approvalProof = approvalEligible?.preReviewEvaluation;
    expect(approvalEligible, 'the original proposal must be visible before its revision request').toMatchObject({
      id: proposalId, status: 'proposed', targetRef,
    });
    expect(approvalProof, 'the original must satisfy the same exact proof gate as approval before revision').toEqual({
      evaluationId: seededProof.evaluationId,
      originalHash: seededProof.originalHash,
      finalCandidateHash: seededProof.finalCandidateHash,
      status: 'qualified',
    });
    if (!approvalProof) throw new Error('The exact approval proof disappeared before revision');

    const loaded = responseFor(page, 'GET', '/agent-org-proposals');
    await page.goto('rhythm://app/index.html#/tools/review');
    await assertResponse(await loaded, 'GET', '/agent-org-proposals', 200);
    await page.getByTestId(`proposal-${proposalId}`).click();
    await expect(page.getByTestId(`proposal-revise-${proposalId}`)).toBeVisible();
    const heldBeforeRevision = await holdOrgDecision(page, manifest, proposalId, 'approve');
    pausedApproval = await pauseHeldApprovalUntilRetired(page, heldBeforeRevision);
    await page.getByTestId(`proposal-revise-${proposalId}`).click();
    const dialog = page.getByTestId('proposal-revise-dialog');
    await dialog.getByLabel('Revision note').fill(reviewerNote);
    const revisionPosted = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/revise`);
    await page.getByTestId('proposal-revise-confirm').click();
    const revisionResponse = await revisionPosted;
    await assertResponse(revisionResponse, 'POST', `/agent-org-proposals/${proposalId}/revise`, 201);
    expect(revisionResponse.request().postDataJSON()).toEqual({ note: reviewerNote });
    const revised = await revisionResponse.json() as { proposal: Proposal; revisionRequest: RevisionRequest };
    expect(revised).toMatchObject({
      proposal: { id: proposalId, status: 'revision-requested', targetRef },
      revisionRequest: { proposalId, evaluationId: oldEvaluationId, ownerUserId: manifest.ownerUserId,
        targetRef, reviewerNote, dispatchState: 'pending', leaseId: null, leaseExpiresAt: null,
        cycleId: null, replacementProposalId: null, completedAt: null, dispatchedAt: null },
    });
    revisionRequestId = revised.revisionRequest.id;
    await expect(page.getByTestId('review-filter')).toHaveValue('revision-requested');
    const retired = page.getByTestId(`proposal-${proposalId}-details`);
    await expect(retired).toContainText('Revision requested. This evaluated proposal can no longer be approved or applied.');
    await expect(retired.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    const revisionRows = (() => {
      const read = openFixtureDb();
      try { return read.prepare(`SELECT proposal_id,evaluation_id,owner_user_id,target_ref,reviewer_note,dispatch_state,
        lease_token,lease_expires_at,cycle_id,replacement_proposal_id,completed_at,dispatched_at
        FROM org_proposal_revision_requests WHERE id=?`).all(revisionRequestId!); } finally { read.close(); }
    })();
    expect(revisionRows).toEqual([{ proposal_id: proposalId, evaluation_id: oldEvaluationId,
      owner_user_id: manifest.ownerUserId, target_ref: targetRef, reviewer_note: reviewerNote, dispatch_state: 'pending',
      lease_token: null, lease_expires_at: null, cycle_id: null, replacement_proposal_id: null,
      completed_at: null, dispatched_at: null }]);

    expectRetiredProposalApprovalConflict(proposalId, manifest.ownerUserId);
    const oldApproval = await pausedApproval.finish();
    expect(oldApproval.status(), 'the retired evaluated proposal must be permanently non-approvable').toBe(409);

    const schedules = await api.json<Schedule[]>('/agent-schedules');
    const seededReviewer = schedules.find(schedule => schedule.name === 'Org Reviewer' && schedule.agentConfigId === 'org-reviewer');
    expect(seededReviewer, 'fixture must include the canonical least-privilege reviewer').toBeDefined();
    const scheduleCreated = await api.fetch('/agent-schedules', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: scheduleName, description: 'Private exact-target revision evaluation',
        scheduleType: 'weekly', scheduledDay: 1, scheduledTime: '08:30', timezone: 'America/Los_Angeles',
        prompt: seededReviewer!.prompt, agentKind: 'opencode', agentConfigId: 'org-reviewer', enabled: true,
        allowedMcps: JSON.parse(seededReviewer!.allowedMcpsJson ?? '{}'),
        allowedSkills: JSON.parse(seededReviewer!.allowedSkillsJson ?? '[]') }),
    });
    expect(scheduleCreated.status).toBe(201);
    const reviewerSchedule = await scheduleCreated.json() as Schedule;
    expect(reviewerSchedule).toMatchObject({ name: scheduleName, createdByUserId: manifest.ownerUserId });
    reviewerTaskId = reviewerSchedule.id;

    await page.goto('rhythm://app/index.html#/tools/tasks');
    const scheduleRow = page.getByTestId(`schedule-${reviewerTaskId}`);
    await expect(scheduleRow).toBeVisible();
    await scheduleRow.click();
    const reviewerTriggered = responseFor(page, 'POST', `/agent-schedules/${reviewerTaskId}/trigger-now`);
    await page.getByTestId('schedule-trigger').click();
    await assertResponse(await reviewerTriggered, 'POST', `/agent-schedules/${reviewerTaskId}/trigger-now`, 200);

    const deadline = Math.min(Date.now() + 480_000, loan!.stopAt - 20_000);
    let revisionRoot: Row | undefined;
    let revisionChildren: Row[] = [];
    let dispatch: Row | undefined;
    while (Date.now() < deadline) {
      const db = openFixtureDb();
      try {
        dispatch = db.prepare(`SELECT id,proposal_id,evaluation_id,owner_user_id,target_ref,reviewer_note,dispatch_state,
          lease_token,lease_expires_at,cycle_id,replacement_proposal_id,completed_at,dispatched_at
          FROM org_proposal_revision_requests WHERE id=?`).get(revisionRequestId!);
        const roots = db.prepare(`SELECT id,budget_root_id,owner_user_id,target_ref,target_revision,input_json,status,max_tokens,qualified_proposal_id
          FROM org_evaluation_jobs WHERE owner_user_id=? AND budget_root_id IS NULL
          AND target_ref LIKE 'org-review-cycle:%' ORDER BY created_at DESC`).all(manifest.ownerUserId);
        revisionRoot = roots.find(root => contextForRevision(String(root.input_json), revisionRequestId!));
        revisionChildren = revisionRoot ? db.prepare(`SELECT id,budget_root_id,owner_user_id,target_ref,target_revision,input_json,status,failure_reason,max_tokens,qualified_proposal_id
          FROM org_evaluation_jobs WHERE budget_root_id=? ORDER BY created_at,id`).all(String(revisionRoot.id)) : [];
      } finally { db.close(); }
      evidence.dispatch = dispatch;
      evidence.revisionRoot = revisionRoot;
      evidence.revisionChildren = revisionChildren;
      if (dispatch?.dispatch_state === 'completed' && revisionRoot &&
          dispatch.cycle_id === revisionRoot.id && dispatch.replacement_proposal_id &&
          String(revisionRoot.status) === 'qualified') break;
      // A finished run that did not complete releases its lease back to pending; waiting out the loan proves nothing more.
      if (revisionRoot && ['qualified', 'inconclusive', 'failed'].includes(String(revisionRoot.status)) &&
          dispatch && dispatch.dispatch_state !== 'leased') break;
      if (!revisionRoot) {
        const state = await api.json<ReviewerScheduleState>(`/agent-schedules/${reviewerTaskId}`);
        if (assertOwnedReviewerSchedule(state, { id: reviewerTaskId, name: scheduleName, ownerUserId: manifest.ownerUserId })) {
          const runs = await api.json<ReviewerScheduleRun[]>(`/agent-schedules/${reviewerTaskId}/runs?limit=1`);
          throw terminalReviewerScheduleError(state, runs);
        }
      }
      await delay(2_000);
    }
    // A model-dependent child failure (e.g. a composed proposal that fails re-execution) needs per-candidate scores to diagnose.
    const childDetails: unknown[] = [];
    for (const job of revisionChildren.filter(job => job.status !== 'qualified')) {
      const detail = await api.json<{ candidates: Array<{ id: string; role: string; changeJson: string }>;
        results: Array<{ candidateId: string; taskKey: string; phase: string; status: string; score: number | null }> }>(
        `/agent-org-proposals/evaluations/${String(job.id)}`);
      childDetails.push({ jobId: job.id,
        candidates: detail.candidates.map(({ id, role, changeJson }) => ({ id, role, changeJson })),
        results: detail.results.map(({ candidateId, taskKey, phase, status, score }) => ({ candidateId, taskKey, phase, status, score })) });
    }
    if (childDetails.length) evidence.childDetails = childDetails;
    expect(dispatch, 'the durable revision request must remain observable').toMatchObject({
      id: revisionRequestId, proposal_id: proposalId, evaluation_id: oldEvaluationId,
      owner_user_id: manifest.ownerUserId, target_ref: targetRef, reviewer_note: reviewerNote,
      dispatch_state: 'completed', lease_token: null, lease_expires_at: null,
    });
    expect(dispatch?.dispatched_at, 'the atomic claim must record its one dispatch').toBeTruthy();
    expect(dispatch?.completed_at, 'the durable exact-target outcome must complete its request').toBeTruthy();
    expect(revisionRoot, 'the pending revision must create one bounded review cycle').toBeDefined();
    expect(revisionRoot!.status, 'the paid exact-target cycle must reach a terminal qualified outcome').toBe('qualified');
    expect(revisionRoot!.max_tokens, 'the spawned revision cycle must use the approved qualification budget').toBe(qualificationSettings.tokenLimit);
    const trusted = contextForRevision(String(revisionRoot!.input_json), revisionRequestId!);
    expect(trusted, 'the exact request identity must remain in the bounded revision context').toMatchObject({
      id: revisionRequestId, proposalId, evaluationId: oldEvaluationId, targetRef,
    });
    expect(JSON.stringify(trusted), 'the reviewer note must stay outside untrusted persisted context').not.toContain(reviewerNote);
    expect(revisionChildren, 'the revision runner must evaluate its exact target once').toHaveLength(1);
    expect(revisionChildren[0]).toMatchObject({ owner_user_id: manifest.ownerUserId, target_ref: targetRef, status: 'qualified' });
    expect(revisionChildren.some(job => String(job.target_ref).startsWith('org-review-cycle:') || job.target_ref !== targetRef),
      'the revision runner must not broaden this request into a scan').toBe(false);
    expect(revisionChildren[0].qualified_proposal_id, 'the qualified exact target must produce a fresh proposal').toBeTruthy();
    expect(dispatch).toMatchObject({ cycle_id: revisionRoot!.id,
      replacement_proposal_id: revisionChildren[0].qualified_proposal_id });
    const revisedProposal = (() => {
      const read = openFixtureDb();
      try { return read.prepare(`SELECT id,audit_run_id,target_ref,owner_user_id,dedup_key,status FROM agent_org_proposals WHERE id=?`)
        .get(String(revisionChildren[0].qualified_proposal_id)); } finally { read.close(); }
    })();
    expect(revisedProposal).toMatchObject({ audit_run_id: revisionRoot!.id, target_ref: targetRef, owner_user_id: manifest.ownerUserId,
      status: 'proposed', dedup_key: expect.stringMatching(new RegExp(`^org-evaluated:revision:${proposalId}:`)) });
    // The seeded evaluation under revision is created after jobsBefore; only the revision's own job may be new.
    const observedJobs = (await api.json<{ jobs: Job[] }>('/agent-org-proposals/evaluations')).jobs
      .filter(job => !jobsBefore.has(job.id) && job.id !== oldEvaluationId);
    expect(observedJobs.filter(job => job.targetRef === targetRef)).toHaveLength(1);
    evidence.status = 'retired-and-completed-exact-target';
    evidence.jobs = observedJobs;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    await pausedApproval?.abort();
    const cleanupErrors: string[] = [];
    try {
      const db = openFixtureDb();
      try {
        db.transaction(() => {
          const ownedTargetJobs = db.prepare(`SELECT id,budget_root_id,owner_user_id,target_ref,qualified_proposal_id
            FROM org_evaluation_jobs WHERE owner_user_id=? AND target_ref=? AND id<>?`).all(
            manifest.ownerUserId, targetRef, oldEvaluationId,
          );
          const generatedJobIds = new Set<string>();
          const generatedProposalIds = new Set<string>();
          for (const child of ownedTargetJobs) {
            if (child.owner_user_id !== manifest.ownerUserId || child.target_ref !== targetRef || !child.budget_root_id)
              throw new Error('Refusing ambiguous revision evaluation cleanup');
            const root = db.prepare(`SELECT id,budget_root_id,owner_user_id,target_ref,input_json
              FROM org_evaluation_jobs WHERE id=?`).get(String(child.budget_root_id));
            if (!root || root.budget_root_id !== null || root.owner_user_id !== manifest.ownerUserId ||
                !String(root.target_ref).startsWith('org-review-cycle:') ||
                !(revisionRequestId && contextForRevision(String(root.input_json), revisionRequestId)))
              throw new Error('Refusing foreign reviewer cycle cleanup');
            generatedJobIds.add(String(child.id));
            generatedJobIds.add(String(root.id));
            if (child.qualified_proposal_id) {
              const proposal = db.prepare(`SELECT id,target_ref,owner_user_id,dedup_key FROM agent_org_proposals WHERE id=?`)
                .get(String(child.qualified_proposal_id));
              if (!proposal || proposal.target_ref !== targetRef || proposal.owner_user_id !== manifest.ownerUserId ||
                  !String(proposal.dedup_key).startsWith(`org-evaluated:revision:${proposalId}:`))
                throw new Error('Refusing foreign revised proposal cleanup');
              generatedProposalIds.add(String(child.qualified_proposal_id));
            }
          }
          if (revisionRequestId) {
            const revision = db.prepare(`SELECT id,proposal_id,owner_user_id,target_ref,cycle_id,replacement_proposal_id
              FROM org_proposal_revision_requests WHERE id=?`).get(revisionRequestId);
            if (revision && (revision.proposal_id !== proposalId || revision.owner_user_id !== manifest.ownerUserId ||
                revision.target_ref !== targetRef ||
                (revision.cycle_id && !generatedJobIds.has(String(revision.cycle_id))) ||
                (revision.replacement_proposal_id && !generatedProposalIds.has(String(revision.replacement_proposal_id)))))
              throw new Error('Refusing foreign revision request cleanup');
            // The completed request owns FKs to both the cycle and replacement proposal.
            db.prepare('DELETE FROM org_proposal_revision_requests WHERE id=?').run(revisionRequestId);
          }
          for (const id of generatedProposalIds) {
            db.prepare('DELETE FROM agent_org_proposals WHERE id=?').run(id);
          }
          for (const id of [...generatedJobIds].filter(id => id !== oldEvaluationId)) {
            db.prepare('DELETE FROM org_evaluation_results WHERE job_id=?').run(id);
            db.prepare('DELETE FROM org_evaluation_candidates WHERE job_id=?').run(id);
            db.prepare('DELETE FROM org_evaluation_token_reservations WHERE job_id=?').run(id);
          }
          for (const id of [...generatedJobIds].filter(id => id !== oldEvaluationId)) {
            db.prepare('DELETE FROM org_evaluation_jobs WHERE id=?').run(id);
          }
          if (seededRows) {
            const oldProposal = db.prepare(`SELECT id,target_ref,owner_user_id FROM agent_org_proposals WHERE id=?`).get(proposalId);
            if (oldProposal && (oldProposal.target_ref !== targetRef || oldProposal.owner_user_id !== manifest.ownerUserId))
              throw new Error('Refusing foreign old-proposal cleanup');
            db.prepare('DELETE FROM agent_org_proposals WHERE id=?').run(proposalId);
            db.prepare('DELETE FROM org_evaluation_results WHERE job_id=?').run(oldEvaluationId);
            db.prepare('DELETE FROM org_evaluation_candidates WHERE job_id=?').run(oldEvaluationId);
            db.prepare('DELETE FROM org_evaluation_token_reservations WHERE job_id=?').run(oldEvaluationId);
            db.prepare('DELETE FROM org_evaluation_jobs WHERE id=?').run(oldEvaluationId);
            const sessions = db.prepare(`SELECT id,name,owner_user_id FROM agent_sessions WHERE id IN (?,?)`).all(...sourceSessionIds);
            for (const session of sessions) {
              if (!sourceSessionIds.includes(String(session.id)) || !String(session.name).startsWith(`[smoke] revision failure ${nonce}`) ||
                  session.owner_user_id !== manifest.ownerUserId) throw new Error('Refusing foreign source-session cleanup');
              db.prepare('DELETE FROM agent_sessions WHERE id=?').run(String(session.id));
            }
            // Bug this catches: direct SQLite cleanup left [smoke] transcript rows orphaned after their source sessions were deleted.
            expect(db.prepare(`SELECT session_id FROM agent_session_messages WHERE session_id IN (?,?)`)
              .all(...sourceSessionIds)).toEqual([]);
          }
          if (reviewerTaskId) {
            const runs = db.prepare(`SELECT id,task_id,root_session_id FROM agent_scheduled_task_runs WHERE task_id=?`).all(reviewerTaskId);
            if (runs.length > 1) throw new Error('Multiple Reviewer runs appeared; refusing ambiguous cleanup');
            for (const run of runs) {
              db.prepare('DELETE FROM agent_scheduled_task_runs WHERE id=? AND task_id=?').run(run.id, reviewerTaskId);
              if (run.root_session_id) {
                const session = db.prepare(`SELECT id,scheduled_task_id,owner_user_id,category FROM agent_sessions WHERE id=?`)
                  .get(String(run.root_session_id));
                if (session) {
                  if (session.scheduled_task_id !== reviewerTaskId || session.owner_user_id !== manifest.ownerUserId ||
                      session.category !== 'self_improvement') throw new Error('Refusing foreign Reviewer session cleanup');
                  db.prepare('DELETE FROM agent_sessions WHERE id=?').run(String(run.root_session_id));
                  expect(db.prepare('SELECT session_id FROM agent_session_messages WHERE session_id=?')
                    .all(String(run.root_session_id))).toEqual([]);
                }
              }
            }
          }
        })();
      } finally { db.close(); }
      if (reviewerTaskId) {
        const schedule = await api.json<Schedule>(`/agent-schedules/${reviewerTaskId}`);
        expect(schedule).toMatchObject({ id: reviewerTaskId, name: scheduleName, createdByUserId: manifest.ownerUserId });
        expect((await api.fetch(`/agent-schedules/${reviewerTaskId}`, { method: 'DELETE' })).status).toBe(204);
      }
      if (createdProfile) {
        const profile = await api.json<Profile>(`/agent-configs/${profileId}`);
        expect(profile.id).toBe(profileId);
        expect((await api.fetch(`/agent-configs/${profileId}`, { method: 'DELETE' })).status).toBe(204);
      }
      if (settingsWritten) {
        const restored = await api.fetch('/agent-org-proposals/evaluations/settings', {
          method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settingsBefore),
        });
        expect(restored.status, 'restore the exact private-fixture settings preimage').toBe(200);
        expect(await api.json<Settings>('/agent-org-proposals/evaluations/settings')).toEqual(settingsBefore);
      }
    } catch (error) { cleanupErrors.push(String(error)); }
    evidence.cleanupErrors = cleanupErrors;
    await testInfo.attach('org-evaluation-revision.json', {
      body: Buffer.from(JSON.stringify(evidence, null, 2)), contentType: 'application/json',
    });
    if (cleanupErrors.length && !primaryError) throw new Error(cleanupErrors.join('; '));
  }
});
