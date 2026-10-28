// W4 Hermes companions: the durable Hermes notification inbox (HERMES-03), memory-store isolation between owner Hermes
// homes (HERMES-04) and an unwritable update store (HERMES-05), against the real packaged API and embedded Hermes child.
// Not covered here (product boundaries, reported):
// - HERMES-03 an approval decided inside the embedded Hermes child, and a notification shown once in that host (and
//   its API-unavailable edge): neither the bundled hermes-backend nor hermes-desktop reads /hermes-notify, and the
//   qualification actor's Hermes is launched with no Rhythm bridge capability (main.mjs credentialHostOptions returns
//   backendEnv: async () => ({})), so no Rhythm approval or notification can reach that child. The inbox below is the
//   server half that such a host would consume.
// - HERMES-04 outbound secret redaction and a positive consent grant: getAccountsMain() returns undefined for the
//   qualification actor by design, so the credential broker and the memory-consent grant never run in a fixture.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertResponse, expect, expectedRevision, expectOwnedApiErrorLine, localRows, responseFor, test as base } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { hermesFailureDiagnostics } from './helpers/hermes-failure-diagnostics';
import {
  assertAbsent, companionFixture, hermesDesktop, hermesGuests, hermesHistoryIds, treeHash, waitForHermesUsable,
} from './helpers/w2-companions-fixture';
import { manifestPathOrNull, privateActor, sha256, shortNonce, withFixtureDb } from './helpers/w2-schedules-fixture';
import { OwnedPendingApprovalFixture } from './owned-approval-fixture';

// Declared last so it tears down first, while the app is still running.
const test = base.extend<{ hermesFailureDiagnostics: void }>({ hermesFailureDiagnostics });

type Wire = { version: number; eventId: string; cursor: number; sessionId: string; hermesSessionId: string; workflowId: string;
  kind: string; text: string; referenceId: string | null; state: string };

