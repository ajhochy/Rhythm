import { expect, test, type Page, type Route } from '@playwright/test';

const apiBase = 'http://127.0.0.1:4098';
const settingsPath = '/agent-org-proposals/evaluations/settings';
const jobsPath = '/agent-org-proposals/evaluations';
const hash = (character: string) => character.repeat(64);
const originalHash = hash('a');
const finalHash = hash('b');
const evaluated = {
  id: 'rendered-proposal', title: 'Repair review instructions', kind: 'refine-skill', risk: 'low',
  status: 'proposed', outcomeStatus: 'unmeasured', rationale: 'Candidate passed held-out checks.',
  createdAt: null, updatedAt: null, changeJson: '{}', experimentSummary: null, source: 'org-reviewer-evaluated', ownerUserId: 1,
  ownerUserId: 1,
  preReviewEvaluation: { evaluationId: 'rendered-qualified', originalHash, finalCandidateHash: finalHash, status: 'qualified' },
};
const systemGlobalEvaluated = { ...evaluated, id: 'rendered-system-global', ownerUserId: null };
const revisionRequested = { ...evaluated, status: 'revision-requested' };
const job = (id: string, status: string, failureReason: string | null = null,
  budgetRootId: string | null = 'cycle-root', targetRef = 'agent_config:review-agent-org-health') => ({
  id, budgetRootId, sourceAuditRunId: null, ownerUserId: 1, status, maxTokens: 100_000,
  validationReserveTokens: 20_000, originalHash, targetRef,
  targetRevision: '7', inputJson: '{}', finalCandidateId: status === 'qualified' && !targetRef.startsWith('org-review-cycle:') ? 'final-1' : null,
  qualifiedProposalId: status === 'qualified' && !targetRef.startsWith('org-review-cycle:') ? evaluated.id : null, failureReason, revision: 3,
  createdAt: '2026-10-21T00:00:00.000Z', updatedAt: '2026-10-21T00:01:00.000Z',
});
const candidates = [
  { id: 'original-1', role: 'original', ordinal: 0, configHash: originalHash },
  { id: 'variant-1', role: 'variant', ordinal: 1, configHash: hash('c') },
  { id: 'variant-2', role: 'variant', ordinal: 2, configHash: hash('d') },
  { id: 'composition-1', role: 'composition', ordinal: 10, configHash: finalHash,
    compositionParts: [
      { sourceCandidateId: 'variant-1', changePath: 'systemPrompt.heading', retained: true,
        reason: 'Corrected the observed heading', evidenceResultIds: ['variant-probe-pass'] },
      { sourceCandidateId: 'variant-2', changePath: 'permissions.bash', retained: false,
        reason: 'Removed an unnecessary permission change', evidenceResultIds: ['variant-probe-fail'] },
    ] },
  { id: 'final-1', role: 'final', ordinal: 0, configHash: finalHash },
];
const results = [
  { id: 'variant-probe-pass', candidateId: 'variant-1', phase: 'probe', status: 'pass', score: 0.9, taskKey: 'heading-probe', receiptHash: hash('1'), receiptJson: '{"observed":"correct heading"}', tokenUsage: { totalTokens: 500, inputTokens: 400, outputTokens: 100, cacheReadTokens: 0, reasoningTokens: 0 } },
  { id: 'variant-probe-fail', candidateId: 'variant-2', phase: 'probe', status: 'fail', score: 0.2, taskKey: 'permission-probe', receiptHash: hash('2'), receiptJson: '{"observed":"permission widened"}', tokenUsage: { totalTokens: 500, inputTokens: 400, outputTokens: 100, cacheReadTokens: 0, reasoningTokens: 0 } },
  { id: 'base-result', candidateId: 'original-1', phase: 'validation', status: 'fail', score: 0, taskKey: 'heldout-1', receiptHash: hash('e'), receiptJson: '{"observed":"wrong heading"}', tokenUsage: { totalTokens: 800, inputTokens: 600, outputTokens: 200, cacheReadTokens: 0, reasoningTokens: 0 } },
  { id: 'final-result', candidateId: 'final-1', phase: 'validation', status: 'pass', score: 1, taskKey: 'heldout-1', receiptHash: hash('f'), receiptJson: '{"observed":"correct heading"}', tokenUsage: { totalTokens: 900, inputTokens: 650, outputTokens: 250, cacheReadTokens: 0, reasoningTokens: 0 } },
];
const budget = { maxTokens: 100_000, validationReserveTokens: 20_000, settledTokens: 3_200,
  outstandingTokens: 0, explorationAvailableTokens: 76_800, totalAvailableTokens: 96_800,
  hasUnknownUsage: false };

