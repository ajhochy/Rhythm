import { expect, test, type Page } from '@playwright/test';

// Actual ToolWorkspace + live gateway + signer bridge composition; controlled
// HTTP and native-signature responses, not packaged/native approval evidence.
const challenge = { proposalRevision: 4, decisionNonce: `org_4_${'a'.repeat(32)}`, payloadDigest: 'a'.repeat(64) };
const review = { action: 'rollback', targetType: 'agent_config', targetId: 'profile', profileLabel: 'Release reviewer',
  field: 'system_prompt', currentValue: 'Current <instructions>\nKeep this exact line.', restoredValue: 'Previous <instructions>\nRestore this exact line.' };
const taskReview = { ...review, targetType: 'scheduled_task', targetId: 'digest-task', profileLabel: 'Weekly digest', field: 'scheduledTime', currentValue: '09:00', restoredValue: '07:00', currentNextRunAt: '2026-10-24T09:00:00.000Z', restoredNextRunAt: '2026-10-24T07:00:00.000Z' };
async function installRollbackReview(page: Page, unavailable = false, inherited = false, delegation = false, task = false, conflict = false) {
  let row: Record<string, unknown> = { id: 'rollback-row', title: 'Reviewed change', kind: task ? 'refine-task' : delegation ? 'grant-delegation' : 'refine-config', risk: 'high', status: 'active',
    ownerUserId: 1, rollbackReview: unavailable ? null : task ? taskReview : delegation ? {...review,field:'allowedDelegatesJson',currentValue:'["specialist"]',restoredValue:null} : inherited ? { ...review, field: 'corePermissionsJson', currentValue: null, restoredValue: null } : review, humanRollbackChallenge: unavailable ? null : challenge,
    rollbackUnavailableReason: unavailable ? 'rollback-unverifiable-legacy-snapshot' : null,
    rollbackUnavailableMessage: unavailable ? 'The previous state was not recorded completely, so it cannot be restored safely.' : null };
  const posts: unknown[] = [];
  await page.addInitScript(() => {
    const w = window as unknown as { __rollbackSigns: unknown[]; rhythmShell: unknown };
    w.__rollbackSigns = [];
    w.rhythmShell = { humanApproval: { signDecision: async (...args: unknown[]) => {
      w.__rollbackSigns.push(args); return { capability: 'synthetic-capability', signature: 'synthetic-signature' };
    } } };
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route(/https?:\/\/(127\.0\.0\.1:(4098|4097)|api\.vcrcapps\.com)\/.*/, async route => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = [];
    if (path === '/auth/me') body = { user: { id: 1, name: 'Rollback owner', email: 'rollback@fixture.invalid', role: 'user' } };
    if (path === '/health' || path === '/global/health') body = { healthy: true };
    if (path === '/agent-org-proposals/evaluations/settings') body = { tokenLimit: 100000, candidateCount: 2, lookbackDays: 7 };
    if (path === '/agent-org-proposals/evaluations') body = { jobs: [] };
    if (path === '/agent-org-proposals') body = [row];
    if (path === '/agent-org-proposals/rollback-row/revert') {
      posts.push(route.request().postDataJSON()); body = conflict ? {error:{message:'Rollback reviewed state changed'}} : { ...row, status: 'reverted' };
    }
    await route.fulfill({ status: conflict && path === '/agent-org-proposals/rollback-row/revert' ? 409 : 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return { posts, replace: () => { row = { ...row, rollbackReview: { ...review, currentValue: 'Replacement current value' },
    humanRollbackChallenge: { proposalRevision: 5, decisionNonce: `org_5_${'b'.repeat(32)}`, payloadDigest: 'b'.repeat(64) } }; } };
}
test('R-U01 explicit rollback confirmation renders the exact held current/restored values and signs that displayed row', async ({ page }) => {
  const server = await installRollbackReview(page);
  await page.goto('/#/tools/review'); await page.getByTestId('review-filter').selectOption('active');
  await page.getByTestId('proposal-revert-rollback-row').click();
  const dialog = page.getByTestId('proposal-revert-dialog');
  await expect(dialog.getByTestId('rollback-current-value')).toHaveText(review.currentValue);
  await expect(dialog.getByTestId('rollback-restored-value')).toHaveText(review.restoredValue);
  await expect(dialog).toContainText('Release reviewer'); await expect(dialog).toContainText('System instructions');
  expect(server.posts).toEqual([]);
  server.replace(); // New server state must not silently replace the held display/signature.
  await dialog.getByTestId('proposal-revert-confirm').click();
  await expect.poll(() => server.posts).toEqual([{ ...challenge, signature: 'synthetic-signature' }]);
  expect(await page.evaluate(() => (window as unknown as { __rollbackSigns: unknown[] }).__rollbackSigns)).toEqual([
    ['rollback-row', 'approved', challenge.decisionNonce, challenge.payloadDigest],
  ]);
});
test('R-U02 cancelling the review does not sign or send a rollback', async ({ page }) => {
  const server = await installRollbackReview(page);
  await page.goto('/#/tools/review'); await page.getByTestId('review-filter').selectOption('active');
  await page.getByTestId('proposal-revert-rollback-row').click();
  await page.getByTestId('proposal-revert-dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(server.posts).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __rollbackSigns: unknown[] }).__rollbackSigns)).toEqual([]);
});
test('R-U03 an unavailable saved preimage explains the refusal and cannot open a signing confirmation', async ({ page }) => {
  const server = await installRollbackReview(page, true);
  await page.goto('/#/tools/review'); await page.getByTestId('review-filter').selectOption('active');
  await expect(page.getByTestId('proposal-revert-rollback-row')).toBeDisabled();
  await expect(page.getByTestId('rollback-unavailable')).toContainText('cannot be restored safely');
  await expect(page.getByTestId('proposal-revert-dialog')).toHaveCount(0); expect(server.posts).toEqual([]);
});
test('R-U04 NULL core permissions are presented as inheritance rather than an empty or unrestricted grant', async ({ page }) => {
  await installRollbackReview(page, false, true);
  await page.goto('/#/tools/review'); await page.getByTestId('review-filter').selectOption('active');
  await page.getByTestId('proposal-revert-rollback-row').click();
  const dialog = page.getByTestId('proposal-revert-dialog');
  await expect(dialog.getByTestId('rollback-current-value')).toHaveText('Use inherited defaults');
  await expect(dialog.getByTestId('rollback-restored-value')).toHaveText('Use inherited defaults');
});

test('R-U05 exact delegation rollback describes an unset roster and signs the held roster decision', async ({page}) => {
  const server=await installRollbackReview(page,false,false,true);
  await page.goto('/#/tools/review');await page.getByTestId('review-filter').selectOption('active');
  await page.getByTestId('proposal-revert-rollback-row').click();const dialog=page.getByTestId('proposal-revert-dialog');
  await expect(dialog).toContainText('Delegation roster');
  await expect(dialog.getByTestId('rollback-current-value')).toHaveText('["specialist"]');
  await expect(dialog.getByTestId('rollback-restored-value')).toHaveText('No delegates configured');
  expect(server.posts).toEqual([]);await dialog.getByTestId('proposal-revert-confirm').click();
  await expect.poll(()=>server.posts).toEqual([{...challenge,signature:'synthetic-signature'}]);
  expect(await page.evaluate(()=>(window as unknown as {__rollbackSigns:unknown[]}).__rollbackSigns)).toEqual([['rollback-row','approved',challenge.decisionNonce,challenge.payloadDigest]]);
});

test('R-U06 timing rollback displays both exact dispatch timestamps before the explicit signature',async({page})=>{
 const server=await installRollbackReview(page,false,false,false,true);
 await page.goto('/#/tools/review');await page.getByTestId('review-filter').selectOption('active');await page.getByTestId('proposal-revert-rollback-row').click();const dialog=page.getByTestId('proposal-revert-dialog');
 await expect(dialog).toContainText('Scheduled task · Weekly digest · digest-task');await expect(dialog).toContainText('Scheduled time');
 await expect(dialog.getByTestId('rollback-current-value')).toHaveText(taskReview.currentValue);await expect(dialog.getByTestId('rollback-restored-value')).toHaveText(taskReview.restoredValue);
 await expect(dialog.getByTestId('rollback-current-next-run')).toHaveText(taskReview.currentNextRunAt);await expect(dialog.getByTestId('rollback-restored-next-run')).toHaveText(taskReview.restoredNextRunAt);
 expect(server.posts).toEqual([]);server.replace();await dialog.getByTestId('proposal-revert-confirm').click();await expect.poll(()=>server.posts).toEqual([{...challenge,signature:'synthetic-signature'}]);
 expect(await page.evaluate(()=>(window as unknown as {__rollbackSigns:unknown[]}).__rollbackSigns)).toEqual([['rollback-row','approved',challenge.decisionNonce,challenge.payloadDigest]]);
});
test('R-U07 a stale task review remains a visible refusal without a replacement signature',async({page})=>{
 const server=await installRollbackReview(page,false,false,false,true,true);
 await page.goto('/#/tools/review');await page.getByTestId('review-filter').selectOption('active');await page.getByTestId('proposal-revert-rollback-row').click();await page.getByTestId('proposal-revert-dialog').getByTestId('proposal-revert-confirm').click();
 await expect.poll(()=>server.posts.length).toBe(1);await expect(page.getByText('Proposal cannot be changed in its current state',{exact:true})).toBeVisible();
 expect(await page.evaluate(()=>(window as unknown as {__rollbackSigns:unknown[]}).__rollbackSigns)).toHaveLength(1);
});
