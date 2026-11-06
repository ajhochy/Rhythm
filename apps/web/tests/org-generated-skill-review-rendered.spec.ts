import { expect, test, type Page } from '@playwright/test';
// Real React review UI + gateway + signer bridge; controlled HTTP only.
// These outcomes do not claim native signing or engine discovery evidence.
const challenge = { proposalRevision: 4, decisionNonce: `org_4_${'a'.repeat(32)}`, payloadDigest: 'a'.repeat(64) };
const prior = 'Prior <instructions>\nRetain this complete line.\n';
const reviewed = 'Reviewed <instructions>\nUse this complete replacement.\n';
const description = 'Exact human-readable description';
function preview() { return { kind: 'generated-skill-review-v1', contentState: 'complete', action: 'refine',
  skillName: 'Release checklist', description, descriptionLength: description.length, priorBody: prior,
  priorLength: prior.length, reviewedBody: reviewed, reviewedLength: reviewed.length, resultingStatus: 'active' }; }
async function installGeneratedReview(page: Page, mode: 'complete' | 'invalid' | 'expansion-required' | 'committed' | 'confirmed' | 'reconciliation' = 'complete') {
  let row: Record<string, unknown> = { id: 'generated-row', title: 'Review generated skill', kind: 'refine-skill', risk: 'high',
    status: mode === 'committed' || mode === 'confirmed' ? 'applied' : mode === 'reconciliation' ? 'reconciliation-required' : 'proposed', ownerUserId: 1,
    generatedSkillReview: mode === 'invalid' ? { kind: 'generated-skill-review-v1', contentState: 'invalid' }
      : mode === 'expansion-required' ? { ...preview(), contentState: mode, priorBody: null, reviewedBody: null, description: null, reviewedLength: 12001 }
      : preview(),
    generatedSkillState: mode === 'confirmed' ? 'catalog-confirmed' : mode === 'committed' ? 'committed-pending-reload' : mode === 'reconciliation' ? 'reconciliation-required' : 'awaiting-human-review',
    humanApprovalChallenge: challenge };
  const posts: unknown[] = []; const listedStatuses: string[] = [];
  await page.addInitScript(() => {
    const w = window as unknown as { __generatedSigns: unknown[]; rhythmShell: unknown }; w.__generatedSigns = [];
    w.rhythmShell = { humanApproval: { signDecision: async (...args: unknown[]) => {
      w.__generatedSigns.push(args); return { capability: 'synthetic-capability', signature: 'synthetic-signature' };
    } } };
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route(/https?:\/\/(127\.0\.0\.1:(4098|4097)|api\.vcrcapps\.com)\/.*/, async route => {
    const path = new URL(route.request().url()).pathname; let body: unknown = [];
    if (path === '/auth/me') body = { user: { id: 1, name: 'Review owner', email: 'generated-ui@fixture.invalid', role: 'user' } };
    if (path === '/health' || path === '/global/health') body = { healthy: true };
    if (path === '/agent-org-proposals/evaluations/settings') body = { tokenLimit: 100000, candidateCount: 2, lookbackDays: 7 };
    if (path === '/agent-org-proposals/evaluations') body = { jobs: [] };
    if (path === '/agent-org-proposals') {
      const requestedStatus = new URL(route.request().url()).searchParams.get('status') ?? 'proposed';
      listedStatuses.push(requestedStatus); body = row.status === requestedStatus ? [row] : [];
    }
    if (path === '/agent-org-proposals/generated-row/approve') {
      posts.push(route.request().postDataJSON()); row = { ...row, status: 'applied', generatedSkillState: 'committed-pending-reload' }; body = row;
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { posts, listedStatuses, replace: () => { row = { ...row, generatedSkillReview: { ...preview(), reviewedBody: 'Later candidate', reviewedLength: 15 },
    humanApprovalChallenge: { proposalRevision: 5, decisionNonce: `org_5_${'b'.repeat(32)}`, payloadDigest: 'b'.repeat(64) } }; } };
}
test('G-U01 full exact text and action stay in the held confirmation and bind its signed approval', async ({ page }) => {
  const server = await installGeneratedReview(page); await page.goto('/#/tools/review');
  await expect(page.getByTestId('generated-skill-prior')).toHaveText(prior);
  await expect(page.getByTestId('generated-skill-reviewed')).toHaveText(reviewed);
  await expect(page.getByTestId('generated-skill-description')).toHaveText(description);
  await expect(page.getByTestId('generated-skill-action')).toHaveText('Refine skill · Resulting status: active');
  await page.getByTestId('proposal-approve-generated-row').click();
  const dialog = page.getByTestId('proposal-confirm-dialog');
  await expect(dialog.getByTestId('generated-skill-reviewed')).toHaveText(reviewed);
  await expect(dialog.getByTestId('generated-skill-prior')).toHaveText(prior);
  await expect(dialog.locator('instructions')).toHaveCount(0); // Text is not interpreted as markup.
  expect(server.posts).toEqual([]); server.replace();
  await dialog.getByTestId('proposal-confirm').click();
  await expect.poll(() => server.posts).toEqual([{ ...challenge, signature: 'synthetic-signature' }]);
  expect(await page.evaluate(() => (window as unknown as { __generatedSigns: unknown[] }).__generatedSigns)).toEqual([
    ['generated-row', 'approved', challenge.decisionNonce, challenge.payloadDigest],
  ]);
});
test('G-U02 cancelling exact generated review performs no signing or publication', async ({ page }) => {
  const server = await installGeneratedReview(page); await page.goto('/#/tools/review');
  await page.getByTestId('proposal-approve-generated-row').click();
  await page.getByTestId('proposal-confirm-dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(server.posts).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __generatedSigns: unknown[] }).__generatedSigns)).toEqual([]);
});
for (const mode of ['invalid', 'expansion-required'] as const) test(`G-U03 ${mode} cannot be approved or signed`, async ({ page }) => {
  const server = await installGeneratedReview(page, mode); await page.goto('/#/tools/review');
  await expect(page.getByTestId('proposal-approve-generated-row')).toBeDisabled();
  await expect(page.getByTestId('generated-skill-unavailable')).toContainText(mode === 'invalid' ? 'Complete generated skill content is unavailable' : 'no truncated content can be signed');
  await expect(page.getByTestId('proposal-confirm-dialog')).toHaveCount(0); expect(server.posts).toEqual([]);
});
test('G-U04 committed state does not claim engine discovery or permit replay', async ({ page }) => {
  const server = await installGeneratedReview(page, 'committed'); await page.goto('/#/tools/review');
  await page.getByTestId('review-filter').selectOption('applied');
  await expect(page.getByTestId('generated-skill-state')).toHaveText('Committed; engine reload pending. Runtime discovery has not been confirmed.');
  await expect(page.getByTestId('proposal-approve-generated-row')).toHaveCount(0); expect(server.posts).toEqual([]);
});

test('G-U05 reconciliation is readable and cannot be presented as completed runtime discovery', async ({ page }) => {
  const server = await installGeneratedReview(page, 'reconciliation'); await page.goto('/#/tools/review');
  await expect.poll(() => server.listedStatuses.includes('proposed')).toBe(true);
  await expect(page.getByTestId('generated-skill-state')).toHaveCount(0);
  await page.getByTestId('review-filter').selectOption({ label: 'Needs attention' });
  await expect.poll(() => server.listedStatuses.includes('reconciliation-required')).toBe(true);
  await expect(page.getByTestId('proposal-generated-row-details')).toBeVisible();
  await expect(page.getByTestId('generated-skill-state')).toHaveText('Reconciliation required. Inspect the current skill state before another decision.');
  await expect(page.getByTestId('proposal-approve-generated-row')).toHaveCount(0); expect(server.posts).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __generatedSigns: unknown[] }).__generatedSigns)).toEqual([]);
});

test('G-U06 catalog-confirmed states its narrow proof and cannot repeat an approval', async ({ page }) => {
  const server = await installGeneratedReview(page, 'confirmed'); await page.goto('/#/tools/review');
  await page.getByTestId('review-filter').selectOption('applied');
  await expect(page.getByTestId('generated-skill-state')).toHaveText('Engine catalog confirmed. No model execution was performed.');
  await expect(page.getByTestId('proposal-approve-generated-row')).toHaveCount(0);
  expect(server.posts).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __generatedSigns: unknown[] }).__generatedSigns)).toEqual([]);
});
