// Wave-3 relay/mobile transport against the packaged app's real mobile gateway (127.0.0.1:4002).
// The relay uplink forwards every phone rpc frame to exactly this listener and returns its response
// verbatim (relay_uplink_client.ts: dispatchBaseUrl = the 4002 gateway), so a synthetic paired device
// here exercises the Mac half of relay delivery: pairing, revocation, allowlist, scoped reads, the
// session event stream, idempotent accepted sends and the transcript/attachment bytes a relay carries.
// Not exercised here (see the report): the relay hop itself and its outbox (the qualification fixture
// strips RHYTHM_RELAY_URLS, agent-server.mjs:221, so replicationEnabled() is false), the Electron
// remote-attach custody beyond its kill switch (main.mjs:173-178 forces it off for the synthetic actor),
// the phone UI, native audio, and a second physical Mac.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, rmSync } from 'node:fs';
import { API, ENGINE, OwnedRecords, expect, localRows, test, type ObservedApi } from './feature-test';
import { completedAssistants, engineMessages, expandRailGroup, requireDisposableFixture, textOf, openFixtureDb } from './helpers/w2-sessions-fixture';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';
import {
  GATEWAY, SyntheticDevice, bindDesktopAuthority, createOwnedProject, deleteOwnedProject, gatewayJson, gifBytes,
  removeOwnedDirectory, type GatewayError, type OwnedProject, type SseFrame,
} from './helpers/w3-relay-device';

type Session = { id: string; name: string; cwd: string; projectId: string | null; sdkSessionId: string | null; ownerUserId: number | null; profileId: string | null };
type Detail = { session: Session; messages: Array<{ role: string; rawText: string; sdkMessageId?: string | null }> };
type ListItem = { id: string; title: string; projectId?: string | null };
type EngineSession = { id: string; title: string };
type ShellRemote = { enabled: boolean; list(): Promise<{ state: string }>; connect(id: string): Promise<{ state: string }>;
  request(request: { method: string; path: string }): Promise<{ state: string }>;
  subscribe(id: string, onChunk: (chunk: string) => void, onEnd?: () => void): Promise<{ state: string; unsubscribe(): Promise<void> }> };

const titles = {
  attach: '[AI GAP:relay-remote-desktop-attach] a synthetic device pairs through the desktop, reads only allowlisted owned scope, streams events, and loses every access when revoked @tier:no-model',
  send: '[AI GAP:mobile-ai-relay-send-transcript] [AI GAP:mobile-audio-outbox-and-transcript-transport] [AI GAP:session-autonaming] [AI GAP:attachments-upload-render] [AI GAP:relay-remote-desktop-attach] a paired device\'s accepted prompt survives a dropped link once, in order, with a generated title and hosted attachment bytes @tier:no-model',
};

const placeholders = /^(|Untitled chat|Untitled session|Resumed|New session|(New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

function sessionIdsIn(value: unknown, ids = new Set<string>(), depth = 0): Set<string> {
  if (depth > 6 || value === null || typeof value !== 'object') return ids;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'sessionID' || key === 'sessionId') && typeof child === 'string') ids.add(child);
    else sessionIdsIn(child, ids, depth + 1);
  }
  return ids;
}
function frameType(frame: SseFrame): string {
  const value = frame.payload as { type?: unknown; payload?: { type?: unknown } };
  return String(value?.payload?.type ?? value?.type ?? '');
}

