// approval-expiry gap row: signed-decision integrity, owner isolation, and the valid Approve's real side effect.
// No model call: the tamper/foreign case never reaches a continuation, and the side-effect case drives the real
// approval continuation into the deterministic loopback model (only the model wire is scripted; the engine, the
// rhythm MCP server, the trusted-call security gate and the API are the packaged ones).
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { test as gap, type Route } from '@playwright/test';
import { test, expect, API, ObservedApi, OwnedRecords, responseFor, assertResponse, localRows, expectedRevision,
  expectOwnedApiErrorLine, type Row } from './feature-test';
import { OwnedPendingApprovalFixture } from './owned-approval-fixture';
import { openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, engineBusy, within } from './helpers/w2-questions-transport';
import { w2EngineJson, w2EnsureRhythmMcp, w2Fixture } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const tamperTitle = '[AI GAP:approval-expiry] a tampered signature and a signature over an altered payload digest are refused, and a foreign owner\'s card is invisible and undecidable @tier:no-model';
const executeTitle = '[AI GAP:approval-expiry] a fresh signed Approve executes the bound task.create exactly once through the real continuation, consumes the token and refuses a replay @tier:no-model';
/** One scripted MCP call as the engine accepts it: through its lazy mcp_dispatch control tool. */
const dispatch = (name: string, args: Record<string, unknown>) => ({ name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name, arguments: args } });
const NOT_PENDING = 'agent approval (or it is no longer pending) not found';
const BAD_SIGNATURE = 'Human approval signature is invalid';
// The renderer surfaces the server's own 403 reason only for an expired card; every other 403 (a bad signature
// included) reads as this access-denied guidance (gateway/approvals.ts, pinned by tests/gateway/gateway.spec.ts).
// The exact server reason is asserted on the wire below.
const ACCESS_DENIED = 'Approval access denied.';

type Card = { id: string; sessionId: string | null; action: string; status: string; payloadDigest: string | null;
  decisionNonce: string; securityAction?: string | null };

/** Decision-state columns that only a successful signed decide (or consume) may change. */
function decisionState(id: string) {
  return localRows('SELECT status,actor,decided_at,consumed_at,continuation_state,decision_nonce,payload_digest FROM agent_approvals WHERE id=?', id);
}

async function refreshQueue(page: import('@playwright/test').Page) {
  const response = responseFor(page, 'GET', '/agent-approvals');
  await page.getByRole('menuitem', { name: 'Refresh approvals', exact: true }).click();
  const refreshed = await response;
  await assertResponse(refreshed, 'GET', '/agent-approvals', 200);
  return await refreshed.json() as Card[];
}

