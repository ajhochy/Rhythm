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
