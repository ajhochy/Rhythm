import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test as gap } from '@playwright/test';
import type { Page } from '@playwright/test';
import { test, expect, responseFor, assertResponse, ObservedApi, expectedRevision, ENGINE, localRows,
  expectExpiredOwnedApprovalDenial } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { OwnedPendingApprovalFixture } from './owned-approval-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;

async function observedPendingCards(page: Page, fixture?: OwnedPendingApprovalFixture) {
  const pending = responseFor(page, 'GET', '/agent-approvals');
  await page.goto('rhythm://app/index.html#/agents');
  const initial = await pending;
  await assertResponse(initial, 'GET', '/agent-approvals', 200);
  await page.getByTestId('notifications-button').click();
  if (!fixture) return initial;
  await fixture.bind(initial);
  const owned = await fixture.create(0);
  const refreshed = responseFor(page, 'GET', '/agent-approvals');
  await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).click();
  const response = await refreshed;
  await assertResponse(response, 'GET', '/agent-approvals', 200);
  expect(await response.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: owned.id, action: owned.action, status: 'pending' }),
  ]));
  return response;
}

test('[P0] approvals: signed pending snapshot matches real visible cards @tier:no-model', async ({ page }) => {
  // Catches expired or already-decided cards remaining actionable in the pending queue (#1614).
  const fixture = manifestPath ? new OwnedPendingApprovalFixture(manifestPath, expectedRevision) : undefined;
  try {
    const response = await observedPendingCards(page, fixture);
    const rows = await response.json(); expect(Array.isArray(rows)).toBe(true);
    expect(rows.length, 'UNVERIFIED: visible-card agreement needs a pending card; an empty ordinary queue stays read-only').toBeGreaterThan(0);
    await expect(page.getByTestId('approval-queue-status')).toContainText(`${rows.length} pending`);
    for (const row of rows) {
      expect(row).toMatchObject({ id: expect.any(String), action: expect.any(String), status: 'pending' });
      if (row.expiresAt) expect(Date.parse(row.expiresAt)).toBeGreaterThan(Date.now());
      await expect(page.getByTestId(`approval-card-${row.id}`)).toContainText(row.action);
    }
    const readback = await ObservedApi.from(response).json<Array<{ id: string; status: string }>>('/agent-approvals?status=pending');
    expect(readback.map(row => row.id).sort()).toEqual(rows.map((row: { id: string }) => row.id).sort());
    await page.keyboard.press('Escape');
  } finally { await fixture?.cleanup(); }
});

test('[P0] approvals: failed refresh is visible, retains cards and recovers @tier:no-model', async ({ page }) => {
  // Catches a failed signed read clearing known pending cards and displaying false empty success.
  const fixture = manifestPath ? new OwnedPendingApprovalFixture(manifestPath, expectedRevision) : undefined;
  const fail = async (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: { error: { message: '[smoke] approval service unavailable' } } });
  try {
    const response = await observedPendingCards(page, fixture);
    const rows = await response.json(); const api = ObservedApi.from(response);
    expect(rows.length, 'UNVERIFIED: refresh retention needs a known pending card').toBeGreaterThan(0);
    await page.route('**/agent-approvals?status=pending', fail);
    const failed = responseFor(page, 'GET', '/agent-approvals');
    await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).click();
    await assertResponse(await failed, 'GET', '/agent-approvals', 503);
    await expect(page.getByTestId('approval-queue-error')).toContainText(/unavailable/i);
    for (const row of rows) await expect(page.getByTestId(`approval-card-${row.id}`)).toContainText(row.action);
    expect(await api.json('/agent-approvals?status=pending')).toEqual(rows);
    await page.unroute('**/agent-approvals?status=pending', fail);
    const recovered = responseFor(page, 'GET', '/agent-approvals');
    await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).click();
    await assertResponse(await recovered, 'GET', '/agent-approvals', 200);
    await expect(page.getByTestId('approval-queue-error')).toHaveCount(0);
    await expect(page.getByTestId('approval-queue-status')).toContainText(`${rows.length} pending`);
    await page.keyboard.press('Escape');
  } finally {
    try { await page.unroute('**/agent-approvals?status=pending', fail); }
    finally { await fixture?.cleanup(); }
  }
});


const expiryTitle = '[P0] approvals: one-hour expiry, stale signed denial and history retention @tier:no-model';
const HOUR = 3_600_000;
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
type WritableDb = { prepare(sql: string): { run(...args: unknown[]): { changes: number } }; close(): void };
type SecurityCard = { id: string; sessionId: string; action: string; status: string; securityAction: string;
  payloadDigest: string; taintId: string; decisionNonce: string; expiresAt: string; createdAt: string; lane?: string };

