import { expect, test, type Page } from '@playwright/test';
const first = { proposalRevision: 1, decisionNonce: `org_1_${'c'.repeat(32)}`, payloadDigest: 'c'.repeat(64) };
const second = { proposalRevision: 0, decisionNonce: `org_0_${'d'.repeat(32)}`, payloadDigest: 'd'.repeat(64) };
const body = 'Follow this exact <procedure>.\nKeep the last spaces.  \n';
const bodyReview = { kind: 'exact-body-review-v1', contentState: 'complete', action: 'create-skill', implicitProfileGrant: false,
  targets: [{ role: 'skill', title: 'missing-procedure', before: { body: null, storedBody: null, description: null, status: 'not-created', managedFile: 'absent' },
    after: { body, storedBody: body, description: 'Created by workflow-prompt-fix (missing-skill diagnosis)', status: 'active', managedFile: 'present' } }] };
const access = { kind: 'created-skill-access-v1', proposalRevision: 3, skillName: 'missing-procedure', profileId: 'profile-for-new-skill', profileLabel: 'Operations profile', access: 'review-available', catalog: 'pending' };
const grant = { id: 'grant-row', title: 'Allow Operations profile to use missing-procedure', kind: 'broaden-scope', status: 'proposed', revision: 0, humanApprovalConditionalChallenge: null, risk: 'high', ownerUserId: 1,
  targetRef: 'agent_config:profile-for-new-skill', changeJson: JSON.stringify({ agentConfigId: 'profile-for-new-skill', field: 'allowedSkillsJson', add: ['missing-procedure'] }), humanApprovalChallenge: second };
