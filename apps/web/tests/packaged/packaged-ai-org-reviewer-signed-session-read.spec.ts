import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test as prerequisite } from '@playwright/test';
import { test, expect, API, ENGINE, expectedRevision, expectOwnedApiErrorLine } from './feature-test';
import { ToolScriptedTransport, engineBusy, within } from './helpers/w2-questions-transport';
import { w2Fixture, w2EnsureRhythmMcp } from './helpers/w2-memory-shared';
import { openFixtureDb, type WritableDb } from './helpers/w2-sessions-fixture';
import { SignedReviewerBoundary, captureFixtureCustody, withFixtureDatabase, closeExactServer, decodeReviewerSessionPage } from './helpers/org-reviewer-signed-read-boundary.mjs';

const title = '[AI BOUNDARY:org-reviewer-signed-read] two owned transcripts require the real signed Reviewer session and exact arguments @tier:no-model';
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
test.use({ trace: 'off', video: 'off' });
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
type Session = { id: string; name: string; sdkSessionId: string; cwd: string; profileId: string; ownerUserId: number };
type Message = { info: { id: string; role: string; parentID?: string; agent?: string; providerID?: string; modelID?: string;
  time?: { completed?: number } }; parts: Array<{ type: string; text?: string; tool?: string; callID?: string;
  state?: { status?: string; input?: Record<string, unknown>; output?: string; error?: string } }> };

