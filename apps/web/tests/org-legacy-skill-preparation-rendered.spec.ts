import { expect, test, type Page } from '@playwright/test';
// Actual UI/gateway; API and native responses are controlled, no model/native proof.
const prior = 'Complete prior legacy instructions\n';
const candidate = 'Complete suggested candidate\n';
const challenge = { proposalRevision: 3, decisionNonce: `org_3_${'c'.repeat(32)}`, payloadDigest: 'c'.repeat(64) };
async function prepareLegacyUiFixture(page: Page) {
  let row: Record<string, unknown> = { id: 'legacy', title: 'Legacy skill review', kind: 'refine-skill', status: 'proposed', risk: 'high', ownerUserId: 1,
    generatedSkillReview: { kind: 'generated-skill-review-v1', contentState: 'invalid' }, generatedSkillState: 'awaiting-human-review', humanApprovalChallenge: null,
    legacySkillPreparation: { kind: 'legacy-skill-preparation-v1', proposalRevision: 2, skillName: 'Release skill', description: null, priorBody: prior, candidateBody: candidate } };
  const prepared: Array<Record<string, unknown>> = []; const applied: unknown[] = [];
  await page.addInitScript(() => {
    const w = window as unknown as { __legacySigns: unknown[]; __legacyCaps: number; rhythmShell: unknown };
    w.__legacySigns = []; w.__legacyCaps = 0;
    w.rhythmShell = { humanApproval: { capability: async () => { w.__legacyCaps++; return 'synthetic-capability'; }, signDecision: async (...args: unknown[]) => {
      w.__legacySigns.push(args); return { capability: 'synthetic-capability', signature: 'synthetic-signature' };
    } } };
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route(/https?:\/\/(127\.0\.0\.1:(4098|4097)|api\.vcrcapps\.com)\/.*/, async route => {
    const path = new URL(route.request().url()).pathname; let body: unknown = [];
    if (path === '/auth/me') body = { user: { id: 1, name: 'Owner', email: 'legacy-ui@fixture.invalid', role: 'user' } };
    if (path === '/health' || path === '/global/health') body = { healthy: true };
    if (path === '/agent-org-proposals/evaluations/settings') body = { tokenLimit: 100000, candidateCount: 2, lookbackDays: 7 };
    if (path === '/agent-org-proposals/evaluations') body = { jobs: [] };
    if (path === '/agent-org-proposals') body = row.status === (new URL(route.request().url()).searchParams.get('status') ?? 'proposed') ? [row] : [];
    if (path === '/agent-org-proposals/legacy/prepare-generated-skill') {
      const input = route.request().postDataJSON() as Record<string, unknown>; prepared.push(input);
      const reviewed = input.action === 'disable-legacy' ? null : input.action === 'replace-legacy' ? String(input.replacementBody) : prior;
      row = { ...row, kind: 'workflow-prompt-fix', legacySkillPreparation: null, humanApprovalChallenge: challenge,
        generatedSkillReview: { kind: 'generated-skill-review-v1', contentState: 'complete', action: input.action,
          skillName: 'Release skill', description: null, descriptionLength: 0, priorBody: prior, priorLength: prior.length,
          reviewedBody: reviewed, reviewedLength: reviewed?.length ?? 0, resultingStatus: input.action === 'disable-legacy' ? 'disabled' : 'active' } };
      body = row;
    }
    if (path === '/agent-org-proposals/legacy/approve') { applied.push(route.request().postDataJSON()); row = { ...row, status: 'applied', generatedSkillState: 'committed-pending-reload' }; body = row; }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { prepared, applied };
}
for (const action of ['promote-legacy', 'replace-legacy', 'disable-legacy'] as const) test(`L-U01 ${action} preparation is explicit and precedes a separate full signed review`, async ({ page }) => {
  const server = await prepareLegacyUiFixture(page); await page.goto('/#/tools/review');
  await expect(page.getByTestId('proposal-approve-legacy')).toBeDisabled();
  await page.getByTestId('prepare-legacy-skill').click(); const dialog = page.getByTestId('legacy-skill-prepare-dialog');
  await expect(dialog.getByTestId('legacy-skill-prior')).toHaveText(prior);
  await expect(dialog.getByTestId('legacy-skill-prepare-confirm')).toBeDisabled();
  await dialog.getByTestId('legacy-skill-action').selectOption(action);
  const replacement = 'Explicit complete replacement\n';
  if (action === 'replace-legacy') await dialog.getByTestId('legacy-skill-replacement').fill(replacement);
  await dialog.getByTestId('legacy-skill-prepare-confirm').click();
  await expect.poll(() => server.prepared).toEqual([{ proposalRevision: 2, action, ...(action === 'replace-legacy' ? { replacementBody: replacement } : {}) }]);
  expect(server.applied).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __legacySigns: unknown[] }).__legacySigns)).toEqual([]);
  await expect(page.getByTestId('generated-skill-reviewed')).toHaveText(action === 'disable-legacy' ? 'Disable this draft; no replacement instructions.' : action === 'replace-legacy' ? replacement : prior);
  await page.getByTestId('proposal-approve-legacy').click(); const confirm = page.getByTestId('proposal-confirm-dialog');
  await expect(confirm.getByTestId('generated-skill-prior')).toHaveText(prior);
  await expect(confirm.getByTestId('generated-skill-reviewed')).toHaveText(action === 'disable-legacy' ? 'Disable this draft; no replacement instructions.' : action === 'replace-legacy' ? replacement : prior);
  await confirm.getByTestId('proposal-confirm').click();
  await expect.poll(() => server.applied).toEqual([{ ...challenge, signature: 'synthetic-signature' }]);
  expect(await page.evaluate(() => (window as unknown as { __legacySigns: unknown[] }).__legacySigns)).toEqual([
    ['legacy', 'approved', challenge.decisionNonce, challenge.payloadDigest],
  ]);
});
test('L-U02 cancelling preparation does not acquire capability, sign or change a proposal', async ({ page }) => {
  const server = await prepareLegacyUiFixture(page); await page.goto('/#/tools/review');
  await expect(page.getByTestId('prepare-legacy-skill')).toBeVisible();
  // The shell reads the separate approvals list during startup; measure only this action.
  const capabilitiesBefore = await page.evaluate(() => (window as unknown as { __legacyCaps: number }).__legacyCaps);
  await page.getByTestId('prepare-legacy-skill').click();
  await page.getByTestId('legacy-skill-prepare-dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(server.prepared).toEqual([]); expect(server.applied).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __legacyCaps: number }).__legacyCaps)).toBe(capabilitiesBefore);
});
test('L-U03 empty explicit replacement cannot prepare and never falls back to a model suggestion', async ({ page }) => {
  const server = await prepareLegacyUiFixture(page); await page.goto('/#/tools/review'); await page.getByTestId('prepare-legacy-skill').click();
  const dialog = page.getByTestId('legacy-skill-prepare-dialog'); await dialog.getByTestId('legacy-skill-action').selectOption('replace-legacy');
  await dialog.getByTestId('legacy-skill-replacement').fill(''); await expect(dialog.getByTestId('legacy-skill-prepare-confirm')).toBeDisabled();
  expect(server.prepared).toEqual([]); expect(server.applied).toEqual([]);
});