test(titles.attach, async ({ page }) => {
  // Regression caught: a pairing code redeemable for another Mac or twice; desktop-only routes (pairing codes,
  // device list, access) reachable on the phone listener; a desktop bearer accepted as a device credential;
  // a device reading a session outside its named project or forwarding a refused engine operation; an open
  // session stream that survives revocation; or Electron's remote-attach custody answering with its kill switch on.
  test.setTimeout(240_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w3-relay-attach');
  let desktop: ObservedApi | undefined;
  let device: SyntheticDevice | undefined;
  const projects: OwnedProject[] = [];
  let primary: unknown;
  try {
    desktop = await bindDesktopAuthority(page, sessions);
    const [projectA, projectB] = [await createOwnedProject(desktop, `${sessions.prefix} A`), await createOwnedProject(desktop, `${sessions.prefix} B`)];
    projects.push(projectA, projectB);
    const created = await desktop.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `${sessions.prefix} attach`, cwd: projectA.dir, projectId: projectA.id, profileId: 'coding-agent',
        modelMode: 'fixed', isolateWorktree: false }) });
    expect(created.status, 'owned desktop session').toBe(201);
    const session = await created.json() as Session;
    sessions.remember(session);
    expect(session).toMatchObject({ projectId: projectA.id, cwd: projectA.dir, ownerUserId: manifest.ownerUserId, sdkSessionId: expect.stringMatching(/^ses_/) });
    const sdk = session.sdkSessionId!;

    // The phone listener and the desktop listener describe the same Mac; the fixture advertises no relay.
    const phoneHealth = await gatewayJson('/mobile-gateway/health');
    const desktopHealth = await (await fetch(`${API}/mobile-gateway/health`)).json() as { hostId: string };
    expect(phoneHealth.status).toBe(200);
    expect(phoneHealth.body).toMatchObject({ status: 'ready', hostId: desktopHealth.hostId, features: expect.arrayContaining(['pairing', 'device-revocation', 'opencode-sse-proxy']) });
    expect(phoneHealth.body).not.toHaveProperty('relayUrl');

    // Desktop-only and non-gateway routes do not exist on the phone listener, whatever the credential.
    for (const [method, route] of [['POST', '/mobile-gateway/pairing-codes'], ['GET', '/mobile-gateway/devices'], ['GET', '/mobile-gateway/access'],
      ['POST', '/mobile-gateway/access/enable'], ['GET', '/agent-sessions'], ['GET', '/health']] as const) {
      const refused = await gatewayJson(route, { method });
      expect(refused.status, `${method} ${route} on the phone listener`).toBe(404);
      expect(refused.body).toEqual({ error: { code: 'NOT_FOUND', message: 'This route is not available on the mobile gateway.' } });
    }
    // Minting a pairing code needs the desktop's bearer AND its native human capability.
    const bearer = `Bearer ${readFileSync(manifest.syntheticActor!.tokenPath, 'utf8')}`;
    expect((await fetch(`${API}/mobile-gateway/pairing-codes`, { method: 'POST' })).status).toBe(401);
    const noCapability = await fetch(`${API}/mobile-gateway/pairing-codes`, { method: 'POST', headers: { authorization: bearer } });
    expect(noCapability.status, 'a bearer without the desktop capability cannot mint a pairing code').toBe(403);
    expect(localRows('SELECT id FROM mobile_pairing_codes WHERE user_id=? AND created_at > ?', manifest.ownerUserId,
      new Date(Date.now() - 5_000).toISOString())).toEqual([]);

    device = new SyntheticDevice(desktop);
    let pairingCode = '';
    const { offer, paired } = await device.pair(async candidate => {
      pairingCode = candidate.pairingCode;
      expect(Date.parse(candidate.expiresAt) - Date.now()).toBeGreaterThan(4 * 60_000);
      expect(candidate).not.toHaveProperty('relayUrl');
      const foreign = await gatewayJson('/mobile-gateway/pair', { method: 'POST', body: { pairingCode: candidate.pairingCode, hostId: randomUUID(), deviceName: device!.name } });
      expect(foreign.status, 'a code for this Mac must not pair a device to another host').toBe(403);
      expect((foreign.body as GatewayError).error.code).toBe('FORBIDDEN');
    });
    expect(paired).toMatchObject({ userId: manifest.ownerUserId, hostId: offer.hostId, features: expect.arrayContaining(['device-revocation']) });
    const replay = await gatewayJson('/mobile-gateway/pair', { method: 'POST', body: { pairingCode, hostId: offer.hostId, deviceName: `${device.name} replay` } });
    expect(replay.status, 'a pairing code is single-use').toBe(409);
    expect(localRows('SELECT id,name,user_id,revoked_at FROM mobile_devices WHERE name LIKE ?', `${device.name}%`))
      .toEqual([{ id: device.deviceId, name: device.name, user_id: manifest.ownerUserId, revoked_at: null }]);
    const listed = await desktop.json<Array<Record<string, unknown>>>('/mobile-gateway/devices');
    expect(listed.filter(row => row.id === device!.deviceId)).toEqual([expect.objectContaining({ name: device.name, userId: manifest.ownerUserId, revokedAt: null })]);
    expect(JSON.stringify(listed)).not.toMatch(/token|verifier/i);

    // Only a Device credential opens phone routes; the desktop's own bearer is not one.
    for (const authorization of [undefined, 'Device not-a-paired-token', bearer]) {
      const denied = await gatewayJson('/mobile-gateway/projects', { headers: authorization ? { authorization } : {} });
      expect(denied.status, `projects with ${authorization?.split(' ')[0] ?? 'no'} credential`).toBe(401);
    }
    const catalog = await device.fetch('/mobile-gateway/projects');
    expect(catalog.status).toBe(200);
    const visible = (catalog.body as { projects: Array<Record<string, unknown>> }).projects.filter(row => row.id === projectA.id || row.id === projectB.id);
    expect(visible).toHaveLength(2);
    expect(visible).toEqual(expect.arrayContaining([expect.objectContaining({ id: projectA.id, name: projectA.name }), expect.objectContaining({ id: projectB.id, name: projectB.name })]));
    for (const row of visible) expect(Object.keys(row).sort(), 'only opaque display metadata crosses the gateway').toEqual(['icon', 'id', 'name']);
    expect(catalog.text, 'a device never learns filesystem roots').not.toContain(projectA.dir);

    // Scoped reads: the owned session is visible only through its own project.
    const inA = await device.fetch('/mobile-gateway/opencode/experimental/session', { projectId: projectA.id });
    expect(inA.status).toBe(200);
    expect((inA.body as ListItem[]).filter(item => item.id === sdk)).toEqual([expect.objectContaining({ id: sdk, title: `${sessions.prefix} attach` })]);
    expect(inA.text).not.toContain(projectA.dir);
    const inB = await device.fetch('/mobile-gateway/opencode/experimental/session', { projectId: projectB.id });
    expect(inB.status).toBe(200);
    expect((inB.body as ListItem[]).map(item => item.id)).not.toContain(sdk);
    const transcriptA = await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message`, { projectId: projectA.id });
    expect(transcriptA.status).toBe(200);
    expect(transcriptA.body).toEqual([]);
    const crossProject = await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message`, { projectId: projectB.id });
    expect(crossProject.status, 'a session is not readable through another project').toBe(404);
    expect(await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message`, { projectId: randomUUID() })).toMatchObject({ status: 404 });
    expect(await device.fetch('/mobile-gateway/opencode/experimental/session', { projectId: projectA.id, headers: { 'x-rhythm-project-root': '/' } }))
      .toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN', message: 'Project roots are resolved from the registered Rhythm project' } } });
    for (const route of ['/mobile-gateway/opencode/global/event', '/mobile-gateway/opencode/config/providers', '/mobile-gateway/opencode/event']) {
      expect(await device.fetch(route, { projectId: projectA.id }), `${route} is not a mobile operation`)
        .toMatchObject({ status: 403, body: { error: { code: 'OPERATION_NOT_ALLOWED' } } });
    }
    const traversal = await device.fetch('/mobile-gateway/opencode/session/..%2F..%2Fglobal%2Fconfig/message', { projectId: projectA.id });
    expect([400, 403, 404], `opaque id traversal: ${traversal.text}`).toContain(traversal.status);

    // An open session stream closes when the desktop revokes the device; nothing reopens it.
    const stream = await device.stream(sdk, projectA.id);
    await device.revokeFromDesktop();
    await expect(Promise.race([stream.ended, new Promise(resolve => setTimeout(() => resolve('still-open'), 10_000))]),
      'revocation must close an already-open device stream').resolves.toBe('ended-by-server');
    for (const [route, projectId] of [['/mobile-gateway/projects', undefined], ['/mobile-gateway/opencode/experimental/session', projectA.id],
      [`/mobile-gateway/sessions/${sdk}/events`, projectA.id], [`/mobile-gateway/opencode/session/${sdk}/message`, projectA.id]] as const) {
      expect(await device.fetch(route, { projectId }), `${route} after revocation`)
        .toMatchObject({ status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked device token' } } });
    }
    expect((await desktop.json<Array<Record<string, unknown>>>('/mobile-gateway/devices')).filter(row => row.id === device!.deviceId))
      .toEqual([expect.objectContaining({ revokedAt: expect.any(String) })]);
    expect((await desktop.fetch(`/mobile-gateway/devices/${encodeURIComponent(device.deviceId!)}`, { method: 'DELETE' })).status, 'revocation is not repeatable').toBe(404);
    expect((await gatewayJson('/mobile-gateway/pair', { method: 'POST', body: { pairingCode, hostId: offer.hostId, deviceName: device.name } })).status,
      'a revoked device cannot re-pair with its spent code').toBe(409);

    // Kill switch: the qualification build runs Electron's remote-attach custody with RHYTHM_REMOTE_ATTACH=false;
    // every IPC entry must answer disabled rather than reach a relay or hold a grant.
    const custody = await page.evaluate(async () => {
      const remote = (window as unknown as { rhythmShell: { remoteEnvironments: ShellRemote } }).rhythmShell.remoteEnvironments;
      const subscribed = await remote.subscribe('ses_w3relaykillswitch', () => {});
      await subscribed.unsubscribe();
      return { list: await remote.list(), connect: await remote.connect('w3-relay-env'),
        request: await remote.request({ method: 'GET', path: '/mobile-gateway/health' }), subscribe: subscribed.state };
    });
    expect(custody).toEqual({ list: { state: 'disabled' }, connect: { state: 'disabled' }, request: { state: 'disabled' }, subscribe: 'disabled' });
  } catch (error) { primary = error; }
  finally {
    const errors: unknown[] = [];
    if (device) { try { await device.cleanup(); } catch (error) { errors.push(error); } }
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(error); }
    for (const project of projects) {
      try { if (desktop) await deleteOwnedProject(desktop, project); await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); }
    }
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned relay attach cleanup failed');
  }
});

test(titles.send, async ({ page }) => {
  // Regression caught: an accepted phone prompt lost or duplicated when its acknowledgement never arrives and the
  // phone retransmits (#1387); a stale retry after a newer prompt re-running or reordering the turn; a busy session
  // accepting a desktop-remote prompt; the device transcript disagreeing with the engine or carrying attachment
  // base64 (relay rpc frames ship these bodies verbatim); the mobile list showing a blank or stale title after the
  // engine names the chat (#1587); a device stream mixing in another session or repeating an event id.
  test.setTimeout(900_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w3-relay-send');
  let desktop: ObservedApi | undefined;
  let transport: ScriptedSessionTransport | undefined;
  let device: SyntheticDevice | undefined;
  let project: OwnedProject | undefined;
  let session: Session | undefined;
  const nonce = randomUUID().slice(0, 8);
  let primary: unknown;
  try {
    desktop = await bindDesktopAuthority(page, sessions);
    transport = new ScriptedSessionTransport(desktop);
    await transport.start(sessions.prefix);
    project = await createOwnedProject(desktop, `${sessions.prefix} project`);
    // Normal create route, deliberately untitled, so the engine's generated name is what every list must show.
    const created = await desktop.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '', cwd: project.dir, projectId: project.id, profileId: transport.profileId, modelMode: 'fixed', isolateWorktree: false }) });
    expect(created.status).toBe(201);
    session = await created.json() as Session;
    expect(session).toMatchObject({ cwd: project.dir, projectId: project.id, ownerUserId: manifest.ownerUserId, profileId: transport.profileId,
      sdkSessionId: expect.stringMatching(/^ses_/) });
    expect(placeholders.test(session.name.trim()), 'the session must start untitled').toBe(true);
    const sdk = session.sdkSessionId!;
    const dir = project.dir;
    device = new SyntheticDevice(desktop);
    await device.pair();

    // An untitled chat is never a blank row on the phone.
    const listTitle = async () => ((await device!.fetch('/mobile-gateway/opencode/experimental/session', { projectId: project!.id })).body as ListItem[]).find(item => item.id === sdk)?.title;
    expect(await listTitle()).toBe('Untitled chat');

    const model = { providerID: transport.providerId, modelID: transport.modelId };
    const body = (clientId: string, text: string, extra: Array<Record<string, unknown>> = []) => {
      device!.clientMessageIds.add(clientId);
      return { messageID: clientId, agent: transport!.profileId, model, parts: [{ type: 'text', text }, ...extra] };
    };
    const prompt = (clientId: string, text: string, extra: Array<Record<string, unknown>> = [], headers: Record<string, string> = {}) =>
      device!.fetch(`/mobile-gateway/opencode/session/${sdk}/prompt_async`, { method: 'POST', projectId: project!.id, body: body(clientId, text, extra), headers });

    // No-model guard for the title phase: the engine's title call uses the title agent's model, else small_model, else
    // a small model of the session's provider, else the keyless hosted `opencode` provider. The fixture disables that
    // provider (qualification_fixture.mjs), so no managed small_model can name it either and the title call must reach
    // the scripted transport. Regression caught: a no-model chat's title sent to OpenCode's hosted free model (the
    // 41f36c9d1c run: small_model "opencode/flint-40b-free", auxiliary=0, placeholder title).
    const route = JSON.parse(await titleRoute(dir)) as { smallModel: string | null; titleAgentModel: unknown; providers: string[] };
    expect(route.providers, 'the hosted keyless provider must be disabled in a no-model fixture').not.toContain('opencode');
    expect(route.providers).toContain(transport.providerId);
    expect([null, `${transport.providerId}/${transport.modelId}`], 'small_model must not route the title to a real model').toContain(route.smallModel);
    expect(route.titleAgentModel).toBeNull();

    // Turn 1: accepted, then the link drops before the phone sees the acknowledgement.
    const first = `${sessions.prefix} relay first ${nonce}`;
    const firstReply = `W3-RELAY-ONE-${nonce}`;
    const turn1 = transport.turn(first, firstReply, '', { hold: true });
    const c1 = `w3c1${nonce}`;
    const offline = await device.stream(sdk, project.id);
    await device.promptThenDropLink(sdk, project.id, body(c1, first), turn1.started);
    offline.close();
    expect(await offline.ended).toBe('closed-by-client');
    // Back online: the outbox retransmits the same record twice while the turn is still running.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const retry = await prompt(c1, first);
      expect(retry.status, `retransmit ${attempt + 1} of an accepted record: ${retry.text}`).toBe(204);
    }
    // A secondary desktop's remote prompt is refused while the session is busy, and reserves nothing.
    const busy = await prompt(`w3busy${nonce}`, `${sessions.prefix} busy ${nonce}`, [], { 'x-rhythm-client-capability': 'remote-attach-desktop-v1' });
    expect(busy).toMatchObject({ status: 409, body: { error: 'session_busy' } });
    expect(localRows('SELECT client_message_id FROM mobile_prompt_idempotency WHERE session_id=? AND client_message_id=?', sdk, `w3busy${nonce}`)).toEqual([]);

    const live = await device.stream(sdk, project.id);
    turn1.release();
    await expect.poll(async () => completedAssistants(await engineMessages(sdk, dir)).some(message => textOf(message).trim() === firstReply),
      { timeout: 90_000, message: `the scripted turn must complete once: ${transport.diagnostics()}` }).toBe(true);
    expect((await prompt(c1, first)).status, 'retransmit after completion').toBe(204);

    // Generated title: the engine names the chat from its first turn in the runner's title phase, after the answer
    // completes and before the session idles; the desktop adopts it. Wait for it before the next prompt, as the
    // phone would. A prompt sent inside that window left the chat untitled in the 9b8b116177 run (see report).
    let title = '';
    const engineTitle = async () => {
      const response = await fetch(`${ENGINE}/session/${encodeURIComponent(sdk)}?directory=${encodeURIComponent(dir)}`, { signal: AbortSignal.timeout(10_000) });
      return response.ok ? (await response.json() as EngineSession).title.trim() : '';
    };
    try {
      await expect.poll(async () => {
        title = await engineTitle();
        const name = (await desktop!.json<Detail>(`/agent-sessions/${session!.id}`)).session.name;
        return !placeholders.test(title) && name === title;
      }, { timeout: 60_000, message: `the engine must name the chat and the desktop adopt it: ${transport.diagnostics()}` }).toBe(true);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nat timeout: ${transport.diagnostics()} engine title=${JSON.stringify(title)}; title route: ${await titleRoute(dir)}`);
    }
    // The scripted transport answers every auxiliary call with this text: the title came from the engine's own
    // title call over the session's (scripted) model, not a prompt-derived fallback or a real small model.
    expect(title, 'the title came from the engine\'s own title call').toBe('Scripted transport');
    expect(transport.auxiliaryRequests).toBeGreaterThan(0);
    expect(await listTitle(), 'phone list right after the engine names the chat').toBe(title);

    // Turn 2 carries a GIF; then a stale retry of turn 1 arrives after it.
    const second = `${sessions.prefix} relay second ${nonce}`;
    const secondReply = `W3-RELAY-TWO-${nonce}`;
    transport.turn(second, secondReply, '', { hold: false });
    const gif = gifBytes(nonce);
    const base64 = gif.toString('base64');
    const c2 = `w3c2${nonce}`;
    const sent = await prompt(c2, second, [{ type: 'file', mime: 'image/gif', filename: `smoke-${nonce}.gif`, url: `data:image/gif;base64,${base64}` }]);
    expect(sent.status, `second prompt: ${sent.text}`).toBe(204);
    await expect.poll(async () => completedAssistants(await engineMessages(sdk, dir)).some(message => textOf(message).trim() === secondReply),
      { timeout: 90_000, message: `the second scripted turn must complete: ${transport.diagnostics()}` }).toBe(true);
    for (const clientId of [c1, c2]) expect((await prompt(clientId, clientId === c1 ? first : second)).status, `stale retry ${clientId}`).toBe(204);
    await new Promise(resolve => setTimeout(resolve, 2_000));

    // Exactly once, in order, at the engine, the transport, the reservations and the desktop mirror.
    const engine = await engineMessages(sdk, dir);
    const users = engine.filter(message => message.info.role === 'user');
    // A user turn may carry an automatic memory preface part; identify each by its own prompt text.
    const which = (text: string) => text.includes(first) ? 'first' : text.includes(second) ? 'second' : text;
    expect(users.map(message => which(textOf(message))), 'engine user turns, once each and in order').toEqual(['first', 'second']);
    const assistants = completedAssistants(engine);
    expect(assistants.map(message => textOf(message).trim())).toEqual([firstReply, secondReply]);
    expect(transport.turnLog.filter(text => text.includes(first))).toHaveLength(1);
    expect(transport.turnLog.filter(text => text.includes(second))).toHaveLength(1);
    expect(transport.unexpected).toEqual([]);
    expect(localRows('SELECT client_message_id,engine_message_id FROM mobile_prompt_idempotency WHERE session_id=? ORDER BY client_message_id', sdk))
      .toEqual([{ client_message_id: c1, engine_message_id: users[0].info.id }, { client_message_id: c2, engine_message_id: users[1].info.id }]);
    await expect.poll(async () => (await desktop!.json<Detail>(`/agent-sessions/${session!.id}`)).messages
      .filter(message => message.role === 'input').map(message => [which(message.rawText), message.sdkMessageId]),
    { timeout: 30_000, message: 'the desktop mirror must hold each accepted prompt once' }).toEqual([['first', users[0].info.id], ['second', users[1].info.id]]);
    const outputs = (await desktop.json<Detail>(`/agent-sessions/${session.id}`)).messages.filter(message => message.role === 'output').map(message => message.rawText.trim());
    expect(outputs).toEqual([firstReply, secondReply]);

    // The device transcript (what a relay rpc frame carries) agrees with the engine and holds no attachment bytes.
    const transcript = await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message`, { projectId: project.id });
    expect(transcript.status).toBe(200);
    const deviceMessages = transcript.body as Array<{ info: { id: string; role: string } }>;
    expect(deviceMessages.map(message => message.info.id)).toEqual(engine.map(message => message.info.id));
    expect(transcript.text, 'attachment bytes must not ride the device/relay transcript').not.toContain(base64.slice(0, 2_048));
    const stored = localRows('SELECT parts_json FROM agent_session_messages WHERE session_id=? AND role=?', session.id, 'input')
      .map(row => String(row.parts_json)).find(parts => parts.includes(second));
    expect(stored, 'mirrored second prompt').toBeDefined();
    expect(stored).not.toContain(base64.slice(0, 2_048));
    const artifactId = stored!.match(/"url":"\/artifacts\/([a-f0-9-]{36})"/)?.[1];
    expect(artifactId, 'the mirror must host the GIF as an artifact reference').toBeDefined();
    expect(transcript.text).toContain(`/artifacts/${artifactId}`);
    const artifact = await fetch(`${GATEWAY}/mobile-gateway/artifacts/${artifactId}`, { headers: device.headers(project.id), signal: AbortSignal.timeout(20_000) });
    expect(artifact.status, 'the paired device fetches the hosted bytes on the artifact path').toBe(200);
    expect(Buffer.from(await artifact.arrayBuffer()).equals(gif)).toBe(true);
    expect((await fetch(`${GATEWAY}/mobile-gateway/artifacts/${artifactId}`)).status).toBe(401);
    expect(localRows('SELECT session,project,size,checksum FROM media_artifacts WHERE id=?', artifactId))
      .toEqual([{ session: session.id, project: project.id, size: gif.length, checksum: createHash('sha256').update(gif).digest('hex') }]);
    // Without a configured uplink nothing may queue for a relay (outbox growth stays zero).
    expect(localRows(`SELECT seq FROM relay_outbox WHERE pk=? OR pk IN (SELECT id FROM agent_session_messages WHERE session_id=?)`, session.id, session.id)).toEqual([]);

    // The live stream carried only this session, each event id at most once.
    live.close();
    const foreign = live.frames.filter(frame => !frameType(frame).startsWith('server.') && [...sessionIdsIn(frame.payload)].some(id => id !== sdk));
    expect(foreign, 'device stream must stay narrowed to its session').toEqual([]);
    expect(live.frames.some(frame => sessionIdsIn(frame.payload).has(sdk)), 'the device stream must carry the session\'s live events').toBe(true);
    const ids = live.frames.map(frame => frame.id).filter((id): id is string => Boolean(id));
    expect(ids.length - new Set(ids).size, 'no event id is delivered twice on one stream').toBe(0);

    // The generated title survives the second turn: engine, desktop API, rail (after reload), and both phone lists agree.
    expect(await engineTitle(), 'a later turn never renames the chat').toBe(title);
    expect((await desktop.json<Detail>(`/agent-sessions/${session.id}`)).session.name).toBe(title);
    expect(await listTitle()).toBe(title);
    const chats = await device.fetch('/mobile-gateway/chat-catalog', { projectId: project.id });
    expect(chats.status).toBe(200);
    expect((chats.body as ListItem[]).filter(item => item.id === sdk)).toEqual([expect.objectContaining({ title, projectId: project.id })]);
    await page.reload();
    await expandRailGroup(page, project.id);
    await expect(page.getByTestId(`session-${session.id}`)).toContainText(title);
    expect(await listTitle(), 'phone list after the desktop reload').toBe(title);
  } catch (error) { primary = error; }
  finally {
    const errors: unknown[] = [];
    if (device) { try { await device.cleanup(session?.sdkSessionId ? [session.sdkSessionId] : []); } catch (error) { errors.push(error); } }
    if (desktop && session && project) {
      try {
        if (!page.isClosed()) await page.goto('rhythm://app/index.html#/tools/agent-tools');
        for (const row of localRows('SELECT id,cwd,owner_user_id,sdk_session_id FROM agent_sessions WHERE cwd=?', project.dir)) {
          expect(row, 'cleanup ownership guard').toMatchObject({ id: session.id, cwd: project.dir, owner_user_id: manifest.ownerUserId, sdk_session_id: session.sdkSessionId });
          expect((await desktop.fetch(`/agent-sessions/${session.id}/hard`, { method: 'DELETE' })).status).toBe(204);
        }
        expect(localRows('SELECT id FROM agent_sessions WHERE cwd=?', project.dir)).toEqual([]);
        cleanupProjectArtifacts(manifest, session.id, project.id);
      } catch (error) { errors.push(error); }
    }
    if (desktop && project) { try { await deleteOwnedProject(desktop, project); } catch (error) { errors.push(error); } }
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(error); } }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (project && errors.length === 0) { try { await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); } }
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned relay send cleanup failed');
  }
});

/** Which model the engine's title call would use (title agent model, else small_model, else a provider default), as JSON. */
async function titleRoute(dir: string): Promise<string> {
  try {
    const query = `?directory=${encodeURIComponent(dir)}`;
    const [config, agents, providers] = await Promise.all([`${ENGINE}/config${query}`, `${ENGINE}/agent${query}`, `${ENGINE}/config/providers${query}`]
      .map(url => fetch(url, { signal: AbortSignal.timeout(10_000) }).then(response => response.ok ? response.json() : null)));
    const titleAgent = Array.isArray(agents) ? (agents as Array<{ name?: string; model?: unknown }>).find(agent => agent.name === 'title') : undefined;
    return JSON.stringify({ smallModel: (config as { small_model?: unknown } | null)?.small_model ?? null, titleAgent: Boolean(titleAgent),
      titleAgentModel: titleAgent?.model ?? null, providers: ((providers as { providers?: Array<{ id: string }> } | null)?.providers ?? []).map(provider => provider.id) });
  } catch (error) { return JSON.stringify({ unreadable: error instanceof Error ? error.name : typeof error }); }
}

/** Exact removal of the GIF artifact this case's session hosted (project-scoped, nonce bytes). */
function cleanupProjectArtifacts(manifest: ReturnType<typeof requireDisposableFixture>, sessionId: string, projectId: string) {
  const rows = localRows('SELECT id,project,session,mime,checksum,storage_key FROM media_artifacts WHERE session=?', sessionId);
  if (!rows.length) return;
  const db = openFixtureDb(manifest.dbPath);
  const files: string[] = [];
  try {
    for (const row of rows) {
      expect(row).toMatchObject({ session: sessionId, project: projectId, mime: 'image/gif', storage_key: expect.stringMatching(/^[a-f0-9]{2}\/[a-f0-9]{64}$/) });
      expect(db.prepare('SELECT id FROM media_artifacts WHERE storage_key=?').all(row.storage_key), 'never remove a shared blob').toEqual([{ id: row.id }]);
      expect(db.prepare('DELETE FROM media_artifacts WHERE id=? AND session=? AND checksum=?').run(row.id, sessionId, row.checksum).changes).toBe(1);
      files.push(`${manifest.fixtureRoot}/media-artifacts/${String(row.storage_key)}`);
    }
  } finally { db.close(); }
  for (const file of files) {
    expect(file.startsWith(`${manifest.fixtureRoot}/media-artifacts/`)).toBe(true);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    expect(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()).toBe(true);
    rmSync(file);
  }
  expect(localRows('SELECT id FROM media_artifacts WHERE session=?', sessionId)).toEqual([]);
}