if (!manifestPath) {
  for (const title of [tamperTitle, executeTitle])
    gap(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required for signed approval cases'); });
} else {
  test(tamperTitle, async ({ page, sessions }) => {
    // Bug: the server accepting a signature that is not over (id, status, nonce, stored digest) — a flipped
    // signature byte or a renderer that signed a different payload digest still approving the bound action; or the
    // owner scope leaking another user's session-bound card into the queue/history or letting its id be decided
    // (or answered differently from a missing id, which makes ids an oracle).
    test.setTimeout(180_000);
    const manifest = requireDisposableFixture();
    expect(manifest.syntheticActor.approvalSigner, 'native private approval signer required').toBeDefined();
    const authority = new OwnedPendingApprovalFixture(manifestPath, expectedRevision);
    const taintSource = `${authority.prefix} taint`;
    const sideEffectTitle = `${authority.prefix} side effect`;
    const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
    // A nonce-derived negative key never collides with a real user or advances AUTOINCREMENT (w2-sessions-seeded idiom).
    const foreignUser = { id: -1 - Number.parseInt(nonce.slice(0, 8), 16), name: `[smoke] w3 approvals foreign ${nonce}`,
      email: `w3-approvals-foreign-${nonce}@example.invalid` };
    const foreignSession = { id: randomUUID(), name: `[smoke] w3 approvals ${nonce} foreign` };
    const foreignCard = { id: randomUUID(), nonce: `w3foreign${nonce}`, digest: randomBytes(32).toString('hex') };
    const missingId = randomUUID();
    let card: Card | undefined;
    let sessionId: string | undefined;
    let seeded = false;
    const routes: Array<{ match: (url: URL) => boolean; handler: (route: Route) => Promise<void> }> = [];
    try {
      await sessions.open();
      const session = await sessions.create(' tamper');
      sessionId = session.id;
      const sdkSessionId = String(session.sdkSessionId);
      expect(session.sdkSessionId, 'security binding requires the real engine session identity').toEqual(expect.any(String));
      expect(localRows('SELECT owner_user_id FROM agent_sessions WHERE id=?', sessionId)).toEqual([{ owner_user_id: manifest.ownerUserId }]);

      // Foreign owner: one session and one well-formed, unexpired, signed-decision-capable pending card bound to it.
      for (const route of [`/agent-sessions/${foreignSession.id}`, `/agent-sessions/${foreignSession.id}/messages?limit=200`])
        expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET ${route} — AgentSession not found { authUserId: ${manifest.ownerUserId} }`);
      const db = openFixtureDb(manifest.dbPath);
      try {
        db.transaction(() => {
          expect(db.prepare('SELECT id FROM users WHERE id=?').get(foreignUser.id)).toBeUndefined();
          seeded = true;
          db.prepare('INSERT INTO users (id,name,email) VALUES (?,?,?)').run(foreignUser.id, foreignUser.name, foreignUser.email);
          const now = new Date().toISOString();
          db.prepare(`INSERT INTO agent_sessions
            (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,provider_id,model_id,model_mode,last_activity_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(foreignSession.id, 'coding-agent', 'coding-agent', 'closed', manifest.fixtureRoot,
            foreignSession.name, foreignUser.id, 0, 'chat', null, null, 'fixed', now, now, now);
          db.prepare(`INSERT INTO agent_approvals (id,session_id,agent_config_id,action,preview,status,security_action,payload_digest,
            taint_id,tainted_turn_id,bound_agent,expires_at,decision_nonce,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(foreignCard.id, foreignSession.id, 'coding-agent', 'Authorize task.create', `task.create: {"title":"${foreignSession.name}"}`,
              'pending', 'task.create', foreignCard.digest, randomUUID(), `turn-${randomUUID()}`, 'coding-agent',
              new Date(Date.now() + 3_600_000).toISOString(), foreignCard.nonce, now);
        })();
      } finally { db.close(); }

      const pending = responseFor(page, 'GET', '/agent-approvals');
      await page.goto('rhythm://app/index.html#/agents');
      await page.reload();
      await authority.bind(await pending);
      await page.getByTestId('notifications-button').click();

      // Same armed gate as packaged-approval-expiry.spec.ts: the trusted taint route is engine-signed, so seed its row.
      const context = { sdkSessionId, turnId: `turn-${randomUUID()}`, agentName: 'coding-agent', toolCallId: `call-${randomUUID()}` };
      const taint = openFixtureDb(manifest.dbPath);
      try {
        expect(taint.prepare(`INSERT INTO agent_external_taint_state
          (session_id, sdk_session_id, taint_id, latest_event_id, tainted_turn_id, tainted_agent, source, updated_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(sessionId, sdkSessionId, randomUUID(), randomUUID(), context.turnId,
          context.agentName, taintSource, new Date().toISOString()).changes).toBe(1);
      } finally { taint.close(); }
      const created = await authority.api!.fetch('/agent-approvals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: `${authority.prefix} create task`, security: { context, action: 'task.create', payload: { title: sideEffectTitle } },
          consequence: 'Creates one disposable task.' }) });
      expect(created.status).toBe(201);
      card = await created.json() as Card;
      expect(card).toMatchObject({ sessionId, action: 'Authorize task.create', status: 'pending', securityAction: 'task.create',
        payloadDigest: expect.stringMatching(/^[a-f0-9]{64}$/), decisionNonce: expect.any(String) });
      const { id } = card;
      const untouched = decisionState(id);
      expect(untouched).toEqual([{ status: 'pending', actor: null, decided_at: null, consumed_at: null, continuation_state: null,
        decision_nonce: card.decisionNonce, payload_digest: card.payloadDigest }]);

      // Regression caught: owner scoping — the foreign card must be absent from the queue, the DOM and history,
      // while the owner's own card (positive control) is present in all three.
      const queue = await refreshQueue(page);
      expect(queue.some(row => row.id === id)).toBe(true);
      expect(queue.some(row => row.id === foreignCard.id), 'a foreign owner\'s pending card must never reach this queue').toBe(false);
      const visible = page.getByTestId(`approval-card-${id}`);
      await expect(visible).toContainText('Authorize task.create');
      await expect(page.getByTestId(`approval-card-${foreignCard.id}`)).toHaveCount(0);
      const history = await authority.api!.json<Card[]>('/agent-approvals?status=all');
      expect(history.some(row => row.id === id)).toBe(true);
      expect(history.some(row => row.id === foreignCard.id), 'history must stay owner-scoped too').toBe(false);

      // (a) A flipped signature byte on the UI's own signed PATCH.
      let sent: { status?: string; signature?: string } | undefined;
      const patchMatch = (url: URL) => url.origin === API && url.pathname === `/agent-approvals/${id}`;
      const flip = async (route: Route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        const body = route.request().postDataJSON() as { status: string; signature: string };
        const bytes = Buffer.from(body.signature, 'base64');
        bytes[bytes.length - 1] ^= 0x01;
        sent = { ...body, signature: bytes.toString('base64') };
        expect(sent.signature).not.toBe(body.signature);
        await route.continue({ postData: JSON.stringify(sent) });
      };
      routes.push({ match: patchMatch, handler: flip });
      await page.route(patchMatch, flip);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled FORBIDDEN PATCH /agent-approvals/${id} — ${BAD_SIGNATURE} { authUserId: ${manifest.ownerUserId} }`);
      const tampered = responseFor(page, 'PATCH', `/agent-approvals/${id}`);
      await expect(page.getByTestId('approval-queue-error')).toHaveCount(0);
      await visible.getByRole('menuitem', { name: 'Approve', exact: true }).click();
      const tamperedResponse = await tampered;
      await assertResponse(tamperedResponse, 'PATCH', `/agent-approvals/${id}`, 403);
      expect(await tamperedResponse.json()).toEqual({ error: { code: 'FORBIDDEN', message: BAD_SIGNATURE } });
      expect(sent).toMatchObject({ status: 'approved', signature: expect.any(String) });
      await expect(page.getByTestId('approval-queue-error')).toContainText(ACCESS_DENIED);
      await page.unroute(patchMatch, flip);
      routes.pop();
      expect(decisionState(id), 'a refused signature must not decide, consume or queue a continuation').toEqual(untouched);
      // A refused decision's alert survives queue refreshes; reload so (b) must raise its own alert, not inherit (a)'s.
      await page.reload();
      await page.getByTestId('notifications-button').click();
      await expect(page.getByTestId('approval-queue-error')).toHaveCount(0);

      // (b) The renderer is handed an altered payload digest and honestly signs over it: the signature then does not
      // cover the payload the server bound, so it must not authorize that payload.
      const alteredDigest = randomBytes(32).toString('hex');
      expect(alteredDigest).not.toBe(card.payloadDigest);
      const listMatch = (url: URL) => url.origin === API && url.pathname === '/agent-approvals';
      const alter = async (route: Route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const response = await route.fetch();
        const rows = await response.json() as Card[];
        await route.fulfill({ response, json: rows.map(row => row.id === id ? { ...row, payloadDigest: alteredDigest } : row) });
      };
      routes.push({ match: listMatch, handler: alter });
      await page.route(listMatch, alter);
      const altered = await refreshQueue(page);
      expect(altered.find(row => row.id === id)?.payloadDigest).toBe(alteredDigest);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled FORBIDDEN PATCH /agent-approvals/${id} — ${BAD_SIGNATURE} { authUserId: ${manifest.ownerUserId} }`);
      const digestDecision = responseFor(page, 'PATCH', `/agent-approvals/${id}`);
      await page.getByTestId(`approval-card-${id}`).getByRole('menuitem', { name: 'Approve', exact: true }).click();
      const digestResponse = await digestDecision;
      await assertResponse(digestResponse, 'PATCH', `/agent-approvals/${id}`, 403);
      expect(digestResponse.request().postDataJSON()).toMatchObject({ status: 'approved', signature: expect.any(String) });
      expect(await digestResponse.json()).toEqual({ error: { code: 'FORBIDDEN', message: BAD_SIGNATURE } });
      await expect(page.getByTestId('approval-queue-error')).toContainText(ACCESS_DENIED);
      await page.unroute(listMatch, alter);
      routes.pop();
      expect(decisionState(id), 'a signature over another digest must not decide the bound card').toEqual(untouched);
      expect(localRows('SELECT id FROM tasks WHERE title=?', sideEffectTitle)).toEqual([]);
      // The card is still actionable afterwards (refusals do not burn it): it is back with its real digest.
      expect((await refreshQueue(page)).find(row => row.id === id)).toMatchObject({ status: 'pending', payloadDigest: card.payloadDigest });

      // Foreign-owner decide: refused before any signature check, byte-identical to a missing id.
      const signature = String(sent!.signature);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND PATCH /agent-approvals/${foreignCard.id} — ${NOT_PENDING} { authUserId: ${manifest.ownerUserId} }`);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND PATCH /agent-approvals/${missingId} — ${NOT_PENDING} { authUserId: ${manifest.ownerUserId} }`);
      const decide = (target: string) => authority.api!.fetch(`/agent-approvals/${target}`, { method: 'PATCH',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'approved', signature }) });
      const foreignDecision = await decide(foreignCard.id);
      const missingDecision = await decide(missingId);
      expect(foreignDecision.status).toBe(404);
      expect(missingDecision.status).toBe(404);
      expect(await foreignDecision.json(), 'a foreign id must be indistinguishable from a missing one').toEqual(await missingDecision.json());
      expect(localRows('SELECT status,actor,decided_at,consumed_at FROM agent_approvals WHERE id=?', foreignCard.id))
        .toEqual([{ status: 'pending', actor: null, decided_at: null, consumed_at: null }]);
      await page.keyboard.press('Escape');
    } finally {
      const errors: unknown[] = [];
      for (const { match, handler } of routes) await page.unroute(match, handler).catch(error => errors.push(error));
      try {
        const db = openFixtureDb(manifest.dbPath);
        try {
          db.transaction(() => {
            if (card && sessionId) {
              expect(db.prepare('SELECT session_id,action,payload_digest FROM agent_approvals WHERE id=?').all(card.id),
                'refuse foreign approval cleanup').toEqual([{ session_id: sessionId, action: card.action, payload_digest: card.payloadDigest }]);
              expect(db.prepare('DELETE FROM agent_approvals WHERE id=? AND session_id=? AND payload_digest=?').run(card.id, sessionId, card.payloadDigest).changes).toBe(1);
            }
            if (sessionId) db.prepare('DELETE FROM agent_external_taint_state WHERE session_id=? AND source=?').run(sessionId, taintSource);
            if (seeded) {
              // Children before parents: the foreign card, then its session, then its user — each by exact nonce values.
              db.prepare('DELETE FROM agent_approvals WHERE id=? AND session_id=? AND decision_nonce=?').run(foreignCard.id, foreignSession.id, foreignCard.nonce);
              db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(foreignSession.id);
              db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=?').run(foreignSession.id, foreignSession.name, foreignUser.id);
              db.prepare('DELETE FROM users WHERE id=? AND name=? AND email=?').run(foreignUser.id, foreignUser.name, foreignUser.email);
            }
          })();
        } finally { db.close(); }
        if (sessionId) expect(localRows('SELECT session_id FROM agent_external_taint_state WHERE session_id=?', sessionId)).toEqual([]);
        expect(localRows('SELECT id FROM agent_approvals WHERE id IN (?,?)', card?.id ?? '', foreignCard.id), 'owned approvals leaked').toEqual([]);
        expect(localRows('SELECT id FROM agent_sessions WHERE id=?', foreignSession.id)).toEqual([]);
        expect(localRows('SELECT id FROM users WHERE id=?', foreignUser.id)).toEqual([]);
      } catch (error) { errors.push(error); }
      try { await authority.cleanup(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'owned approval tamper cleanup failed');
    }
  });

  test(executeTitle, async ({ page }) => {
    // Bug: a valid human Approve that never reaches the agent, executes the bound action twice (continuation
    // re-dispatch or a second consume), executes without consuming the one-time token, executes a different payload
    // than the one signed, or a captured decision that can be replayed after the card was decided.
    test.setTimeout(660_000);
    const manifest = requireDisposableFixture();
    expect(manifest.syntheticActor.approvalSigner, 'native private approval signer required').toBeDefined();
    const { token } = w2Fixture(manifestPath);
    const sessions = new OwnedRecords(page, 'sessions', 'w3-approvals');
    const title = `${sessions.prefix} approved task`;
    let transport: ToolScriptedTransport | undefined;
    let sessionId: string | undefined;
    try {
      await sessions.open();
      transport = new ToolScriptedTransport(sessions.api!);
      await transport.start(sessions.prefix);
      // Engine permission keys for MCP tools are the engine tool ids (`<server>_<tool>`); last match wins. MCP tools are
      // lazy: the model reaches them only through the engine's mcp_dispatch control tool, which a bare `*: deny` also
      // denies (the engine then offers only `task`). Each dispatched call is still asked under its own key.
      await transport.permit({ '*': 'deny', mcp_dispatch: 'allow', rhythm_rhythm_list_message_threads: 'allow',
        rhythm_rhythm_request_approval: 'allow', rhythm_rhythm_create_task: 'allow' });
      await w2EnsureRhythmMcp(page, token);
      await expect.poll(async () => {
        const tools = await w2EngineJson<string[]>('/mcp/tools').catch(() => [] as string[]);
        return ['rhythm_rhythm_list_message_threads', 'rhythm_rhythm_request_approval', 'rhythm_rhythm_create_task'].every(tool => tools.includes(tool));
      }, { timeout: 60_000, message: 'the restarted engine must serve the rhythm MCP tools this case drives' }).toBe(true);

      const workdir = await mkdtemp('/private/tmp/rhythm-w3-approvals-');
      sessions.directory = workdir;
      const created = await sessions.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: transport.profileId, cwd: workdir, name: `${sessions.prefix} approve`, modelMode: 'fixed', permissionMode: 'default' }) });
      expect(created.status, 'the scripted session must start').toBe(201);
      const session = await created.json() as Row & { cwd: string };
      sessions.remember(session);
      sessionId = session.id;
      const pinned = await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) });
      expect(pinned.status, 'the scripted model must pin onto the session').toBe(200);
      const agentKind = String(localRows('SELECT agent_kind FROM agent_sessions WHERE id=?', session.id)[0]?.agent_kind);

      await page.goto('rhythm://app/index.html#/agents');
      await page.reload();
      await page.getByTestId(`session-${session.id}`).click();
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      const transcript = page.getByTestId('transcript');
      const send = async (prompt: string) => {
        await page.getByTestId('composer-input').fill(prompt);
        await page.getByTestId('composer-send').click();
      };

      // Turn 1: a real external-content read through the rhythm MCP server arms the engine-signed taint gate.
      // Shared message threads are genuine third-party ingress; the user's own task list is first-party and
      // deliberately does not arm the gate (#1302, SOURCES_EXEMPT_FROM_APPROVAL_GATE in mcp_server).
      const read = transport.script(`${sessions.prefix} READ`, { tool: dispatch('rhythm_rhythm_list_message_threads', {}), reply: `READ-DONE ${transport.nonce}` });
      await send(read.prompt);
      const readResult = await within(read.answered, transport, 'the list_message_threads tool result');
      expect(readResult, 'the read must succeed, fenced as untrusted data').toContain('Source: shared message threads.');
      await expect(transcript.getByText(`READ-DONE ${transport.nonce}`, { exact: true })).toHaveCount(1, { timeout: 30_000 });
      await expect.poll(() => localRows('SELECT source,tainted_agent FROM agent_external_taint_state WHERE session_id=?', session.id),
        { timeout: 20_000, message: 'a real untrusted read must arm the session taint' }).toEqual([{ source: 'message-thread.list', tainted_agent: expect.any(String) }]);
      const sdk = String(localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', session.id)[0]?.s);
      expect(sdk).toMatch(/^ses_/);

      // Turn 2: the agent asks for the exact protected mutation it will perform.
      const ask = transport.script(`${sessions.prefix} ASK`, { tool: dispatch('rhythm_rhythm_request_approval',
        { action: `${sessions.prefix} create one task`, security_action: 'task.create', security_payload: { title } }), reply: `ASKED ${transport.nonce}` });
      await send(ask.prompt);
      await within(ask.answered, transport, 'the request_approval tool result');
      await expect(transcript.getByText(`ASKED ${transport.nonce}`, { exact: true })).toHaveCount(1, { timeout: 30_000 });
      // A pending security-bound row (not `not_required`) proves the taint gate armed on this session.
      const rows = localRows(`SELECT id,status,agent_config_id,security_action,consumed_at,continuation_state,expires_at
        FROM agent_approvals WHERE session_id=?`, session.id);
      expect(rows).toEqual([expect.objectContaining({ status: 'pending', agent_config_id: agentKind, security_action: 'task.create',
        consumed_at: null, continuation_state: null })]);
      const approvalId = String(rows[0].id);
      await expect.poll(() => engineBusy(sdk, workdir), { timeout: 30_000, message: 'the asking turn must finish' }).toBe(false);
      expect(localRows('SELECT id FROM tasks WHERE title=?', title), 'nothing executes before a human decides').toEqual([]);

      // The continuation the server writes after the decision names this approval_id; the scripted agent retries once.
      const retry = transport.script(`approval_id: ${approvalId}`, { tool: dispatch('rhythm_rhythm_create_task',
        { title, approval_id: approvalId }), reply: `CREATED ${transport.nonce}` });

      const listed = responseFor(page, 'GET', '/agent-approvals');
      await page.getByTestId('notifications-button').click();
      const queue = await refreshQueue(page);
      const api = ObservedApi.from(await listed);
      expect(queue.filter(row => row.id === approvalId)).toEqual([expect.objectContaining({ status: 'pending', action: 'Authorize task.create', sessionId: session.id })]);
      const card = page.getByTestId(`approval-card-${approvalId}`);
      const decision = responseFor(page, 'PATCH', `/agent-approvals/${approvalId}`);
      await card.getByRole('menuitem', { name: 'Approve', exact: true }).click();
      const approved = await decision;
      await assertResponse(approved, 'PATCH', `/agent-approvals/${approvalId}`, 200);
      const signedBody = approved.request().postDataJSON() as { status: string; signature: string };
      expect(signedBody).toEqual({ status: 'approved', signature: expect.any(String) });
      expect(await approved.json()).toMatchObject({ id: approvalId, status: 'approved' });

      // Regression caught: the approved action never runs, runs twice, or runs without consuming the token.
      const result = await within(retry.answered, transport, 'the approved create_task tool result', 90_000);
      expect(result).toContain(title);
      expect(result).not.toMatch(/^Blocked:/);
      await expect(transcript.getByText(`CREATED ${transport.nonce}`, { exact: true })).toHaveCount(1, { timeout: 30_000 });
      await expect.poll(() => localRows(`SELECT status,actor,consumed_at IS NOT NULL AS consumed,decided_at IS NOT NULL AS decided,continuation_state
        FROM agent_approvals WHERE id=?`, approvalId), { timeout: 20_000 }).toEqual([{ status: 'approved', actor: `user:${manifest.ownerUserId}`,
        consumed: 1, decided: 1, continuation_state: 'delivered' }]);
      expect(localRows('SELECT title FROM tasks WHERE title=?', title), 'the bound task is created exactly once').toEqual([{ title }]);
      expect(retry.requests, 'the continuation must be dispatched to the agent exactly once').toBe(1);
      expect(retry.results, 'the protected tool must run exactly once').toHaveLength(1);
      expect(transport.unexpected).toEqual([]);

      // A captured signed decision cannot be replayed once the nonce is consumed by the first decide.
      const stateAfter = decisionState(approvalId);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND PATCH /agent-approvals/${approvalId} — ${NOT_PENDING} { authUserId: ${manifest.ownerUserId} }`);
      const replay = await api.fetch(`/agent-approvals/${approvalId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(signedBody) });
      expect(replay.status).toBe(404);
      expect(await replay.json()).toEqual({ error: { code: 'NOT_FOUND', message: NOT_PENDING } });
      expect(decisionState(approvalId)).toEqual(stateAfter);
      expect(localRows('SELECT title FROM tasks WHERE title=?', title)).toHaveLength(1);
      await page.keyboard.press('Escape');
    } finally {
      const errors: unknown[] = [];
      try {
        // The created task: exact nonce title only.
        const owned = localRows('SELECT id,title FROM tasks WHERE title=?', title);
        for (const task of owned) {
          expect(task.title, 'refuse to delete a task without this nonce').toBe(title);
          expect((await sessions.api!.fetch(`/tasks/${encodeURIComponent(String(task.id))}`, { method: 'DELETE' })).status).toBe(204);
        }
        expect(localRows('SELECT id FROM tasks WHERE title=?', title), 'nonce task leaked').toEqual([]);
      } catch (error) { errors.push(error); }
      try {
        // Approval and taint rows have no FK to the session: delete them first, or a hard-deleted session leaves an
        // ownerless (owner-scope NULL, visible to every user) card behind.
        if (sessionId) {
          expect(localRows('SELECT name FROM agent_sessions WHERE id=?', sessionId)).toEqual([{ name: `${sessions.prefix} approve` }]);
          const db = openFixtureDb(manifest.dbPath);
          try {
            db.prepare('DELETE FROM agent_approvals WHERE session_id=?').run(sessionId);
            db.prepare('DELETE FROM agent_external_taint_state WHERE session_id=?').run(sessionId);
          } finally { db.close(); }
          expect(localRows('SELECT id FROM agent_approvals WHERE session_id=?', sessionId)).toEqual([]);
        }
      } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (transport) try { await transport.cleanup(); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'owned approval execution cleanup failed');
    }
  });
}