type Mode = 'journey' | 'stale' | 'already-authorized' | 'no-profile' | 'invalid';
async function install(page: Page, mode: Mode) {
  let created: Record<string, unknown> = { id: 'create-row', title: 'Create missing procedure', kind: 'workflow-prompt-fix', status: 'proposed', revision: 1, risk: 'high', ownerUserId: 1,
    bodyReview: mode === 'invalid' ? { kind: 'exact-body-review-v1', contentState: 'expansion-required', action: 'create-skill' } : bodyReview, humanApprovalChallenge: first };
  if (mode === 'already-authorized' || mode === 'no-profile') created = { ...created, status: 'applied', revision: 3, humanApprovalChallenge: null,
    createdSkillAccessReview: { ...access, access: mode, ...(mode === 'no-profile' ? { profileId: null, profileLabel: null } : {}) }, ordinarySkillCreationState: 'pending' };
  const writes: Array<{ path: string; body: unknown }> = []; let prepared = false, granted = false;
  let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
  await page.addInitScript(() => {
    const w = window as unknown as { rhythmShell: unknown; __creationSigns: unknown[]; __creationCapabilities: number };
    w.__creationSigns = []; w.__creationCapabilities = 0;
    w.rhythmShell = { humanApproval: { capability: async () => { w.__creationCapabilities++; return 'synthetic-created-skill-capability'; },
      signDecision: async (...args: unknown[]) => { w.__creationSigns.push(args); return { capability: 'synthetic-created-skill-capability', signature: 'synthetic-created-skill-signature' }; } } };
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route(/https?:\/\/(127\.0\.0\.1:(4098|4097)|api\.vcrcapps\.com)\/.*/, async route => {
    const req = route.request(), url = new URL(req.url()); let result: unknown = [], status = 200;
    if (url.pathname === '/auth/me') result = { user: { id: 1, name: 'Human fixture reviewer', email: 'creation@fixture.invalid', role: 'user' } };
    if (url.pathname === '/health' || url.pathname === '/global/health') result = { healthy: true };
    if (url.pathname === '/agent-org-proposals/evaluations/settings') result = { tokenLimit: 100000, candidateCount: 2, lookbackDays: 7 };
    if (url.pathname === '/agent-org-proposals/evaluations') result = { jobs: [] };
    if (url.pathname === '/agent-org-proposals') {
      const filter = url.searchParams.get('status'); result = [created, ...(prepared ? [{ ...grant, status: granted ? 'measuring' : 'proposed' }] : [])].filter(row => row.status === filter);
    }
    if (req.method() === 'POST') {
      writes.push({ path: url.pathname, body: req.postDataJSON() });
      if (url.pathname === '/agent-org-proposals/create-row/approve') {
        created = { ...created, status: 'applied', revision: 3, humanApprovalChallenge: null, createdSkillAccessReview: access, ordinarySkillCreationState: 'pending' }; result = created;
      } else if (url.pathname === '/agent-org-proposals/create-row/prepare-created-skill-grant') {
        if (mode === 'stale') { status = 409; result = { error: 'Creation changed' }; }
        else { await wait; prepared = true; result = { kind: 'prepared', proposal: grant }; }
      } else if (url.pathname === '/agent-org-proposals/grant-row/approve') {
        granted = true; result = { ...grant, status: 'measuring' };
      } else { status = 404; result = { error: 'Unexpected target write' }; }
    }
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
  });
  return { writes, release, granted: () => granted, signs: () => page.evaluate(() => (window as unknown as { __creationSigns: unknown[] }).__creationSigns) };
}
async function approveCreation(page: Page) {
  await page.getByTestId('proposal-approve-create-row').click(); const dialog = page.getByTestId('proposal-confirm-dialog');
  await expect(dialog.getByRole('heading', { name: 'Create skill', exact: true })).toBeVisible();
  expect(await dialog.getByTestId('body-skill-after').textContent()).toBe(body);
  await expect(dialog).toContainText('No agent profile receives a skill grant');
  await dialog.getByTestId('proposal-confirm').click();
  await expect(page.getByTestId('created-skill-access-review')).toBeVisible();
}
test('OC-U01 creation and profile access require two visible separate held decisions, preparation never signs or grants', async ({ page }) => {
  const server = await install(page, 'journey');
  try {
  await page.goto('/#/tools/review');
  await approveCreation(page); expect(await server.signs()).toEqual([['create-row', 'approved', first.decisionNonce, first.payloadDigest]]);
  await expect(page.getByTestId('review-filter')).toHaveValue('applied'); await expect(page.getByTestId('created-skill-access-state')).toContainText('Availability is still being checked');
  await expect(page.getByTestId('proposal-revert-create-row')).toHaveCount(0); expect(server.granted()).toBe(false);
  const capabilitiesBeforePreparation = await page.evaluate(() => (window as unknown as { __creationCapabilities: number }).__creationCapabilities);
  const prepare = page.getByTestId('prepare-created-skill-access');
  await prepare.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect.poll(() => server.writes.filter(row => row.path.endsWith('/prepare-created-skill-grant'))).toEqual([{ path: '/agent-org-proposals/create-row/prepare-created-skill-grant', body: { proposalRevision: 3 } }]);
  await expect(prepare).toBeDisabled(); expect((await server.signs()).length).toBe(1); expect(server.granted()).toBe(false);
  expect(await page.evaluate(() => (window as unknown as { __creationCapabilities: number }).__creationCapabilities)).toBe(capabilitiesBeforePreparation + 1);
  server.release(); await page.getByTestId('proposal-approve-grant-row').click(); const dialog = page.getByTestId('proposal-confirm-dialog');
  expect(await dialog.getByTestId('proposal-change-raw').textContent()).toBe(grant.changeJson);
  expect((await server.signs()).length).toBe(1); expect(server.granted()).toBe(false);
  await dialog.getByTestId('proposal-confirm').click();
  await expect.poll(() => server.granted()).toBe(true);
  expect(await server.signs()).toEqual([['create-row', 'approved', first.decisionNonce, first.payloadDigest], ['grant-row', 'approved', second.decisionNonce, second.payloadDigest]]);
  expect(server.writes).toEqual([{ path: '/agent-org-proposals/create-row/approve', body: { ...first, signature: 'synthetic-created-skill-signature' } },
    { path: '/agent-org-proposals/create-row/prepare-created-skill-grant', body: { proposalRevision: 3 } },
    { path: '/agent-org-proposals/grant-row/approve', body: { ...second, signature: 'synthetic-created-skill-signature' } }]);
  } finally { server.release(); }
});
test('OC-U02 stale creation access preparation stays visible without a hidden retry or second signature', async ({ page }) => {
  const server = await install(page, 'stale'); await page.goto('/#/tools/review'); await approveCreation(page);
  await page.getByTestId('prepare-created-skill-access').click(); await expect(page.getByTestId('review-action-error')).toContainText('Proposal cannot be changed in its current state');
  expect(server.writes.filter(row => row.path.endsWith('/prepare-created-skill-grant'))).toHaveLength(1);
  expect((await server.signs()).length).toBe(1); expect(server.granted()).toBe(false);
  await expect(page.getByTestId('proposal-approve-grant-row')).toHaveCount(0); await expect(page.getByTestId('prepare-created-skill-access')).toBeEnabled();
});
for (const mode of ['already-authorized', 'no-profile'] as const) test(`OC-U03 ${mode} creates no redundant access review or signature`, async ({ page }) => {
  const server = await install(page, mode); await page.goto('/#/tools/review'); await page.getByTestId('review-filter').selectOption('applied');
  await expect(page.getByTestId('created-skill-access-review')).toContainText(mode === 'already-authorized' ? 'already has permission' : 'No profile access change is needed');
  await expect(page.getByTestId('prepare-created-skill-access')).toHaveCount(0); await expect(page.getByTestId('proposal-approve-create-row')).toHaveCount(0);
  expect(server.writes).toEqual([]); expect(await server.signs()).toEqual([]);
});
test('OC-U04 expanded creation text cannot open approval or skip ahead to profile access', async ({ page }) => {
  const server = await install(page, 'invalid'); await page.goto('/#/tools/review'); await expect(page.getByTestId('body-review-unavailable')).toContainText('Approval is unavailable');
  await expect(page.getByTestId('proposal-approve-create-row')).toBeDisabled(); await expect(page.getByTestId('prepare-created-skill-access')).toHaveCount(0);
  expect(server.writes).toEqual([]); expect(await server.signs()).toEqual([]);
});
