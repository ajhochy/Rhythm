// A different identity signing in after logout never sees the prior user's pending approvals.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test as unverified, type Page, type Response } from '@playwright/test';
import { test, expect, API, ObservedApi, assertResponse, expectOwnedApiErrorLine, localRows, responseFor } from './feature-test';
import { identities, restoreIdentityA, switchIdentity, type Identity } from './helpers/w4-identity-switch';

const title = '[AI GAP:logout-pending-approval-recovery] a different identity signing in after logout never sees the prior user\'s pending approvals, and the prior user gets them back on signing in again @tier:no-model';
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
type WritableDb = { prepare(sql: string): { run(...args: unknown[]): { changes: number }; get(...args: unknown[]): unknown }; close(): void };

/** Open the notifications menu and refresh the approval queue; returns the queue response the UI loaded. */
async function refreshApprovals(page: Page, identity: Identity): Promise<Response> {
  await page.goto('rhythm://app/index.html#/agents');
  await expect(page.locator('#main-content')).toBeVisible();
  const refresh = page.getByRole('menuitem', { name: 'Refresh approvals', exact: true });
  if (!await refresh.isVisible().catch(() => false)) await page.getByTestId('notifications-button').click();
  const pending = responseFor(page, 'GET', '/agent-approvals');
  await refresh.click();
  const response = await pending;
  await assertResponse(response, 'GET', '/agent-approvals', 200);
  expect(new URL(response.url()).origin).toBe(API);
  expect(response.request().headers().authorization === `Bearer ${identity.token}`,
    `the approval queue must load with identity ${identity.name}'s own bearer`).toBe(true);
  return response;
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: the approval queue keeps the previous identity's cards after logout (a stale renderer list or a
  // gateway that reuses the old bearer), the API returns A's session-bound approval to B, or the switch drops it
  // so A never gets it back.
  test.setTimeout(420_000);
  const ids = identities();
  const { A, B, manifest } = ids;
  const nonce = randomUUID();
  const session = { id: randomUUID(), name: `[smoke] w4 approval owner ${nonce}` };
  const action = `[smoke] w4 approval ${nonce}`;
  let approvalId: string | undefined;
  let seeded = false;
  const errors: unknown[] = [];
  try {
    const first = await refreshApprovals(page, A);
    const api = ObservedApi.from(first);
    const now = new Date().toISOString();
    const db = new (requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb)(manifest.dbPath, { fileMustExist: true });
    try {
      expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(session.id)).toBeUndefined();
      db.prepare(`INSERT INTO agent_sessions (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(session.id, 'coding-agent', 'coding-agent', 'closed', manifest.fixtureRoot, session.name, A.userId, 0, 'chat', now, now, now);
      seeded = true;
    } finally { db.close(); }
    // A session-bound card is owner-scoped; a session-less card is deliberately visible to every identity.
    const created = await api.fetch('/agent-approvals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, action, preview: `${action}: harmless owned card; no external operation`,
        consequence: 'No action is performed.' }) });
    expect(created.status).toBe(201);
    const approval = await created.json() as { id: string; status: string; sessionId: string };
    approvalId = approval.id;
    expect(approval).toMatchObject({ status: 'pending', sessionId: session.id });
    const own = await refreshApprovals(page, A);
    expect((await own.json() as Array<{ id: string }>).map(row => row.id)).toContain(approval.id);
    await expect(page.getByTestId(`approval-card-${approval.id}`)).toBeVisible();

    // Anything outside the traced page that still resolves the card's session as B is refused by the owner check.
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${session.id} — AgentSession not found { authUserId: ${B.userId} }`);
    const second = await switchIdentity(packaged, 'B');
    const foreign = await refreshApprovals(second, B);
    expect((await foreign.json() as Array<{ id: string }>).map(row => row.id), 'identity B must never receive A\'s pending approval')
      .not.toContain(approval.id);
    await expect(second.getByTestId(`approval-card-${approval.id}`)).toHaveCount(0);
    await expect(second.getByText(action)).toHaveCount(0);
    expect(localRows('SELECT id,status FROM agent_approvals WHERE id=?', approval.id), 'the switch must not decide or drop A\'s approval')
      .toEqual([{ id: approval.id, status: 'pending' }]);

    const back = await switchIdentity(packaged, 'A');
    const restored = await refreshApprovals(back, A);
    expect((await restored.json() as Array<{ id: string; status: string }>).find(row => row.id === approval.id))
      .toMatchObject({ id: approval.id, status: 'pending' });
    await expect(back.getByTestId(`approval-card-${approval.id}`)).toBeVisible();
  } finally {
    try { await restoreIdentityA(packaged); } catch (error) { errors.push(error); }
    try {
      const db = new (requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb)(manifest.dbPath, { fileMustExist: true });
      try {
        if (approvalId) expect(db.prepare('DELETE FROM agent_approvals WHERE id=? AND action=? AND session_id=?').run(approvalId, action, session.id).changes).toBe(1);
        // A lost POST acknowledgement can still have created the nonce card.
        db.prepare('DELETE FROM agent_approvals WHERE action=? AND session_id=?').run(action, session.id);
        if (seeded) expect(db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=?').run(session.id, session.name, A.userId).changes).toBe(1);
      } finally { db.close(); }
      expect(localRows('SELECT id FROM agent_approvals WHERE action=?', action)).toEqual([]);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'identity approval cleanup failed');
  }
});