test('[AI GAP:HERMES-03] the durable Hermes notification inbox binds one owned session once, refuses a rebind and a foreign or stale origin, projects the owner\'s pending card exactly once through its Rhythm decision, and an event ACKed visible is never delivered again @tier:no-model', async ({ page }) => {
  // Bug: a repeated bind or repeated read appends a second "linked"/"needs approval" notification; a bound origin can be
  // rebound to another Hermes conversation or workflow; another owner's session can be bound, or an origin whose session
  // is no longer the actor's is still delivered or ACKable; a visible event is re-delivered; or deleting the session
  // leaves its notifications deliverable.
  test.setTimeout(180_000);
  const { manifest, api } = await privateActor();
  const owner = manifest.ownerUserId;
  const tables = localRows("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('hermes_notify_origins','hermes_notify_events') ORDER BY name");
  if (tables.length !== 2) throw new Error('UNVERIFIED: the packaged API did not initialize the Hermes notification inbox — requires agent execution enabled on a SQLite local API.');
  const nonce = shortNonce();
  const own = { id: `smoke-hn-${nonce}`, name: `[smoke] w4 hermes notify ${nonce}` };
  const foreign = { id: `smoke-hn-foreign-${nonce}`, name: `[smoke] w4 hermes notify foreign ${nonce}` };
  // A nonce-derived negative key never collides with a real user (w2-sessions-seeded idiom).
  const foreignUser = { id: -1 - Number.parseInt(nonce.slice(0, 8), 16), name: `[smoke] w4 hermes notify owner ${nonce}`, email: `w4-hermes-notify-${nonce}@example.invalid` };
  const hermesSessionId = `smoke-hermes-${nonce}`;
  const workflowId = `smoke-wf-${nonce}`;
  const staleEventId = randomUUID();
  const authority = new OwnedPendingApprovalFixture(manifestPathOrNull()!, expectedRevision);
  const post = (route: string, body: unknown) => api.fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const bind = (sessionId: string, hermes = hermesSessionId, workflow = workflowId) => post('/hermes-notify/origins', { sessionId, hermesSessionId: hermes, workflowId: workflow });
  const ack = (eventId: string, state: 'accepted' | 'visible') => post('/hermes-notify/ack', { eventId, state });
  /** Every undelivered event this nonce owns, read through the real cursor paging. */
  const inbox = async () => {
    const events: Wire[] = [];
    let after = 0;
    for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
      const body = await api.json<{ version: number; events: Wire[] }>(`/hermes-notify/events?after=${after}`);
      expect(body.version).toBe(1);
      events.push(...body.events);
      if (body.events.length < 100) break;
      after = body.events.at(-1)!.cursor;
    }
    return events.filter(event => [own.id, foreign.id].includes(event.sessionId));
  };
  const expectError = async (response: Response, status: number, code: string, message: string) => {
    expect(response.status, `${code}: ${message}`).toBe(status);
    expect(await response.json()).toEqual({ error: { code, message } });
  };
  const errorLine = (code: string, route: string, message: string) => expectOwnedApiErrorLine(`[api_server] [ERROR] Handled ${code} POST ${route} — ${message} { authUserId: ${owner} }`);
  let cardId: string | undefined;
  let seeded = false;
  try {
    expect(await api.json('/hermes-notify/identity'), 'the inbox must resolve the signed-in owner').toEqual({ version: 1, ownerUserId: owner });
    withFixtureDb(manifest, db => db.transaction(() => {
      for (const id of [own.id, foreign.id]) expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(id)).toBeUndefined();
      expect(db.prepare('SELECT id FROM users WHERE id=?').get(foreignUser.id)).toBeUndefined();
      seeded = true;
      db.prepare('INSERT INTO users (id,name,email) VALUES (?,?,?)').run(foreignUser.id, foreignUser.name, foreignUser.email);
      const now = new Date().toISOString();
      const session = db.prepare(`INSERT INTO agent_sessions
        (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,provider_id,model_id,model_mode,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      session.run(own.id, 'coding-agent', 'coding-agent', 'closed', manifest.fixtureRoot, own.name, owner, 0, 'chat', null, null, 'fixed', now, now, now);
      session.run(foreign.id, 'coding-agent', 'coding-agent', 'closed', manifest.fixtureRoot, foreign.name, foreignUser.id, 0, 'chat', null, null, 'fixed', now, now, now);
      // A stale origin: bound for this actor while the session was its own; the session now belongs to another owner.
      db.prepare('INSERT INTO hermes_notify_origins(session_id,owner_user_id,hermes_session_id,workflow_id) VALUES (?,?,?,?)')
        .run(foreign.id, owner, `smoke-hermes-stale-${nonce}`, `smoke-wf-stale-${nonce}`);
      db.prepare('INSERT INTO hermes_notify_events(event_id,session_id,source_key,kind,text,reference_id) VALUES (?,?,?,?,?,NULL)')
        .run(staleEventId, foreign.id, sha256(`w4-stale:${nonce}`), 'progress', 'Rhythm session updated.');
    })());

    // Bind once: one durable origin and exactly one "linked" notification addressed to the bound Hermes conversation.
    const first = await bind(own.id);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ version: 1 });
    expect(localRows('SELECT session_id,owner_user_id,hermes_session_id,workflow_id FROM hermes_notify_origins WHERE session_id=?', own.id))
      .toEqual([{ session_id: own.id, owner_user_id: owner, hermes_session_id: hermesSessionId, workflow_id: workflowId }]);
    const linked = await inbox();
    expect(linked, 'one linked notification, and never the stale origin\'s event').toEqual([expect.objectContaining({ version: 1, sessionId: own.id,
      hermesSessionId, workflowId, kind: 'progress', text: 'Rhythm session linked.', referenceId: null, state: 'pending' })]);
    const linkedEvent = linked[0];

    // Duplicate bind: accepted idempotently, no second notification.
    const again = await bind(own.id);
    expect(again.status).toBe(201);
    expect(await inbox(), 'a repeated bind must not duplicate the notification').toEqual(linked);

    // Rebind to another Hermes conversation or workflow: immutable.
    errorLine('CONFLICT', '/hermes-notify/origins', 'Origin is immutable');
    await expectError(await bind(own.id, `smoke-hermes-other-${nonce}`), 409, 'CONFLICT', 'Origin is immutable');
    errorLine('CONFLICT', '/hermes-notify/origins', 'Origin is immutable');
    await expectError(await bind(own.id, hermesSessionId, `smoke-wf-other-${nonce}`), 409, 'CONFLICT', 'Origin is immutable');

    // Wrong owner: another owner's session is refused exactly like a missing one, and the stale origin's event cannot be ACKed.
    errorLine('NOT_FOUND', '/hermes-notify/origins', 'AgentSession not found');
    await expectError(await bind(foreign.id), 404, 'NOT_FOUND', 'AgentSession not found');
    errorLine('NOT_FOUND', '/hermes-notify/origins', 'AgentSession not found');
    await expectError(await bind(`smoke-hn-missing-${nonce}`), 404, 'NOT_FOUND', 'AgentSession not found');
    errorLine('NOT_FOUND', '/hermes-notify/ack', 'Notification not found');
    await expectError(await ack(staleEventId, 'visible'), 404, 'NOT_FOUND', 'Notification not found');
    expect(localRows('SELECT state FROM hermes_notify_events WHERE event_id=?', staleEventId), 'a refused ACK must not change the stale event').toEqual([{ state: 'pending' }]);
    expect(localRows('SELECT session_id,owner_user_id,hermes_session_id,workflow_id FROM hermes_notify_origins WHERE session_id IN (?,?) ORDER BY session_id', own.id, foreign.id))
      .toEqual([
        { session_id: own.id, owner_user_id: owner, hermes_session_id: hermesSessionId, workflow_id: workflowId },
        { session_id: foreign.id, owner_user_id: owner, hermes_session_id: `smoke-hermes-stale-${nonce}`, workflow_id: `smoke-wf-stale-${nonce}` },
      ]);

    // A pending card on the bound session is projected once, then decided by its owner in Rhythm's real approval queue.
    const pendingApprovals = responseFor(page, 'GET', '/agent-approvals');
    await page.goto('rhythm://app/index.html#/agents');
    await page.reload();
    await authority.bind(await pendingApprovals);
    const action = `${own.name} card`;
    const created = await authority.api!.fetch('/agent-approvals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: own.id, agentConfigId: 'coding-agent', action, preview: `${action}: harmless owned card; no external operation`,
        consequence: 'No action is performed.' }) });
    expect(created.status).toBe(201);
    const card = await created.json() as { id: string; status: string; sessionId: string | null; decisionNonce?: string | null };
    cardId = card.id;
    expect(card).toMatchObject({ status: 'pending', sessionId: own.id, decisionNonce: expect.any(String) });
    const approvalEvent = { version: 1, sessionId: own.id, hermesSessionId, workflowId, kind: 'approval-request',
      text: 'Rhythm session needs approval. Open the Rhythm card.', referenceId: card.id, state: 'pending' };
    await expect.poll(async () => (await inbox()).filter(event => event.kind === 'approval-request'), { timeout: 20_000,
      message: 'the owner\'s pending card must reach the bound Hermes inbox' }).toEqual([expect.objectContaining(approvalEvent)]);
    for (let read = 0; read < 3; read += 1) {
      expect((await inbox()).filter(event => event.kind === 'approval-request'), 'repeated reads must not duplicate the card notification')
        .toEqual([expect.objectContaining(approvalEvent)]);
    }
    expect(localRows("SELECT COUNT(*) AS n FROM hermes_notify_events WHERE session_id=? AND kind='approval-request'", own.id)).toEqual([{ n: 1 }]);

    if (!await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).isVisible().catch(() => false))
      await page.getByTestId('notifications-button').click();
    const refreshed = responseFor(page, 'GET', '/agent-approvals');
    await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).click();
    await assertResponse(await refreshed, 'GET', '/agent-approvals', 200);
    const visibleCard = page.getByTestId(`approval-card-${card.id}`);
    await expect(visibleCard).toBeVisible();
    const decision = responseFor(page, 'PATCH', `/agent-approvals/${card.id}`);
    await visibleCard.getByRole('menuitem', { name: 'Reject', exact: true }).click();
    await assertResponse(await decision, 'PATCH', `/agent-approvals/${card.id}`, 200);
    await expect(visibleCard).toBeHidden();
    expect(localRows('SELECT status,actor FROM agent_approvals WHERE id=?', card.id)).toEqual([{ status: 'rejected', actor: `user:${owner}` }]);
    const afterDecision = await inbox();
    expect(afterDecision.filter(event => event.kind === 'approval-request'), 'a decision must not publish the card again')
      .toEqual([expect.objectContaining(approvalEvent)]);
    expect(afterDecision.map(event => event.kind).sort()).toEqual(['approval-request', 'progress']);
    const approvalEventId = afterDecision.find(event => event.kind === 'approval-request')!.eventId;

    // Shown once: accepted stays deliverable, visible never comes back, and a late "accepted" cannot resurrect it.
    expect(await (await ack(linkedEvent.eventId, 'visible')).json()).toEqual({ version: 1, state: 'visible' });
    expect((await inbox()).map(event => event.eventId), 'a visible event must not be delivered again').toEqual([approvalEventId]);
    expect(await (await ack(approvalEventId, 'accepted')).json()).toEqual({ version: 1, state: 'accepted' });
    expect(await inbox()).toEqual([expect.objectContaining({ ...approvalEvent, eventId: approvalEventId, state: 'accepted' })]);
    expect(await (await ack(approvalEventId, 'visible')).json()).toEqual({ version: 1, state: 'visible' });
    expect(await (await ack(approvalEventId, 'accepted')).json()).toEqual({ version: 1, state: 'accepted' });
    expect(await inbox(), 'every event was shown once; the stale origin\'s event never was').toEqual([]);
    expect(localRows('SELECT state FROM hermes_notify_events WHERE session_id=? ORDER BY cursor', own.id)).toEqual([{ state: 'visible' }, { state: 'visible' }]);

    // Stale origin by deletion: hard-deleting the session removes its origin and its events, which are then unACKable.
    expect(withFixtureDb(manifest, db => db.prepare('DELETE FROM agent_approvals WHERE id=? AND session_id=? AND action=?').run(card.id, own.id, action).changes)).toBe(1);
    cardId = undefined;
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    for (const route of [`/agent-sessions/${own.id}`, `/agent-sessions/${own.id}/messages?limit=200`])
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET ${route} — AgentSession not found { authUserId: ${owner} }`);
    expect((await api.fetch(`/agent-sessions/${own.id}/hard`, { method: 'DELETE' })).status).toBe(204);
    expect(localRows('SELECT session_id FROM hermes_notify_origins WHERE session_id=?', own.id)).toEqual([]);
    expect(localRows('SELECT event_id FROM hermes_notify_events WHERE session_id=?', own.id)).toEqual([]);
    errorLine('NOT_FOUND', '/hermes-notify/ack', 'Notification not found');
    await expectError(await ack(approvalEventId, 'visible'), 404, 'NOT_FOUND', 'Notification not found');
    errorLine('NOT_FOUND', '/hermes-notify/origins', 'AgentSession not found');
    await expectError(await bind(own.id), 404, 'NOT_FOUND', 'AgentSession not found');
    expect(await inbox()).toEqual([]);
  } finally {
    withFixtureDb(manifest, db => db.transaction(() => {
      if (cardId) db.prepare('DELETE FROM agent_approvals WHERE id=? AND session_id=? AND action=?').run(cardId, own.id, `${own.name} card`);
      if (!seeded) return;
      // Children first, so cleanup never depends on the API connection's ON DELETE CASCADE.
      for (const session of [own, foreign]) {
        if (!db.prepare('SELECT id FROM agent_sessions WHERE id=? AND name=?').get(session.id, session.name)
          && db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(session.id)) throw new Error(`refusing to clean a session not created by this test: ${session.id}`);
        db.prepare('DELETE FROM hermes_notify_events WHERE session_id=?').run(session.id);
        db.prepare('DELETE FROM hermes_notify_origins WHERE session_id=?').run(session.id);
        db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=?').run(session.id, session.name);
      }
      db.prepare('DELETE FROM users WHERE id=? AND email=?').run(foreignUser.id, foreignUser.email);
    })());
    await authority.cleanup();
  }
});

test('[AI GAP:HERMES-04] the embedded Hermes counts and resets only its owner\'s memory store: a sibling owner\'s MEMORY.md and USER.md are never read and stay byte-identical through a reset @tier:no-model', async ({ page }) => {
  // Bug: the child is launched with a Hermes home other than its owner's (a shared, default or sibling home), so its
  // memory status reports another owner's store, or its memory reset deletes another owner's memories.
  const fixture = companionFixture('Hermes memory-store privacy');
  const ownerDir = path.join(fixture.fixtureRoot, 'hermes-home', 'memories');
  const foreignHome = path.join(fixture.fixtureRoot, 'hermes-foreign-home');
  if (!existsSync(foreignHome)) throw new Error('UNVERIFIED: the fixture has no sibling owner Hermes home — requires a qualification fixture built with the bundled Hermes backend (hermes-foreign-home).');
  const foreignDir = path.join(foreignHome, 'memories');
  const nonce = randomUUID();
  const files = {
    ownMemory: [path.join(ownerDir, 'MEMORY.md'), `- [smoke] owner memory ${nonce}\n`],
    foreignMemory: [path.join(foreignDir, 'MEMORY.md'), `- [smoke] sibling owner memory ${nonce} ${'x'.repeat(400)}\n`],
    foreignUser: [path.join(foreignDir, 'USER.md'), `- [smoke] sibling owner profile ${nonce} ${'y'.repeat(200)}\n`],
  } as const;
  for (const file of [...Object.values(files).map(([file]) => file), path.join(ownerDir, 'USER.md')]) await assertAbsent(file);
  const createdDirs: string[] = [];
  const written: string[] = [];
  const memory = (desktop: Page) => desktop.evaluate(() => (window as any).hermesDesktop.api({ path: '/api/memory' })) as Promise<{ builtin_files?: unknown }>;
  try {
    for (const dir of [ownerDir, foreignDir]) if (!existsSync(dir)) { await mkdir(dir, { mode: 0o700 }); createdDirs.push(dir); }
    for (const [file, body] of Object.values(files)) { await writeFile(file, body, { mode: 0o600, flag: 'wx' }); written.push(file); }
    const foreignBefore = await treeHash(foreignDir);

    const desktop = await hermesDesktop(page);
    await waitForHermesUsable(desktop);
    expect((await memory(desktop)).builtin_files, 'the child must count exactly its owner\'s store, never the sibling owner\'s')
      .toEqual({ memory: Buffer.byteLength(files.ownMemory[1]), user: 0 });
    const reset = await desktop.evaluate(() => (window as any).hermesDesktop.api({ path: '/api/memory/reset', method: 'POST', body: { target: 'all' } }));
    expect(reset, 'the reset must delete only the owner\'s own MEMORY.md').toEqual({ ok: true, deleted: ['MEMORY.md'] });
    expect(existsSync(files.ownMemory[0])).toBe(false);
    expect(await treeHash(foreignDir), 'a reset in the owner\'s Hermes must leave the sibling owner\'s memories byte-identical').toBe(foreignBefore);
    expect((await memory(desktop)).builtin_files).toEqual({ memory: 0, user: 0 });
  } finally {
    for (const file of written) await rm(file, { force: true });
    // Only directories this test created, and only while empty (the backend may have added its own files).
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => undefined);
  }
});