async function fulfill(route: Route, body: unknown, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function install(page: Page, options: { jobs?: ReturnType<typeof job>[]; proposals?: unknown[]; reviseGate?: Promise<void> } = {}) {
  let settings = { tokenLimit: 100_000, candidateCount: 2, lookbackDays: 7 };
  const patches: unknown[] = [];
  const approvals: unknown[] = [];
  const revisionRequests: unknown[] = [];
  const jobs = options.jobs ?? [];
  let proposals = options.proposals ?? [];
  await page.route('http://127.0.0.1:4097/**', route => fulfill(route, { healthy: true }));
  const handler = async (route: Route) => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === '/health' || pathname === '/global/health') return fulfill(route, { healthy: true });
    if (pathname === '/auth/me') return fulfill(route, { user: { id: 1, name: 'Evaluation fixture', email: 'evaluation@example.invalid', role: 'admin' } });
    if (pathname === settingsPath) {
      if (method === 'PATCH') { const input = route.request().postDataJSON(); patches.push(input); settings = input; }
      return fulfill(route, settings);
    }
    if (pathname === jobsPath) return fulfill(route, { jobs });
    const detailId = pathname.match(/^\/agent-org-proposals\/evaluations\/([^/]+)$/)?.[1];
    if (detailId) {
      const selected = jobs.find(item => item.id === detailId);
      const scan = selected?.budgetRootId === null && selected.targetRef.startsWith('org-review-cycle:');
      return fulfill(route, { job: selected, candidates: scan ? [] : candidates,
        results: scan ? [] : results, budget });
    }
    if (pathname === `/agent-org-proposals/${evaluated.id}/revise` && method === 'POST') {
      revisionRequests.push(route.request().postDataJSON());
      if (options.reviseGate) await options.reviseGate;
      proposals = [revisionRequested];
      return fulfill(route, { proposal: revisionRequested, revisionRequest: { id: 'rendered-revision', proposalId: evaluated.id,
        evaluationId: evaluated.preReviewEvaluation.evaluationId, targetRef: 'agent_config:review-agent-org-health',
        targetRevision: '7', reviewerNote: 'Re-test the missing evidence boundary.', dispatchState: 'pending' } });
    }
    if (pathname === '/agent-org-proposals' && method === 'GET') return fulfill(route, proposals);
    if (pathname === `/agent-org-proposals/${evaluated.id}/approve` && method === 'POST') {
      approvals.push(route.request().postDataJSON());
      return fulfill(route, { ...evaluated, status: 'applied' });
    }
    if (pathname === '/notifications' || pathname === '/agent-approvals') return fulfill(route, []);
    return fulfill(route, []);
  };
  await page.route(`${apiBase}/**`, handler);
  await page.route('https://api.vcrcapps.com/**', handler);
  return { patches, approvals, revisionRequests, getSettings: () => settings };
}

test('live Review Queue configures a whole-run cap and candidate count, then reloads saved values', async ({ page }) => {
  const server = await install(page);
  await page.goto('/#/tools/review');
  const panel = page.getByRole('region', { name: 'Evaluation settings' });
  await expect(panel.getByLabel('Whole-run token limit')).toHaveValue('100000');
  await expect(panel.getByLabel('Candidates per review')).toHaveValue('2');
  await expect(panel.getByLabel('Review lookback')).toHaveValue('7');
  await panel.getByLabel('Whole-run token limit').fill('120000');
  await panel.getByLabel('Candidates per review').selectOption('3');
  await panel.getByLabel('Review lookback').selectOption('14');
  await panel.getByRole('button', { name: 'Save evaluation settings' }).click();
  await expect.poll(() => server.patches).toEqual([{ tokenLimit: 120000, candidateCount: 3, lookbackDays: 14 }]);
  await page.reload();
  await expect(panel.getByLabel('Whole-run token limit')).toHaveValue('120000');
  await expect(panel.getByLabel('Candidates per review')).toHaveValue('3');
  await expect(panel.getByLabel('Review lookback')).toHaveValue('14');
  await expect(page.getByRole('region', { name: 'Evaluation activity' })).toContainText('No evaluations yet');
});