function writeFixtureDb<T>(dbPath: string, write: (db: WritableDb) => T): T {
  const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb;
  const db = new Database(dbPath, { fileMustExist: true });
  try { return write(db); } finally { db.close(); }
}

async function engineMessageIds(sdkSessionId: string, directory: string) {
  const response = await fetch(`${ENGINE}/session/${encodeURIComponent(sdkSessionId)}/message?directory=${encodeURIComponent(directory)}&limit=50`,
    { signal: AbortSignal.timeout(20_000) });
  expect(response.status, 'engine transcript readback').toBe(200);
  return (await response.json() as Array<{ info: { id: string } }>).map(message => message.info.id);
}

if (!manifestPath) {
  gap(expiryTitle, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required to age a pending card'); });
} else {
  test(expiryTitle, async ({ page, sessions }) => {
    // Bug: a security-bound card minted with a TTL other than one hour, a queue that keeps showing a card
    // more than an hour old, a signed Approve that still fires after expiry (live: approved 51 minutes late
    // and the run started), or an expired card vanishing from history instead of staying pending/unconsumed.
    const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
    expect(manifest.syntheticActor.approvalSigner, 'native private approval signer required').toBeDefined();
    const authority = new OwnedPendingApprovalFixture(manifestPath, expectedRevision);
    const taintSource = `${authority.prefix} taint`;
    const sideEffectTitle = `${authority.prefix} side effect`;
    let card: SecurityCard | undefined;
    let sessionId: string | undefined;
    try {
      await sessions.open();
      const session = await sessions.create(' expiry');
      sessionId = session.id;
      const sdkSessionId = String(session.sdkSessionId), cwd = String(session.cwd);
      expect(session.sdkSessionId, 'security binding requires the real engine session identity').toEqual(expect.any(String));
      // Owner-scoped approval reads/decisions show a session-bound card only to that session's owner.
      expect(localRows('SELECT owner_user_id FROM agent_sessions WHERE id=?', sessionId)).toEqual([{ owner_user_id: manifest.ownerUserId }]);

      const pending = responseFor(page, 'GET', '/agent-approvals');
      await page.goto('rhythm://app/index.html#/agents');
      await page.reload();
      await authority.bind(await pending);
      await page.getByTestId('notifications-button').click();

      // An external-content read arms the gate; its trusted-call route is engine-signed, so seed the same row it writes.
      const context = { sdkSessionId, turnId: `turn-${randomUUID()}`, agentName: 'coding-agent', toolCallId: `call-${randomUUID()}` };
      expect(localRows('SELECT session_id FROM agent_external_taint_state WHERE session_id=?', sessionId)).toEqual([]);
      writeFixtureDb(manifest.dbPath, db => expect(db.prepare(`INSERT INTO agent_external_taint_state
        (session_id, sdk_session_id, taint_id, latest_event_id, tainted_turn_id, tainted_agent, source, updated_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(sessionId, sdkSessionId, randomUUID(), randomUUID(), context.turnId,
        context.agentName, taintSource, new Date().toISOString()).changes).toBe(1));

      const before = Date.now();
      const created = await authority.api!.fetch('/agent-approvals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        // Same shape as rhythm_request_approval: a caller-written description, replaced server-side by the bound label.
        body: JSON.stringify({ action: `${authority.prefix} create task`,
          security: { context, action: 'task.create', payload: { title: sideEffectTitle } },
          consequence: 'Creates one disposable task.' }) });
      const after = Date.now();
      expect(created.status).toBe(201);
      card = await created.json() as SecurityCard;
      expect(card).toMatchObject({ id: expect.any(String), sessionId, action: 'Authorize task.create', status: 'pending',
        securityAction: 'task.create', payloadDigest: expect.any(String), decisionNonce: expect.any(String) });
      // Regression caught: TTL drift — the server must mint exactly one hour from creation.
      expect(Date.parse(card.expiresAt) - HOUR).toBeGreaterThanOrEqual(before - 1_000);
      expect(Date.parse(card.expiresAt) - HOUR).toBeLessThanOrEqual(after + 1_000);
      expect(Math.abs(Date.parse(card.expiresAt) - Date.parse(card.createdAt) - HOUR)).toBeLessThan(2_000);
      const { id, action, decisionNonce } = card;

      // Expiry is computed on read and on decide from expires_at (no sweeper), so aging the row is elapsed time.
      let aged = card;
      const age = (ms: number) => writeFixtureDb(manifest.dbPath, db => {
        const next = { createdAt: new Date(Date.parse(aged.createdAt) - ms).toISOString(),
          expiresAt: new Date(Date.parse(aged.expiresAt) - ms).toISOString() };
        expect(db.prepare(`UPDATE agent_approvals SET created_at=?, expires_at=? WHERE id=? AND session_id=? AND action=?
          AND decision_nonce=? AND status='pending' AND created_at=? AND expires_at=?`).run(next.createdAt, next.expiresAt,
          id, sessionId, action, decisionNonce, aged.createdAt, aged.expiresAt).changes).toBe(1);
        aged = { ...aged, ...next };
      });
      const refresh = async () => {
        const response = responseFor(page, 'GET', '/agent-approvals');
        await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).click();
        await assertResponse(await response, 'GET', '/agent-approvals', 200);
        return await (await response).json() as SecurityCard[];
      };

      // Regression caught: a shorter read-side window (e.g. the relay's 10-minute default) hiding a 59-minute-old card.
      age(59 * 60_000);
      expect(await refresh()).toEqual(expect.arrayContaining([expect.objectContaining({ id, status: 'pending' })]));
      const visible = page.getByTestId(`approval-card-${id}`);
      await expect(visible).toContainText(action);

      const engineBefore = await engineMessageIds(sdkSessionId, cwd);
      const transcriptBefore = localRows('SELECT id FROM agent_session_messages WHERE session_id=?', sessionId);
      age(2 * 60_000); // now 61 minutes old, 1 minute past expiry
      expect(Date.now() - Date.parse(aged.createdAt)).toBeGreaterThan(HOUR);
      expectExpiredOwnedApprovalDenial(id, action, decisionNonce);
      const decision = responseFor(page, 'PATCH', `/agent-approvals/${id}`);
      await visible.getByRole('menuitem', { name: 'Approve', exact: true }).click();
      const denied = await decision;
      await assertResponse(denied, 'PATCH', `/agent-approvals/${id}`, 403);
      expect(denied.request().postDataJSON()).toMatchObject({ status: 'approved', signature: expect.any(String) });
      await expect(page.getByTestId('approval-queue-error')).toContainText('This approval expired; ask for a new proposal');

      const reloaded = responseFor(page, 'GET', '/agent-approvals');
      await page.reload();
      const queue = await reloaded;
      await assertResponse(queue, 'GET', '/agent-approvals', 200);
      expect((await queue.json() as SecurityCard[]).some(row => row.id === id)).toBe(false);
      await page.getByTestId('notifications-button').click();
      await expect(page.getByTestId('approval-queue-status')).toBeVisible();
      await expect(page.getByTestId(`approval-card-${id}`)).toHaveCount(0);
      const history = await ObservedApi.from(queue).json<SecurityCard[]>('/agent-approvals?status=all');
      expect(history.filter(row => row.id === id)).toEqual([expect.objectContaining({ id, sessionId, action, status: 'pending',
        decisionNonce, securityAction: 'task.create', expiresAt: aged.expiresAt, lane: 'hardline' })]);

      // Regression caught: an expired approval consumed, queued for continuation, or acting on the bound payload.
      expect(localRows(`SELECT status,actor,decided_at,consumed_at,continuation_state,decision_nonce
        FROM agent_approvals WHERE id=?`, id)).toEqual([{ status: 'pending', actor: null, decided_at: null, consumed_at: null,
        continuation_state: null, decision_nonce: decisionNonce }]);
      expect(localRows('SELECT id FROM tasks WHERE title=?', sideEffectTitle)).toEqual([]);
      expect(localRows('SELECT id FROM agent_session_messages WHERE session_id=?', sessionId)).toEqual(transcriptBefore);
      expect(await engineMessageIds(sdkSessionId, cwd)).toEqual(engineBefore);
      await page.keyboard.press('Escape');
    } finally {
      try {
        if (sessionId) writeFixtureDb(manifest.dbPath, db => {
          if (card) {
            expect(localRows('SELECT session_id,action,payload_digest FROM agent_approvals WHERE id=?', card.id),
              'refuse foreign approval cleanup').toEqual([{ session_id: sessionId, action: card.action, payload_digest: card.payloadDigest }]);
            expect(db.prepare('DELETE FROM agent_approvals WHERE id=? AND session_id=? AND payload_digest=?')
              .run(card.id, sessionId, card.payloadDigest).changes).toBe(1);
          }
          db.prepare('DELETE FROM agent_external_taint_state WHERE session_id=? AND source=?').run(sessionId, taintSource);
          expect(localRows('SELECT session_id FROM agent_external_taint_state WHERE session_id=?', sessionId)).toEqual([]);
        });
      } finally { await authority.cleanup(); }
    }
  });
}
