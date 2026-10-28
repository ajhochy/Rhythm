// Real engine-generated question and permission requests on an owned session, driven by the
// tool-calling loopback transport: no model call, the packaged engine runs the tools itself.
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WebSocket as PlaywrightSocket } from '@playwright/test';
import { API, OwnedRecords, assertResponse, expect, localRows, responseFor, test, type Row } from './feature-test';
import { completedAssistants, engineMessages, requireDisposableFixture, textOf } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, enginePending, questionArgs, within } from './helpers/w2-questions-transport';

type TransportProbe = { sockets: WebSocket[]; blocked: boolean; refused: number };
type ProbeWindow = Window & { __w2QuestionsProbe?: TransportProbe };
type ObservedSocket = { sent: string[]; received: string[]; closed: boolean };
type Pending = { sessionId: string; permissionID: string; tool: string; patterns: string[]; directory: string };

test('[AI GAP:agent-permissions-questions-approvals] engine-generated question and permission cards send one canonical reply each, continue the turn, and a permission missed during a disconnect is answered once after reconnect @tier:no-model', async ({ page }) => {
  // Regression caught: a real `question.asked` / `permission.asked` never reaches a card (#1382 hang), the card's
  // reply goes to a non-canonical route/id or is sent twice, the blocked tool never resumes, a permission raised
  // while the socket is down is lost (no rehydrate) or rendered twice after reconnect, or a resolved card reappears.
  test.setTimeout(420_000);
  requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w2-questions');
  const observed: ObservedSocket[] = [];
  const onSocket = (socket: PlaywrightSocket) => {
    const url = new URL(socket.url());
    if (url.host !== new URL(API).host || url.pathname !== '/ws/agents') return;
    const entry: ObservedSocket = { sent: [], received: [], closed: false };
    socket.on('framesent', frame => entry.sent.push(String(frame.payload)));
    socket.on('framereceived', frame => entry.received.push(String(frame.payload)));
    socket.on('close', () => { entry.closed = true; });
    observed.push(entry);
  };
  const replies: Array<{ path: string; body: unknown }> = [];
  const onRequest = (request: import('@playwright/test').Request) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /\/(question|permissions)\//.test(pathname)) replies.push({ path: pathname, body: request.postDataJSON() });
  };
  let probe: { dispose(): Promise<void> } | undefined;
  let transport: ToolScriptedTransport | undefined;
  try {
    page.on('websocket', onSocket);
    page.on('request', onRequest);
    // ponytail: the reconnect spec's inert WebSocket wrapper: it records the app's own /ws/agents sockets so the
    // test can close them, and while `blocked` points reconnects at a refused port. Backoff, resubscribe and
    // pending-decision rehydration stay product code.
    probe = await page.addInitScript(() => {
      const Native = window.WebSocket;
      const state: TransportProbe = { sockets: [], blocked: false, refused: 0 };
      (window as ProbeWindow).__w2QuestionsProbe = state;
      window.WebSocket = new Proxy(Native, {
        construct(target, args: ConstructorParameters<typeof WebSocket>) {
          const agents = new URL(String(args[0]), location.href).pathname === '/ws/agents';
          if (agents && state.blocked) {
            state.refused += 1;
            const refused = Reflect.construct(target, ['ws://127.0.0.1:9/']) as WebSocket;
            // Chromium fails a CSP-blocked connect with `error` only; a real refused connection is `error` then
            // `close` (1006). Supply that close so the product's close-driven backoff keeps retrying.
            let nativeClose = false;
            refused.addEventListener('close', () => { nativeClose = true; });
            refused.addEventListener('error', () => setTimeout(() => {
              if (!nativeClose) refused.dispatchEvent(new CloseEvent('close', { code: 1006, wasClean: false }));
            }, 0));
            return refused;
          }
          const socket = Reflect.construct(target, args) as WebSocket;
          if (agents) state.sockets.push(socket);
          return socket;
        },
      });
    });
    await sessions.open();
    transport = new ToolScriptedTransport(sessions.api!);
    await transport.start(sessions.prefix);
    // `question` must be enabled for the engine to offer the tool; `read: ask` makes the engine raise a permission.
    await transport.permit({ '*': 'deny', question: 'allow', read: 'ask' });
    const workdir = await mkdtemp('/private/tmp/rhythm-w2-questions-');
    sessions.directory = workdir;
    const probeFile = path.join(workdir, 'probe.txt');
    await writeFile(probeFile, `PROBE-CONTENT ${transport.nonce}\n`);

    const created = await sessions.api!.fetch('/agent-sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: transport.profileId, cwd: workdir, name: `${sessions.prefix} decisions`, modelMode: 'fixed', permissionMode: 'default' }),
    });
    expect(created.status, 'the scripted session must start').toBe(201);
    const session = await created.json() as Row & { cwd: string };
    sessions.remember(session);
    const pinned = await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }),
    });
    expect(pinned.status, 'the scripted model must pin onto the session').toBe(200);

    await page.reload();
    await page.getByTestId(`session-${session.id}`).click();
    await expect(page.getByTestId('composer-input')).toBeEnabled();
    const transcript = page.getByTestId('transcript');
    const sdkSessionId = async () => {
      await expect.poll(() => localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', session.id)[0]?.s ?? null,
        { message: 'the turn must bind a real engine session' }).toEqual(expect.stringMatching(/^ses_/));
      return String(localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', session.id)[0].s);
    };

    // --- Question: the engine's own Question service raises it; the card answers through the callId route.
    const questionText = `Which color for ${transport.nonce}?`;
    const question = transport.script(`${sessions.prefix} QUESTION`, {
      tool: { name: 'question', args: questionArgs(questionText, ['Blue', 'Green']) }, reply: `Q-DONE ${transport.nonce}` });
    await page.getByTestId('composer-input').fill(question.prompt);
    await page.getByTestId('composer-send').click();
    await within(question.started, transport, 'the question turn reaching the receiver');
    const sdk = await sdkSessionId();
    await expect.poll(async () => (await enginePending('question', workdir)).filter(item => item.sessionID === sdk).map(item => item.tool?.callID),
      { timeout: 30_000, message: 'the engine must block the question tool on a pending request' }).toEqual([question.callId]);
    const questionCard = page.getByTestId('question-card');
    await expect(questionCard).toHaveCount(1, { timeout: 30_000 });
    await expect(questionCard).toContainText(questionText);
    const askedFrames = observed.map(entry => entry.received.filter(frame => frame.includes('"question.asked"') && frame.includes(question.callId!)).length);
    expect(Math.max(...askedFrames), 'the bridge broadcasts the live ask once per socket').toBe(1);
    await questionCard.getByRole('radio', { name: /^Blue/ }).check();
    const questionReply = responseFor(page, 'POST', `/agent-sessions/${session.id}/question/${question.callId}/reply`);
    await questionCard.getByTestId('question-answer').click();
    const answered = await questionReply;
    await assertResponse(answered, 'POST', `/agent-sessions/${session.id}/question/${question.callId}/reply`, 204);
    expect(answered.request().postDataJSON(), 'one canonical answer array per question').toEqual({ answers: [['Blue']] });
    await expect(questionCard).toHaveCount(0);
    // The engine resumed the very tool call with exactly the chosen answer, once.
    expect(await within(question.answered, transport, 'the question tool result')).toContain(`"${questionText}"="Blue"`);
    await expect(transcript.getByText(`Q-DONE ${transport.nonce}`, { exact: true })).toHaveCount(1, { timeout: 30_000 });
    await expect.poll(async () => completedAssistants(await engineMessages(sdk, workdir)).some(message => textOf(message).trim() === `Q-DONE ${transport!.nonce}`),
      { timeout: 30_000, message: 'the engine must complete the continued turn' }).toBe(true);
    const questionPart = (await engineMessages(sdk, workdir)).flatMap(message => message.parts).find(part => part.type === 'tool' && part.tool === 'question');
    expect(questionPart?.state).toMatchObject({ status: 'completed', metadata: { answers: [['Blue']] } });
    expect((await enginePending('question', workdir)).filter(item => item.sessionID === sdk)).toEqual([]);

    // --- Permission raised while the renderer is disconnected: only rehydration can show it.
    const permission = transport.script(`${sessions.prefix} PERMISSION`, {
      tool: { name: 'read', args: { filePath: probeFile } }, reply: `P-DONE ${transport.nonce}`, hold: true });
    await page.getByTestId('composer-input').fill(permission.prompt);
    await page.getByTestId('composer-send').click();
    await within(permission.started, transport, 'the permission turn reaching the receiver');
    const outageStart = observed.length;
    const closed = await page.evaluate(() => {
      const state = (window as ProbeWindow).__w2QuestionsProbe!;
      state.blocked = true;
      let count = 0;
      for (const socket of state.sockets) if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) { socket.close(4000, 'smoke controlled disconnect'); count += 1; }
      return count;
    });
    expect(closed).toBeGreaterThan(0);
    await expect.poll(() => observed.every(entry => entry.closed), { message: 'every session socket must close' }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__w2QuestionsProbe!.refused), { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(page.getByTestId('connection-status')).toContainText('Session service unavailable', { timeout: 15_000 });

    permission.release();
    const pendingRoute = `/agent-sessions/${encodeURIComponent(session.id)}/pending-permissions`;
    await expect.poll(async () => (await sessions.api!.json<Pending[]>(pendingRoute)).length,
      { timeout: 30_000, message: 'the engine must raise the read permission while the renderer is offline' }).toBe(1);
    const [ask] = await sessions.api!.json<Pending[]>(pendingRoute);
    expect(ask).toMatchObject({ sessionId: session.id, tool: 'read', patterns: [expect.stringMatching(/(^|\/)probe\.txt$/)] });
    expect((await enginePending('permission', workdir)).filter(item => item.sessionID === sdk).map(item => item.id)).toEqual([ask.permissionID]);
    expect(await page.evaluate(() => (window as ProbeWindow).__w2QuestionsProbe!.sockets.filter(socket => socket.readyState === WebSocket.OPEN).length),
      'the ask happened with no live socket').toBe(0);
    await expect(page.getByTestId('permission-card')).toHaveCount(0);

    await page.evaluate(() => { (window as ProbeWindow).__w2QuestionsProbe!.blocked = false; });
    await expect.poll(() => observed.slice(outageStart).some(entry => !entry.closed
      && entry.sent.some(frame => frame.includes('"session.subscribe"') && frame.includes(`"${session.id}"`))),
    { timeout: 45_000, message: 'the reconnected socket must resubscribe this session' }).toBe(true);
    await expect(page.getByTestId('connection-status')).not.toContainText('unavailable', { timeout: 20_000 });
    const permissionCard = page.getByTestId('permission-card');
    await expect(permissionCard, 'the missed ask is rehydrated into exactly one card').toHaveCount(1, { timeout: 30_000 });
    await expect(permissionCard).toContainText('read');
    await expect(permissionCard).toContainText('probe.txt');

    const permissionRoute = `/agent-sessions/${session.id}/permissions/${ask.permissionID}/reply`;
    const permissionReply = responseFor(page, 'POST', permissionRoute);
    await permissionCard.getByTestId('permission-allow-once').click();
    const allowed = await permissionReply;
    await assertResponse(allowed, 'POST', permissionRoute, 204);
    expect(allowed.request().postDataJSON()).toMatchObject({ reply: 'once' });
    await expect(permissionCard).toHaveCount(0);
    expect(await within(permission.answered, transport, 'the read tool result'), 'the approved read ran on the real file')
      .toContain(`PROBE-CONTENT ${transport.nonce}`);
    await expect(transcript.getByText(`P-DONE ${transport.nonce}`, { exact: true })).toHaveCount(1, { timeout: 30_000 });
    expect(await sessions.api!.json<Pending[]>(pendingRoute)).toEqual([]);
    expect((await enginePending('permission', workdir)).filter(item => item.sessionID === sdk)).toEqual([]);

    // Exactly one reply per request, one provider dispatch per prompt, one continuation per tool call.
    await page.waitForTimeout(2_000);
    expect(replies, 'each card sent exactly one canonical reply').toEqual([
      { path: `/agent-sessions/${session.id}/question/${question.callId}/reply`, body: { answers: [['Blue']] } },
      { path: permissionRoute, body: expect.objectContaining({ reply: 'once' }) },
    ]);
    for (const step of [question, permission]) {
      expect(step.requests, `${step.prompt} reached the provider once`).toBe(1);
      expect(step.results, `${step.prompt} resumed once`).toHaveLength(1);
    }
    expect(transport.unexpected, 'no prompt was re-dispatched').toEqual([]);

    // Resolved requests never come back: reload rehydrates nothing and keeps one copy of each reply.
    await page.reload();
    await page.getByTestId(`session-${session.id}`).click();
    for (const reply of [`Q-DONE ${transport.nonce}`, `P-DONE ${transport.nonce}`]) await expect(transcript.getByText(reply, { exact: true })).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByTestId('question-card')).toHaveCount(0);
    await expect(page.getByTestId('permission-card')).toHaveCount(0);
  } finally {
    const cleanupErrors: unknown[] = [];
    page.off('websocket', onSocket);
    page.off('request', onRequest);
    if (probe) {
      try { await probe.dispose(); await page.goto('rhythm://app/index.html#/tasks'); await page.reload(); } catch (error) { cleanupErrors.push(error); }
    }
    try { await sessions.cleanup(); } catch (error) { cleanupErrors.push(error); }
    if (transport) {
      try { await transport.cleanup(); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'owned question/permission qualification cleanup failed');
  }
});