test('live Review Queue shows independent validation and sends only the exact tested version for approval', async ({ page }) => {
  const server = await install(page, { jobs: [job('rendered-qualified', 'qualified')], proposals: [evaluated] });
  await page.goto('/#/tools/review');
  const activity = page.getByRole('region', { name: 'Evaluation activity' });
  await activity.getByTestId('evaluation-rendered-qualified').click();
  const detail = page.getByTestId('evaluation-rendered-qualified-details');
  await expect(detail).toContainText('Original');
  await expect(detail).toContainText('Final validation');
  await expect(detail).toContainText('3,200');
  await expect(detail).toContainText('20,000');
  await expect(detail).toContainText('wrong heading');
  await expect(detail).toContainText('correct heading');
  await expect(detail.getByRole('region', { name: 'Composition decisions' })).toContainText('Kept systemPrompt.heading');
  await expect(detail.getByRole('region', { name: 'Composition decisions' })).toContainText('Rejected permissions.bash');
  await expect(detail).toContainText('score 0.9');
  await expect(detail).toContainText('score 0.2');
  await expect(detail.getByRole('button', { name: /^Approve$/ })).toHaveCount(0);
  await page.getByTestId(`proposal-approve-${evaluated.id}`).click();
  await page.getByTestId('proposal-confirm').click();
  await expect.poll(() => server.approvals).toEqual([{
    expectedEvaluationId: 'rendered-qualified', finalCandidateHash: finalHash, originalHash,
  }]);
});

test('inconclusive evaluation remains visible with its reason and never enters human approval', async ({ page }) => {
  await install(page, { jobs: [job('rendered-inconclusive', 'inconclusive', 'Unknown provider token usage')], proposals: [] });
  await page.goto('/#/tools/review');
  const activity = page.getByRole('region', { name: 'Evaluation activity' });
  await activity.getByTestId('evaluation-rendered-inconclusive').click();
  const detail = page.getByTestId('evaluation-rendered-inconclusive-details');
  await expect(detail).toContainText('Unknown provider token usage');
  await expect(detail.getByRole('button', { name: /^Approve$/ })).toHaveCount(0);
  await expect(page.getByTestId('proposal-approve-rendered-inconclusive')).toHaveCount(0);
});

test('evaluated proposal with incomplete version proof cannot be approved', async ({ page }) => {
  const malformed = { ...evaluated, id: 'rendered-malformed', preReviewEvaluation: { ...evaluated.preReviewEvaluation, finalCandidateHash: 'missing' } };
  await install(page, { proposals: [malformed] });
  await page.goto('/#/tools/review');
  const card = page.getByTestId('proposal-rendered-malformed-details');
  await expect(card).toContainText('Approval unavailable: evaluated version proof is incomplete.');
  await expect(page.getByTestId('proposal-approve-rendered-malformed')).toBeDisabled();
});

test('system-global evaluated proposal does not offer Revise', async ({ page }) => {
  // Bug this catches: a NULL-owned proposal showed Revise even though the server rejects global revision requests.
  await install(page, { proposals: [systemGlobalEvaluated] });
  await page.goto('/#/tools/review');
  await expect(page.getByTestId(`proposal-revise-${systemGlobalEvaluated.id}`)).toHaveCount(0);
});

test('evaluated Review Queue proposal requires a note, then visibly becomes revision-requested and loses approval', async ({ page }) => {
  // Regression caught: an evaluated proposal could only be approved or rejected; a reviewer could not request a bounded, auditable revision.
  const server = await install(page, { proposals: [evaluated] });
  await page.goto('/#/tools/review');
  await page.getByTestId(`proposal-revise-${evaluated.id}`).click();
  const dialog = page.getByTestId('proposal-revise-dialog');
  const note = dialog.getByLabel('Revision note');
  await expect(note).toHaveAttribute('maxlength', '4000');
  await expect(page.getByTestId('proposal-revise-confirm')).toBeDisabled();
  await note.fill('🙂'.repeat(2_000));
  await expect(dialog).toContainText('Revision notes may use up to 4,000 UTF-8 bytes.');
  await expect(page.getByTestId('proposal-revise-confirm')).toBeDisabled();
  await note.fill('Re-test the missing evidence boundary.');
  await page.getByTestId('proposal-revise-confirm').click();
  await expect.poll(() => server.revisionRequests).toEqual([{ note: 'Re-test the missing evidence boundary.' }]);
  await expect(page.getByTestId('review-filter')).toHaveValue('revision-requested');
  const card = page.getByTestId(`proposal-${evaluated.id}-details`);
  await expect(card).toContainText('Deployment: revision-requested');
  await expect(card).toContainText('Revision requested. This evaluated proposal can no longer be approved or applied.');
  await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0);
});

test('a system-global evaluated proposal offers no Revise action', async ({ page }) => {
  // Regression caught: Revise was offered on unowned proposals that the server always refuses with 409.
  await install(page, { proposals: [{ ...evaluated, ownerUserId: null }] });
  await page.goto('/#/tools/review');
  await expect(page.getByTestId(`proposal-${evaluated.id}-details`)).toBeVisible();
  await expect(page.getByTestId(`proposal-revise-${evaluated.id}`)).toHaveCount(0);
});