test('[AI GAP:HERMES-05] an unwritable Hermes update store is shown as unavailable while the bundled Desktop opens and stays usable, and the refused ledger is left untouched @tier:no-model', async ({ page }) => {
  // Bug: a ledger write refused at launch (read-only or immutable update store) throws out of the attach, so Hermes cannot
  // open at all ("Hermes Desktop could not open"), or the bundled copy runs with no statement that the store is unavailable.
  const fixture = companionFixture('Hermes update store unavailable');
  const version = `99.1.${Date.now() % 100_000}-qualification`;
  const ledgerPath = path.join(fixture.userDataPath, 'hermes-desktop-updates.json');
  await assertAbsent(path.join(fixture.userDataPath, 'hermes-desktop-versions', version));
  const original = existsSync(ledgerPath) ? await readFile(ledgerPath) : null;
  const ledger = original ? JSON.parse(original.toString('utf8')) : { schemaVersion: 1, versions: {} };
  expect(ledger.versions?.[version], 'UNVERIFIED: the fixture ledger already names this disposable version').toBeUndefined();
  const before = new Set(await readdir(fixture.userDataPath));
  const bytes = `${JSON.stringify({ schemaVersion: 1, versions: { ...ledger.versions, [version]: { attempts: 0, sequence: 99_998, state: 'pending' } } }, null, 2)}\n`;
  let locked = false;
  try {
    await writeFile(ledgerPath, bytes, { mode: 0o600 });
    // The store refuses every ledger write (rename onto an immutable file fails with EPERM), as on a read-only volume.
    execFileSync('/usr/bin/chflags', ['uchg', ledgerPath]);
    locked = true;

    // A full document reload revokes the retained child, so the next attach selects among launch candidates again.
    await page.goto('rhythm://app/index.html#/hermes');
    const revoked = hermesGuests(page);
    await page.reload();
    await waitForSignedIn(page);
    const desktop = await hermesDesktop(page, revoked);
    await waitForHermesUsable(desktop);
    await expect(page.getByRole('heading', { name: 'Hermes Desktop could not open' })).toHaveCount(0);
    await expect(page.locator('.hermes-fallback-notice'), 'the shell must say the update store is unavailable and the bundled copy is running')
      .toHaveText('The Hermes update store is unavailable; running the bundled copy.');
    expect(Array.isArray(await hermesHistoryIds(desktop)), 'the bundled Desktop must serve its owned history').toBe(true);
    await expect(page.getByRole('button', { name: 'Install Hermes update…', exact: true })).toBeEnabled();
    expect(await readFile(ledgerPath, 'utf8'), 'an unavailable store must be neither rewritten nor have the version marked bad').toBe(bytes);
  } finally {
    if (locked) execFileSync('/usr/bin/chflags', ['nouchg', ledgerPath]);
    if (original) await writeFile(ledgerPath, original, { mode: 0o600 });
    else await rm(ledgerPath, { force: true });
    // The refused rename leaves the store's own temp ledger behind; remove only those created during this test.
    for (const name of await readdir(fixture.userDataPath)) {
      if (!before.has(name) && /^\.hermes-desktop-updates\.json\.[0-9a-f-]{36}\.tmp$/.test(name)) await rm(path.join(fixture.userDataPath, name));
    }
  }
});
