import { expect, test } from '@playwright/test';
import { createLiveOrgProposalsGateway, OrgProposalsGatewayError } from '../../src/gateway/org-proposals';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const base = 'http://127.0.0.1:4098';

test('evaluation gateway uses the local API and preserves settings writes and exact approval proof', async () => {
  const requests: Array<{ url: string; method: string; authorization: string | null; body: unknown }> = [];
  const gateway = createLiveOrgProposalsGateway(base, 'synthetic-bearer', async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET',
      authorization: new Headers(init?.headers).get('authorization'),
      body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(url).endsWith('/evaluations/settings')) return json({ tokenLimit: 120_000, candidateCount: 3, lookbackDays: 14 });
    if (String(url).endsWith('/evaluations/job')) return json({ job: { id: 'job', budgetRootId: 'cycle-root', status: 'qualified', maxTokens: 120_000,
      validationReserveTokens: 20_000, originalHash: 'a'.repeat(64), targetRef: 'agent_config:test', targetRevision: '1',
      finalCandidateId: 'final', qualifiedProposalId: 'proposal', failureReason: null,
      createdAt: '2026-10-21T00:00:00Z', updatedAt: '2026-10-21T00:00:00Z' }, candidates: [], results: [],
      budget: { maxTokens: 120_000, validationReserveTokens: 20_000, settledTokens: 80_000,
        outstandingTokens: 0, explorationAvailableTokens: 20_000, totalAvailableTokens: 40_000,
        hasUnknownUsage: false } });
    if (String(url).endsWith('/evaluations')) return json({ jobs: [] });
    return json({ id: 'proposal', kind: 'refine-skill', status: 'approved' });
  });
  expect(await gateway.getEvaluationSettings()).toEqual({ tokenLimit: 120_000, candidateCount: 3, lookbackDays: 14 });
  expect(await gateway.updateEvaluationSettings({ tokenLimit: 120_000, candidateCount: 3, lookbackDays: 14 }))
    .toEqual({ tokenLimit: 120_000, candidateCount: 3, lookbackDays: 14 });
  expect(await gateway.listEvaluations()).toEqual({ jobs: [] });
  expect((await gateway.getEvaluation('job')).job.id).toBe('job');
  await gateway.approve('proposal', false, { expectedEvaluationId: 'evaluation', finalCandidateHash: 'b'.repeat(64), originalHash: 'a'.repeat(64) });
  expect(requests).toEqual([
    { url: `${base}/agent-org-proposals/evaluations/settings`, method: 'GET', authorization: 'Bearer synthetic-bearer', body: null },
    { url: `${base}/agent-org-proposals/evaluations/settings`, method: 'PATCH', authorization: 'Bearer synthetic-bearer', body: { tokenLimit: 120_000, candidateCount: 3, lookbackDays: 14 } },
    { url: `${base}/agent-org-proposals/evaluations`, method: 'GET', authorization: 'Bearer synthetic-bearer', body: null },
    { url: `${base}/agent-org-proposals/evaluations/job`, method: 'GET', authorization: 'Bearer synthetic-bearer', body: null },
    { url: `${base}/agent-org-proposals/proposal/approve`, method: 'POST', authorization: 'Bearer synthetic-bearer', body: { expectedEvaluationId: 'evaluation', finalCandidateHash: 'b'.repeat(64), originalHash: 'a'.repeat(64) } },
  ]);
});

test('evaluation gateway defaults an older two-field settings response to seven days', async () => {
  const gateway = createLiveOrgProposalsGateway(base, undefined,
    async () => json({ tokenLimit: 100_000, candidateCount: 2 }));
  expect(await gateway.getEvaluationSettings()).toEqual({ tokenLimit: 100_000, candidateCount: 2, lookbackDays: 7 });
});

test('evaluated queue rows fail closed when provenance or evaluation response is incomplete', async () => {
  const gateway = createLiveOrgProposalsGateway(base, undefined, async url => {
    if (String(url).includes('?status=')) return json([{ id: 'bad', kind: 'refine-skill', status: 'proposed', source: 'org-reviewer-evaluated', preReviewEvaluation: { evaluationId: 'job', originalHash: 'a'.repeat(64), finalCandidateHash: 'short', status: 'qualified' } }]);
    if (String(url).endsWith('/evaluations')) return json({ jobs: [{}] });
    return json({ tokenLimit: -1, candidateCount: 5 });
  });
  const [proposal] = await gateway.list('proposed');
  expect(proposal.evaluationProofInvalid).toBe(true);
  expect(proposal.preReviewEvaluation).toBeNull();
  await expect(gateway.getEvaluationSettings()).rejects.toBeInstanceOf(OrgProposalsGatewayError);
  await expect(gateway.listEvaluations()).rejects.toBeInstanceOf(OrgProposalsGatewayError);
});