test('a second Request revision click while the first is pending sends nothing', async ({ page }) => {
  // Regression caught: the submit control stayed enabled, so a double click sent two revise requests.
  let release!: () => void;
  const server = await install(page, { proposals: [evaluated], reviseGate: new Promise<void>(resolve => { release = resolve; }) });
  await page.goto('/#/tools/review');
  await page.getByTestId(`proposal-revise-${evaluated.id}`).click();
  await page.getByTestId('proposal-revise-dialog').getByLabel('Revision note').fill('Re-test the missing evidence boundary.');
  const confirm = page.getByTestId('proposal-revise-confirm');
  await confirm.click();
  await expect(confirm).toBeDisabled();
  // A synchronous second submit (Enter / programmatic) must also be ignored by the in-flight guard.
  await page.getByTestId('proposal-revise-dialog').locator('form').evaluate((form: HTMLFormElement) => form.requestSubmit());
  release();
  await expect(page.getByTestId('review-filter')).toHaveValue('revision-requested');
  expect(server.revisionRequests).toHaveLength(1);
});

test('closed cycle reports child outcomes without claiming the whole cycle qualified', async ({ page }) => {
  await install(page, { jobs: [
    job('cycle-root', 'qualified', null, null, 'org-review-cycle:cycle-root'),
    job('target-passed', 'qualified'),
    job('target-inconclusive', 'inconclusive', 'No reliable provider usage'),
  ] });
  await page.goto('/#/tools/review');
  const activity = page.getByRole('region', { name: 'Evaluation activity' });
  const root = activity.getByTestId('evaluation-cycle-root');
  await expect(root).toContainText('Scan complete');
  await expect(root).toContainText('2 targets evaluated');
  await expect(root).toContainText('1 improvement qualified');
  await expect(root).toContainText('1 inconclusive');
  await expect(activity.getByTestId('evaluation-target-passed')).toContainText('Improvement qualified');
  await root.click();
  const detail = activity.getByTestId('evaluation-cycle-root-details');
  await expect(detail.getByRole('heading', { level: 4 })).toContainText('Scan complete');
  await expect(detail).toContainText('2 targets evaluated');
  await expect(detail).toContainText('1 improvement qualified');
  await expect(detail).toContainText('1 inconclusive');
  await expect(detail).toContainText('Not applicable to a scan');
});

test('completed root scan without a target reports no qualified improvement of its own', async ({ page }) => {
  await install(page, { jobs: [job('cycle-root', 'qualified', null, null, 'org-review-cycle:cycle-root')] });
  await page.goto('/#/tools/review');
  const activity = page.getByRole('region', { name: 'Evaluation activity' });
  const root = activity.getByTestId('evaluation-cycle-root');
  await expect(root).toContainText('Scan complete');
  await expect(root).toContainText('0 targets evaluated');
  await expect(root).toContainText('0 improvements qualified');
  await root.click();
  const detail = activity.getByTestId('evaluation-cycle-root-details');
  await expect(detail).toContainText('Review each target to see whether an improvement qualified');
  await expect(detail).toContainText('Not applicable to a scan');
});

test('qualified standalone target keeps its final version and improvement status', async ({ page }) => {
  await install(page, { jobs: [job('standalone-target', 'qualified', null, null)] });
  await page.goto('/#/tools/review');
  const activity = page.getByRole('region', { name: 'Evaluation activity' });
  const target = activity.getByTestId('evaluation-standalone-target');
  await expect(target).toContainText('Improvement qualified');
  await expect(target).not.toContainText('Scan complete');
  await expect(target).not.toContainText('targets evaluated');
  await target.click();
  const detail = activity.getByTestId('evaluation-standalone-target-details');
  await expect(detail.getByRole('heading', { level: 4 })).toContainText('Improvement qualified');
  await expect(detail).toContainText(finalHash);
  await expect(detail).not.toContainText('Not applicable to a scan');
});

// O2 CONTRACT: actual composing view through its real gateway, intercepted HTTP only.
const O2_RENDERED_PLAN = {
  steps: [
    'After approval, use the affected agent through its normal entry point and check the reviewed system instructions.',
    'Confirm the intended repair during ordinary use and check that unrelated settings remain unchanged.',
    'Review the original and final evaluation records; these suggested checks have not been run by this guidance.',
  ],
  expectedOutcome: 'The agent follows the reviewed system-instruction change. This does not establish a fresh ordinary-use result.',
  rollback: 'Revert is available only when this proposal is active and has usable saved state. It attempts to restore the prior configuration. Stop on a conflict, unsafe state, or reconciliation requirement; do not overwrite newer edits.',
  risk: 'High risk. Human review is required. These suggestions do not authorize execution or change approval checks.',
};