if (!manifestPath || process.env.RHYTHM_QUALIFICATION_WINDOW_PHASE !== 'reviewer-signed-read') {
  prerequisite(title, () => { throw new Error('UNVERIFIED: dedicated retained synthetic reviewer-signed-read window required'); });
} else test(title, async ({ page }, testInfo) => {
  // Bug: accepting a self-consistent but unsigned replacement argument/session, replaying a proof,
  // or letting a genuine wrong-profile/foreign-owner call read the two private source transcripts.
  test.setTimeout(480_000);
  const { manifest, root, token, api } = w2Fixture(manifestPath);
  expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
  expect(process.env.RHYTHM_FEATURE_MODEL).not.toBe('1');
  expect(manifest.syntheticActor?.modelLoan).toBeUndefined();
  expect(API).toBe('http://127.0.0.1:4098'); expect(ENGINE).toBe('http://127.0.0.1:4097');
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  const custody = captureFixtureCustody(manifest);
  const database = <T>(run: (db: WritableDb) => T): T => withFixtureDatabase(custody, openFixtureDb, run);
  const rows = (sql: string, ...args: unknown[]) => database(db => db.prepare(sql).all(...args));
  const nonce = randomUUID().slice(0, 8), prefix = `[smoke] signed-review-${nonce}`;
  const cwd = path.join(root, `signed-review-${nonce}`);
  let directory: { dev: number; ino: number; uid: number } | undefined;
  const transport = new ToolScriptedTransport(api);
  let boundary: SignedReviewerBoundary | undefined, overridden = false, priorTransport: Record<string, any> | undefined;
  const sessions: Session[] = [];
  const foreign = { owner: -1 - parseInt(nonce, 16), id: randomUUID(), name: `${prefix} foreign`,
    email: `signed-review-${nonce}@qualification.invalid`, messageId: 0, text: `FOREIGN-${nonce}` };
  let foreignSeeded = false, primary: unknown, verified = false;
  const cleanup: unknown[] = [], evidence: Record<string, unknown> = { sourceRevision: expectedRevision, status: 'pending' };
  const baseline = () => rows('SELECT id FROM org_evaluation_jobs ORDER BY id');
  const jobsBefore = baseline();
  const proposalsBefore = rows('SELECT id FROM agent_org_proposals ORDER BY id');
  const policyBefore = rows('SELECT * FROM agent_configs WHERE id=?', 'org-reviewer');
  const schedulesBefore = rows('SELECT id,name,prompt,agent_config_id,created_by_user_id,allowed_mcps_json,allowed_skills_json,enabled FROM agent_scheduled_tasks WHERE agent_config_id=? ORDER BY id', 'org-reviewer');
  const engine = async <T>(route: string, init: RequestInit = {}): Promise<T> => {
    const response = await fetch(`${ENGINE}${route}${route.includes('?') ? '&' : '?'}directory=${encodeURIComponent(cwd)}`,
      { ...init, signal: AbortSignal.timeout(20_000) });
    expect(response.status, `owned engine ${route.split('?')[0]}`).toBe(200); return await response.json() as T;
  };
  const json = async <T>(route: string, body: unknown, status: number, method = 'POST'): Promise<T> => {
    const response = await api.fetch(route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(response.status, route).toBe(status); return await response.json() as T;
  };
  const own = (session: Session) => {
    expect(rows('SELECT id,name,cwd,profile_id,sdk_session_id,owner_user_id FROM agent_sessions WHERE id=?', session.id))
      .toEqual([{ id: session.id, name: session.name, cwd, profile_id: session.profileId,
        sdk_session_id: session.sdkSessionId, owner_user_id: manifest.ownerUserId }]);
  };
  const create = async (suffix: string, reviewer = false) => {
    const profileId = reviewer ? 'org-reviewer' : transport.profileId;
    const session = await json<Session>('/agent-sessions', { profileId, name: `${prefix} ${suffix}`, cwd,
      modelMode: 'fixed', permissionMode: 'default', ...(reviewer ? { mcpRole: 'org-reviewer' } : {}) }, 201);
    sessions.push(session); expect(session.sdkSessionId).toMatch(/^ses_/); own(session);
    await json(`/agent-sessions/${session.id}`, { modelMode: 'fixed', providerId: transport.providerId,
      modelId: transport.modelId }, 200, 'PATCH');
    return session;
  };
  const turn = async (session: Session, step: ReturnType<ToolScriptedTransport['script']>, reply: string) => {
    const before = new Set((await engine<Message[]>(`/session/${session.sdkSessionId}/message`)).map(message => message.info.id));
    const response = await api.fetch(`/agent-sessions/${session.id}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: step.prompt, modelOverride: { providerId: transport.providerId, modelId: transport.modelId } }) });
    expect(response.status).toBe(202); await response.arrayBuffer();
    await within(step.started, transport, 'scripted turn starts');
    let messages: Message[] = [];
    await expect.poll(async () => {
      messages = (await engine<Message[]>(`/session/${session.sdkSessionId}/message`)).filter(message => !before.has(message.info.id));
      return messages.some(message => message.info.role === 'assistant' && message.info.time?.completed
        && message.parts.some(part => part.type === 'text' && part.text === reply)) && !await engineBusy(session.sdkSessionId, cwd);
    }, { timeout: 45_000 }).toBe(true);
    const user = messages.filter(message => message.info.role === 'user'
      && message.parts.some(part => part.type === 'text' && part.text?.includes(step.prompt)));
    expect(user).toHaveLength(1);
    const assistants = messages.filter(message => message.info.role === 'assistant');
    expect(assistants.length).toBeGreaterThan(0);
    for (const message of assistants) expect(message.info).toMatchObject({ parentID: user[0].info.id,
      agent: session.profileId, providerID: transport.providerId, modelID: transport.modelId });
    expect(step.requests).toBe(1); expect(step.results).toHaveLength(step.callId ? 1 : 0);
    return assistants;
  };
  try {
    mkdirSync(cwd, { mode: 0o700 }); const info = lstatSync(cwd);
    directory = { dev: info.dev, ino: info.ino, uid: info.uid }; expect(realpathSync(cwd)).toBe(cwd);
    await transport.start(prefix);
    await json(`/agent-configs/${transport.profileId}`, {
      allowedMcpsJson: JSON.stringify({ rhythm: ['rhythm_read_org_review_session'] }), allowedSkillsJson: '[]', allowedDelegatesJson: '[]',
      corePermissionsJson: JSON.stringify({ '*': 'deny', task: 'deny', mcp_dispatch: 'allow', rhythm_rhythm_read_org_review_session: 'allow' }),
    }, 200, 'PATCH');
    expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
    await w2EnsureRhythmMcp(page, token);
    const a = await create('A'), b = await create('B');
    for (const [source, label] of [[a, 'A'], [b, 'B']] as const) {
      const reply = `SOURCE-${label}-${nonce}`;
      await turn(source, transport.script(`${prefix} source ${label}`, { text: reply, hold: false }), reply);
    }
    const reviewer = await create('reader', true), impostor = await create('impostor');
    expect(new Set(sessions.map(value => value.sdkSessionId)).size).toBe(4);
    database(db => db.transaction(() => {
      expect(db.prepare('SELECT id FROM users WHERE id=?').all(foreign.owner)).toEqual([]);
      db.prepare('INSERT INTO users(id,name,email) VALUES (?,?,?)').run(foreign.owner, foreign.name, foreign.email);
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO agent_sessions(id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,model_mode,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(foreign.id, transport.profileId, transport.profileId, 'closed', cwd, foreign.name,
        foreign.owner, 0, 'chat', 'fixed', now, now, now);
      foreign.messageId = Number(db.prepare('INSERT INTO agent_session_messages(session_id,role,raw_text,stripped_text,created_at) VALUES (?,?,?,?,?)')
        .run(foreign.id, 'output', foreign.text, foreign.text, now).lastInsertRowid);
      expect(Number.isSafeInteger(foreign.messageId) && foreign.messageId > 0).toBe(true);
    })()); foreignSeeded = true;
    expect(rows('SELECT owner_user_id FROM agent_sessions WHERE id=?', foreign.id)).toEqual([{ owner_user_id: foreign.owner }]);
    for (const source of [a, b]) await expect.poll(() => rows('SELECT role FROM agent_session_messages WHERE session_id=? ORDER BY created_at,id', source.id),
      { timeout: 20_000, message: 'the real bridge must persist exactly the source input and output before signed reads' })
      .toEqual([{ role: 'input' }, { role: 'output' }]);
    const sourceRows = [a, b].map(source => rows('SELECT id,sdk_message_id,role,stripped_text FROM agent_session_messages WHERE session_id=? ORDER BY created_at,id', source.id));
    for (const messages of sourceRows) { expect(messages).toHaveLength(2); expect(messages.map(value => value.role)).toEqual(['input', 'output']); }
    const readSteps = [a.id, b.id, foreign.id, a.id].map((sourceId, index) => transport.script(`${prefix} read ${index}`, {
      tool: { name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name: 'rhythm_rhythm_read_org_review_session', arguments: { sessionId: sourceId } } },
      reply: `READ-${index}-${nonce}`, hold: false,
    }));
    const plans = readSteps.map((step, index) => ({ sdkSessionId: index === 3 ? impostor.sdkSessionId : reviewer.sdkSessionId,
      agentName: index === 3 ? impostor.profileId : 'org-reviewer', callId: step.callId!, sourceId: [a.id, b.id, foreign.id, a.id][index],
      status: [200, 200, 404, 403][index] }));
    // Config is the already synthetic fixture's real runtime response; keep only this transport in memory, never attach it.
    priorTransport = (await engine<{ mcp: Record<string, any> }>('/config')).mcp.rhythm;
    if (!priorTransport) throw new Error('Signed-read fixture requires the existing Rhythm MCP transport');
    const bundled = path.join(realpathSync(process.env.RHYTHM_PACKAGED_APP!), 'Contents/Resources/mcp_server/dist/index.js');
    expect(priorTransport.type).toBe('local'); expect(priorTransport.command).toEqual(['node', bundled]);
    expect(realpathSync(bundled)).toBe(bundled); expect(lstatSync(bundled).isFile()).toBe(true);
    expect(priorTransport.environment.RHYTHM_AGENT_URL).toBe(API);
    expect(priorTransport.environment.RHYTHM_API_URL).toBe(API);
    expect(priorTransport.environment.RHYTHM_API_TOKEN === token).toBe(true);
    expect((await engine<string[]>('/mcp/tools')).includes('rhythm_rhythm_read_org_review_session')).toBe(true);
    boundary = new SignedReviewerBoundary({ apiOrigin: API, token, plans, alteredSourceId: b.id, impostorSdkSessionId: impostor.sdkSessionId });
    const origin = await boundary.listen();
    overridden = true; // Arm restoration before a possibly lost success response.
    expect(await engine('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'rhythm',
      config: { ...priorTransport, environment: { ...priorTransport.environment, RHYTHM_AGENT_URL: origin } } }) }))
      .toMatchObject({ rhythm: { status: 'connected' } });
    expect(JSON.stringify((await engine<{ mcp: Record<string, any> }>('/config')).mcp.rhythm) === JSON.stringify(priorTransport)).toBe(true);
    for (let i = 0; i < 8; i++) expectOwnedApiErrorLine(`[api_server] [ERROR] Handled UNAUTHORIZED POST /agent-org-proposals/reviewer/session — A current signed MCP reviewer call is required { authUserId: null }`);
    expectOwnedApiErrorLine('[api_server] [ERROR] Handled NOT_FOUND POST /agent-org-proposals/reviewer/session — Reviewable session not found { authUserId: null }');
    expectOwnedApiErrorLine('[api_server] [ERROR] Handled FORBIDDEN POST /agent-org-proposals/reviewer/session — Trusted call is not owned by the Org Reviewer { authUserId: null }');
    const toolJoins: Array<{ turnId: string; callId: string }> = [];
    for (let index = 0; index < 4; index++) {
      const step = readSteps[index], session = index === 3 ? impostor : reviewer;
      const assistants = await turn(session, step, `READ-${index}-${nonce}`);
      const tools = assistants.flatMap(message => message.parts.filter(part => part.type === 'tool' && part.callID === step.callId)
        .map(part => ({ message, part })));
      expect(tools).toHaveLength(1); expect(['completed', 'error']).toContain(tools[0].part.state?.status);
      toolJoins.push({ turnId: tools[0].message.info.id, callId: step.callId! });
      const result = await within(step.answered, transport, 'signed session-read result');
      if (index < 2) {
        const value = decodeReviewerSessionPage(result);
        expect(value).toMatchObject({ sessionId: index === 0 ? a.id : b.id, profileId: transport.profileId, messageCount: 2, nextCursor: null });
        expect(value.messages).toHaveLength(2);
        for (let m = 0; m < 2; m++) {
          const actual = value.messages[m], source = sourceRows[index][m];
          expect(actual).toMatchObject({ messageId: String(source.sdk_message_id ?? source.id), role: source.role,
            offset: 0, textComplete: true, totalChars: String(source.stripped_text).length });
          expect(sha(actual.text)).toBe(sha(String(source.stripped_text)));
        }
      } else {
        expect(result.includes(foreign.text)).toBe(false);
        for (const messages of sourceRows) for (const message of messages)
          expect(result.includes(String(message.stripped_text))).toBe(false);
      }
    }
    const receipt = boundary.receipt();
    expect(receipt.map(({ turnId, callId }: { turnId: string; callId: string }) => ({ turnId, callId }))).toEqual(toolJoins);
    for (const [index, source] of [a, b].entries())
      expect(rows('SELECT id,sdk_message_id,role,stripped_text FROM agent_session_messages WHERE session_id=? ORDER BY created_at,id', source.id)).toEqual(sourceRows[index]);
    expect(transport.turnLog).toHaveLength(6); expect(transport.unexpected).toEqual([]); expect(transport.unauthorized).toBe(0);
    expect(baseline()).toEqual(jobsBefore); expect(rows('SELECT id FROM agent_org_proposals ORDER BY id')).toEqual(proposalsBefore);
    expect(rows('SELECT * FROM agent_configs WHERE id=?', 'org-reviewer')).toEqual(policyBefore);
    expect(rows('SELECT id,name,prompt,agent_config_id,created_by_user_id,allowed_mcps_json,allowed_skills_json,enabled FROM agent_scheduled_tasks WHERE agent_config_id=? ORDER BY id', 'org-reviewer')).toEqual(schedulesBefore);
    evidence.boundary = receipt; evidence.sourceMessageHashes = sourceRows.map(messages => messages.map(message => ({
      id: String(message.sdk_message_id ?? message.id), role: message.role, textSha256: sha(String(message.stripped_text)) })));
    evidence.scriptedTurns = 6; evidence.signedReads = 4; evidence.status = 'passed'; verified = true;
  } catch (error) { primary = error; evidence.status = 'failed'; }
  finally {
    // Restoration and both exact Server closures are attempted even if setup/assertions/evidence fail.
    if (overridden) try {
      expect(await json('/opencode/mcp/rhythm/ensure', { apiToken: token, apiUrl: API }, 200)).toMatchObject({ registered: true });
      expect(JSON.stringify((await engine<{ mcp: Record<string, any> }>('/config')).mcp.rhythm) === JSON.stringify(priorTransport)).toBe(true);
      expect((await engine<string[]>('/mcp/tools')).includes('rhythm_rhythm_read_org_review_session')).toBe(true);
    } catch (error) { cleanup.push(error); }
    try { await boundary?.close(); } catch (error) { cleanup.push(error); }
    try { if (verified && !primary) expect(transport.activeTurns).toBe(0); } catch (error) { cleanup.push(error); }
    try { await closeExactServer((transport as unknown as { server?: import('node:http').Server }).server); }
    catch (error) { cleanup.push(error); }
    // Required evidence before any owned record removal. No raw transcript, token or envelope.
    try { await testInfo.attach('signed-reviewer-read-boundary', { body: JSON.stringify(evidence), contentType: 'application/json' }); }
    catch (error) { cleanup.push(error); }
    if (verified && !primary && !cleanup.length) try {
      for (const session of [...sessions].reverse()) {
        own(session); expect(await engineBusy(session.sdkSessionId, cwd)).toBe(false);
        const removed = await api.fetch(`/agent-sessions/${session.id}/hard`, { method: 'DELETE' }); expect(removed.status).toBe(204);
        expect(rows('SELECT id FROM agent_sessions WHERE id=?', session.id)).toEqual([]);
      }
      if (foreignSeeded) database(db => db.transaction(() => {
        expect(db.prepare('SELECT name,email FROM users WHERE id=?').all(foreign.owner)).toEqual([{ name: foreign.name, email: foreign.email }]);
        expect(db.prepare('SELECT name,owner_user_id,cwd FROM agent_sessions WHERE id=?').all(foreign.id)).toEqual([{ name: foreign.name, owner_user_id: foreign.owner, cwd }]);
        expect(db.prepare('SELECT id,role,stripped_text FROM agent_session_messages WHERE session_id=?').all(foreign.id))
          .toEqual([{ id: foreign.messageId, role: 'output', stripped_text: foreign.text }]);
        expect(db.prepare('DELETE FROM agent_session_messages WHERE id=? AND session_id=?').run(foreign.messageId, foreign.id).changes).toBe(1);
        expect(db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=?').run(foreign.id, foreign.name, foreign.owner).changes).toBe(1);
        expect(db.prepare('DELETE FROM users WHERE id=? AND name=? AND email=?').run(foreign.owner, foreign.name, foreign.email).changes).toBe(1);
      })());
    } catch (error) { cleanup.push(error); }
    // Both Servers have closed before record removal. Existing cleanup owns its provider/profile.
    // On failed evidence retain profile/records; normal app shutdown disposes fixture engine resources.
    if (verified && !primary && !cleanup.length) try { await transport.cleanup(); } catch (error) { cleanup.push(error); }
    if (verified && !primary && !cleanup.length && directory) try {
      const current = lstatSync(cwd); expect(realpathSync(cwd)).toBe(cwd);
      expect({ dev: current.dev, ino: current.ino, uid: current.uid }).toEqual(directory);
      expect(current.isDirectory() && !current.isSymbolicLink() && (current.mode & 0o777) === 0o700).toBe(true);
      rmSync(cwd, { recursive: true });
    } catch (error) { cleanup.push(error); }
  }
  if (primary || cleanup.length) throw new AggregateError([primary, ...cleanup].filter(Boolean), 'Signed Reviewer boundary failed; retain the supplied fixture');
});