test('revision gateway posts the reviewer note and projects the old evaluated proposal as non-approvable', async () => {
  // Regression caught: the Review Queue had no honest revision action, so an evaluated proposal stayed approvable instead of entering revision-requested.
  const requests: Array<{ url: string; method: string; authorization: string | null; body: unknown }> = [];
  const proposal = { id: 'proposal/revise', title: 'Repair review instructions', kind: 'refine-skill', risk: 'low',
    status: 'revision-requested', outcomeStatus: 'unmeasured', rationale: 'Candidate passed held-out checks.',
    source: 'org-reviewer-evaluated', preReviewEvaluation: { evaluationId: 'evaluation-1',
      originalHash: 'a'.repeat(64), finalCandidateHash: 'b'.repeat(64), status: 'qualified' } };
  const gateway = createLiveOrgProposalsGateway(base, 'synthetic-bearer', async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET',
      authorization: new Headers(init?.headers).get('authorization'),
      body: init?.body ? JSON.parse(String(init.body)) : null });
    return json({ proposal, revisionRequest: { id: 'revision-1', proposalId: proposal.id,
      evaluationId: 'evaluation-1', targetRef: 'agent_config:reviewer', reviewerNote: 'Check the evidence gap.', dispatchState: 'pending' } });
  });

  await expect(gateway.revise(proposal.id, 'Check the evidence gap.')).resolves.toMatchObject({
    id: proposal.id, status: 'revision-requested',
  });
  expect(requests).toEqual([{
    url: `${base}/agent-org-proposals/proposal%2Frevise/revise`, method: 'POST',
    authorization: 'Bearer synthetic-bearer', body: { note: 'Check the evidence gap.' },
  }]);
});

// O2 CONTRACT: actual fetch decoder. This tier does not prove provider generation.
import { isDeepStrictEqual } from 'node:util';
const O2_GATEWAY_PLAN = {
  steps: [
    'After approval, use the affected agent through its normal entry point and check the reviewed system instructions.',
    'Confirm the intended repair during ordinary use and check that unrelated settings remain unchanged.',
    'Review the original and final evaluation records; these suggested checks have not been run by this guidance.',
  ],
  expectedOutcome: 'The agent follows the reviewed system-instruction change. This does not establish a fresh ordinary-use result.',
  rollback: 'Revert is available only when this proposal is active and has usable saved state. It attempts to restore the prior configuration. Stop on a conflict, unsafe state, or reconciliation requirement; do not overwrite newer edits.',
  risk: 'High risk. Human review is required. These suggestions do not authorize execution or change approval checks.',
};

function guidanceFixture() {
  return { id: 'o2-gateway-proposal', kind: 'refine-config', title: 'O2 controlled proposal', risk: 'high', status: 'proposed',
    source: 'org-reviewer-evaluated', preReviewEvaluation: { evaluationId: 'o2-evaluation', originalHash: 'a'.repeat(64),
      finalCandidateHash: 'b'.repeat(64), status: 'qualified' },
    reviewGuidance: { state: 'ready', source: 'server-generated', plan: structuredClone(O2_GATEWAY_PLAN) } };
}

test('O2-G01 gateway preserves the complete server guidance and sends the unchanged exact approval proof', async () => {
  // Regression caught: the actual gateway silently dropped the new proposal guidance.
  const fixture = guidanceFixture();
  const requests: Array<{method:string; body:unknown}> = [];
  const gateway = createLiveOrgProposalsGateway(base, undefined, async (_url, init) => {
    requests.push({ method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    return json(init?.method === 'POST' ? fixture : [fixture]);
  });
  const row = (await gateway.list('proposed'))[0] as unknown as Record<string, unknown>;
  expect(isDeepStrictEqual(row.reviewGuidance, fixture.reviewGuidance), 'O2 exact plan text survives decoding').toBe(true);
  expect(row.evaluationProofInvalid).toBe(false);
  await gateway.approve(fixture.id, false, { expectedEvaluationId: 'o2-evaluation', originalHash: 'a'.repeat(64),
    finalCandidateHash: 'b'.repeat(64) });
  expect(requests).toEqual([{ method: 'GET', body: null }, { method: 'POST', body: {
    expectedEvaluationId: 'o2-evaluation', originalHash: 'a'.repeat(64), finalCandidateHash: 'b'.repeat(64),
  } }]);
});

for (const fault of ['missing', 'server-malformed', 'empty-steps', 'wrong-source', 'extra-plan-key', 'utf8-limit', 'not-text'] as const) {
  test(`O2-G02 gateway ${fault} guidance cannot become valid text or new approval authority`, async () => {
    const fixture = guidanceFixture() as Record<string, any>;
    if (fault === 'missing') delete fixture.reviewGuidance;
    if (fault === 'server-malformed') fixture.reviewGuidance = { state: 'malformed' };
    if (fault === 'empty-steps') fixture.reviewGuidance.plan.steps = [];
    if (fault === 'wrong-source') fixture.reviewGuidance.source = 'untrusted-author';
    if (fault === 'extra-plan-key') fixture.reviewGuidance.plan.command = 'O2_NOT_EXECUTABLE_81';
    if (fault === 'utf8-limit') fixture.reviewGuidance.plan.steps[0] = '🙂'.repeat(257);
    if (fault === 'not-text') fixture.reviewGuidance.plan.rollback = { execute: 'O2_NOT_EXECUTABLE_81' };
    const gateway = createLiveOrgProposalsGateway(base, undefined, async () => json([fixture]));
    const row = (await gateway.list('proposed'))[0] as unknown as Record<string, unknown>;
    expect(JSON.stringify(row.reviewGuidance) === JSON.stringify({ state: fault === 'missing' ? 'missing' : 'malformed' }),
      'O2 unavailable state carries no arbitrary guidance payload').toBe(true);
    expect(row.evaluationProofInvalid, 'O2 guidance does not replace exact version authority').toBe(false);
  });
}

test('O2-G03 a ready guidance object cannot make an invalid evaluated version approvable', async () => {
  const fixture = guidanceFixture();
  fixture.preReviewEvaluation.finalCandidateHash = 'invalid';
  const gateway = createLiveOrgProposalsGateway(base, undefined, async () => json([fixture]));
  const row = (await gateway.list('proposed'))[0];
  expect(row.preReviewEvaluation).toBeNull();
  expect(row.evaluationProofInvalid).toBe(true);
});