test('O2-R01 real Review Queue displays the exact public guidance on the same proposal after reload', async ({ page }) => {
  // Regression caught: a qualified card had no readable verification/rollback guidance.
  const proposal = { ...evaluated, kind: 'refine-config', risk: 'high',
    reviewGuidance: { state: 'ready', source: 'server-generated', plan: O2_RENDERED_PLAN } };
  const server = await install(page, { proposals: [proposal] });
  await page.goto('/#/tools/review');
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    const card = page.getByTestId(`proposal-${evaluated.id}-details`);
    await expect(card).toContainText(finalHash);
    const guidance = card.getByTestId('review-guidance');
    await expect(guidance.getByRole('heading', { name: 'Suggested verification', exact: true })).toBeVisible();
    await expect(guidance.getByRole('heading', { name: 'Rollback limits', exact: true })).toBeVisible();
    await expect(guidance).toContainText('Server-generated');
    const steps = guidance.getByRole('list').getByRole('listitem');
    await expect(steps).toHaveCount(O2_RENDERED_PLAN.steps.length);
    expect(JSON.stringify(await steps.allTextContents()) === JSON.stringify(O2_RENDERED_PLAN.steps), 'O2 every actual step is visible').toBe(true);
    const visible = await guidance.innerText();
    expect([O2_RENDERED_PLAN.expectedOutcome, O2_RENDERED_PLAN.rollback, O2_RENDERED_PLAN.risk]
      .every(value => visible.includes(value)), 'O2 exact expectation, rollback limits and risk are visible').toBe(true);
    await expect(card).toContainText('Deployment: proposed');
    await expect(page.getByTestId(`proposal-approve-${evaluated.id}`)).toBeEnabled();
    expect(server.approvals.length + server.revisionRequests.length, 'O2 reading guidance causes no action').toBe(0);
  }
});

for (const state of ['missing', 'malformed'] as const) {
  test(`O2-R02 ${state} guidance is honestly unavailable without hiding the existing decision controls`, async ({ page }) => {
    await install(page, { proposals: [{ ...evaluated, reviewGuidance: { state } }] });
    await page.goto('/#/tools/review');
    const card = page.getByTestId(`proposal-${evaluated.id}-details`);
    await expect(card).toContainText('Verification guidance unavailable.');
    await expect(card.getByTestId('review-guidance').getByRole('listitem')).toHaveCount(0);
    await expect(card).toContainText(finalHash);
    await expect(page.getByTestId(`proposal-approve-${evaluated.id}`)).toBeEnabled();
    await expect(page.getByTestId(`proposal-revise-${evaluated.id}`)).toBeVisible();
  });
}

test('O2-R03 adversarial guidance text stays literal and cannot create DOM actions', async ({ page }) => {
  // Defense-in-depth renderer input, not a claim that the deterministic producer emits HTML.
  const plan = structuredClone(O2_RENDERED_PLAN);
  const markup = '<strong data-o2-executable="true">O2 literal markup</strong>';
  plan.steps[0] = markup;
  const server = await install(page, { proposals: [{ ...evaluated,
    reviewGuidance: { state: 'ready', source: 'server-generated', plan } }] });
  await page.goto('/#/tools/review');
  const guidance = page.getByTestId(`proposal-${evaluated.id}-details`).getByTestId('review-guidance');
  await expect(guidance).toBeVisible();
  expect((await guidance.innerText()).includes(markup), 'O2 renders markup as literal text').toBe(true);
  await expect(guidance.locator('[data-o2-executable]')).toHaveCount(0);
  await expect(guidance.locator('a,button,script,iframe')).toHaveCount(0);
  expect(server.approvals.length + server.revisionRequests.length).toBe(0);
});

test('O2-R04 guidance never enables approval with an incomplete exact-version proof', async ({ page }) => {
  await install(page, { proposals: [{ ...evaluated,
    preReviewEvaluation: { ...evaluated.preReviewEvaluation, finalCandidateHash: 'invalid' },
    reviewGuidance: { state: 'ready', source: 'server-generated', plan: O2_RENDERED_PLAN } }] });
  await page.goto('/#/tools/review');
  await expect(page.getByTestId(`proposal-approve-${evaluated.id}`)).toBeDisabled();
  await expect(page.getByTestId(`proposal-${evaluated.id}-details`))
    .toContainText('Approval unavailable: evaluated version proof is incomplete.');
});
