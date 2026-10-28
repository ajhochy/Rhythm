// Coordinator runs whose engine children do real scripted work (no model): a child and its
// specialist raise real `question.asked` requests, or a child stays busy mid-turn while the
// primary conversation keeps working. Run rows come from the shared CoordinatorRunFixture
// (only the dispatch receipt is seeded); every child turn is a real WebSocket input to the
// real engine through the tool-calling loopback transport.
import type { Page } from '@playwright/test';
import { API, ENGINE, assertResponse, expect, expectOwnedApiErrorLine, localRows, responseFor, test, type ObservedApi, type OwnedRecords } from './feature-test';
import { ensurePrimaryForPrivateActor, openExistingPrimary, openRuns } from './primary-read';
import { CoordinatorRunFixture, type CoordinatorRun, type SeededRun } from './helpers/coordinator-run-fixture';
import { openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, engineBusy, enginePending, questionArgs, within, type ScriptStep } from './helpers/w2-questions-transport';

type Root = { id: string; project_id?: unknown };
type DispatchWindow = Window & { __w2QuestionsSocket?: WebSocket; __w2QuestionsErrors?: string[] };
type History = { kind: string; messages: Array<{ role: string; rawText: string }> };

const runItem = (page: Page, objective: string) => page.getByTestId('coordinator-runs').locator('li').filter({ hasText: objective });

async function refreshRuns(page: Page) {
  const pending = responseFor(page, 'POST', '/coordinator-conversations/runs');
  await page.getByTestId('coordinator-refresh').click();
  await assertResponse(await pending, 'POST', '/coordinator-conversations/runs', 200);
}

/** One owned harness: primary root, seeded runs, scripted transport, page dispatch socket, exact cleanup. */
class Harness {
  root!: Root;
  api!: ObservedApi;
  fixture!: CoordinatorRunFixture;
  transport!: ToolScriptedTransport;
  cwd = '';
  readonly steps: ScriptStep[] = [];
  readonly dispatched = new Set<string>();
  private rootModel?: Record<string, unknown>;
  private socketOpen = false;

  constructor(readonly page: Page, readonly sessions: OwnedRecords) {}

  async open() {
    requireDisposableFixture();
    await this.sessions.open();
    await ensurePrimaryForPrivateActor(this.page, this.sessions.api!);
    this.transport = new ToolScriptedTransport(this.sessions.api!);
    await this.transport.start('[smoke] w2-questions coordinator');
    await this.transport.permit({ '*': 'deny', question: 'allow', read: 'ask' });
    const opened = await openExistingPrimary(this.page);
    this.root = opened.root as Root;
    this.api = opened.api;
    this.cwd = String(localRows('SELECT cwd FROM agent_sessions WHERE id=?', this.root.id)[0].cwd);
    this.fixture = new CoordinatorRunFixture(this.root, this.api);
  }

  /** Seed dispatched runs, then reopen so the UI's conversation revision includes their goals. */
  async seed(specs: Parameters<CoordinatorRunFixture['seed']>[0]) {
    const runs = await this.fixture.seed(specs);
    await this.page.reload();
    expect((await openExistingPrimary(this.page)).root.id).toBe(this.root.id);
    await openRuns(this.page);
    return runs;
  }

  /** Pin the primary root to the scripted model so its foreground turns never reach a real model. */
  async pinRoot() {
    this.rootModel = localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id)[0];
    // An earlier spec's removed smoke transport can be the backfilled baseline; PATCH rightly refuses to re-pin it.
    if (/^smoke-transport-/.test(String(this.rootModel.provider_id ?? '')))
      this.rootModel = { ...this.rootModel, provider_id: null, model_id: null };
    const pinned = await this.api.fetch(`/agent-sessions/${encodeURIComponent(this.root.id)}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: this.transport.providerId, modelId: this.transport.modelId }) });
    expect(pinned.status, 'the primary root must pin the scripted model').toBe(200);
    expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id))
      .toEqual([{ model_mode: 'fixed', provider_id: this.transport.providerId, model_id: this.transport.modelId }]);
  }

  async openSocket() {
    await this.page.evaluate(apiBase => new Promise<void>((resolve, reject) => {
      const holder = window as DispatchWindow;
      const socket = new WebSocket(`${apiBase.replace(/^http/, 'ws')}/ws/agents`);
      holder.__w2QuestionsErrors = [];
      socket.addEventListener('message', event => {
        try { const frame = JSON.parse(String(event.data)) as { type?: string }; if (frame.type === 'error') holder.__w2QuestionsErrors!.push(String(event.data)); } catch { /* not JSON */ }
      });
      socket.addEventListener('open', () => { holder.__w2QuestionsSocket = socket; resolve(); }, { once: true });
      socket.addEventListener('error', () => reject(new Error('the packaged WebSocket could not connect to the real API')), { once: true });
    }), API);
    this.socketOpen = true;
  }

  /** A real session.input frame for an owned run session, bound to the scripted profile and model. */
  async prompt(sessionId: string, step: ScriptStep) {
    this.dispatched.add(sessionId);
    const { profileId, providerId, modelId } = this.transport;
    await this.page.evaluate(frame => {
      const socket = (window as DispatchWindow).__w2QuestionsSocket;
      if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('the owned dispatch socket is not open');
      socket.send(JSON.stringify(frame));
    }, { v: 1, type: 'session.input', id: sessionId, data: step.prompt, agent: profileId, profileId, modelOverride: { providerId, modelId } });
    await within(step.started, this.transport, `${step.prompt} reaching the receiver`);
  }

  async socketErrors(): Promise<string[]> {
    return this.page.evaluate(() => (window as DispatchWindow).__w2QuestionsErrors ?? []);
  }

  script(prompt: string, options: Parameters<ToolScriptedTransport['script']>[1]) {
    const step = this.transport.script(`${this.fixture.marker} ${prompt} ${this.transport.nonce}`, options);
    this.steps.push(step);
    return step;
  }

  sdk(sessionId: string): string {
    const value = localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', sessionId)[0]?.s;
    expect(value, `${sessionId} must be bound to a real engine session`).toEqual(expect.stringMatching(/^ses_/));
    return String(value);
  }

  waitingNotices() {
    return localRows(`SELECT body FROM agent_notifications WHERE title='Rhythm needs you' AND body LIKE ? ORDER BY id`, `${this.fixture.marker} %`)
      .map(row => String(row.body));
  }

  async cleanup() {
    const errors: unknown[] = [];
    const attempt = async (work: () => unknown) => { try { await work(); } catch (error) { errors.push(error); } };
    await attempt(() => this.page.goto('rhythm://app/index.html#/tasks'));
    if (this.socketOpen) await attempt(() => this.page.evaluate(() => {
      const holder = window as DispatchWindow;
      holder.__w2QuestionsSocket?.close();
      delete holder.__w2QuestionsSocket;
      delete holder.__w2QuestionsErrors;
    }));
    if (this.fixture) {
      // The product Stop claims a still-dispatched row before it aborts the engine child, so no
      // completion wake (a root model turn) can follow from cleanup.
      for (const run of this.fixture.runs) await attempt(async () => {
        if (this.fixture.delegation(run.delegationId)?.status !== 'dispatched') return;
        const stopped = await this.api.fetch('/coordinator-conversations/runs/cancel', { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: this.root.id, projectId: this.root.project_id, goalId: run.goalId }) });
        expect(stopped.status, 'cleanup Stop of an owned run').toBe(200);
      });
      for (const step of this.steps) step.release();
      for (const id of this.dispatched) await attempt(async () => {
        const sdk = localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', id)[0]?.s;
        if (typeof sdk !== 'string' || !sdk) return;
        const removed = await fetch(`${ENGINE}/session/${encodeURIComponent(sdk)}?directory=${encodeURIComponent(this.cwd)}`,
          { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
        expect(removed.status, `owned engine run session ${sdk} removal`).toBe(200);
      });
      await attempt(() => {
        const marker = this.fixture.marker;
        expect(marker).toMatch(/^\[smoke\] coordinator runs [a-f0-9]{8}$/);
        const db = openFixtureDb(requireDisposableFixture().dbPath);
        try {
          db.prepare(`DELETE FROM agent_notifications WHERE title='Rhythm needs you' AND body LIKE ?`).run(`${marker} %`);
        } finally { db.close(); }
        expect(this.waitingNotices()).toEqual([]);
      });
      // Stop marks the run child Aborted; that session.updated makes the renderer reread the run sessions
      // while fixture.cleanup deletes their rows, so a read can lose the race with this test's own delete.
      const ownerUserId = requireDisposableFixture().ownerUserId;
      for (const run of this.fixture.runs) for (const id of [run.childSessionId, run.specialistId]) {
        // ponytail: up to the renderer's four parallel detail reads per deleted owned session.
        if (id) for (let read = 0; read < 4; read += 1)
          expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${id}?transcriptLimit=50 — AgentSession not found { authUserId: ${ownerUserId} }`);
      }
      await attempt(() => this.fixture.cleanup());
    }
    if (this.rootModel) await attempt(async () => {
      const restored = await this.api.fetch(`/agent-sessions/${encodeURIComponent(this.root.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMode: this.rootModel!.model_mode, providerId: this.rootModel!.provider_id, modelId: this.rootModel!.model_id }) });
      expect(restored.status, 'the primary root model must be restored').toBe(200);
      expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', this.root.id)).toEqual([this.rootModel]);
    });
    if (this.transport) await attempt(() => this.transport.cleanup());
    if (errors.length) throw new AggregateError(errors, 'owned coordinator question qualification cleanup failed');
  }
}

test('[AI GAP:coordinator-run-needs-you-stop-restart] a run whose engine child asks for a real permission and whose specialist asks a real question shows Needs you, opens to its card, and confirmed Stop withdraws both with no completion report @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: "Needs you" not derived from the bridge's real pending asks (or from the wrong run tree),
  // the run opening somewhere its approval card is not answerable, Stop cancelling only the child while the
  // specialist keeps its live ask, a stale approval/question card staying actionable after Stop, Stop touching a
  // sibling run's ask, the waiting bell firing more than once per ask, or a cancelled run still waking the Coordinator.
  test.setTimeout(300_000);
  const harness = new Harness(page, sessions);
  try {
    await harness.open();
    const [target, sibling] = await harness.seed([{ status: 'running', specialistTokens: 5 }, { status: 'running' }]);
    type Ask = { step: ScriptStep; kind: 'permission' | 'question'; text: string; label: string };
    const asks = new Map<string, Ask>();
    await harness.openSocket();
    // The read never runs (it is stopped while waiting), so the probe path is never created.
    const probe = `${harness.cwd}/w2-questions-${harness.transport.nonce}.txt`;
    for (const [label, kind, sessionId] of [['target child', 'permission', target.childSessionId],
      ['target specialist', 'question', target.specialistId!], ['sibling child', 'question', sibling.childSessionId]] as const) {
      const text = `${label} ${harness.transport.nonce}: proceed?`;
      const tool = kind === 'permission' ? { name: 'read', args: { filePath: probe } } : { name: 'question', args: questionArgs(text, ['Yes', 'No']) };
      const step = harness.script(`ASK ${label}`, { tool, reply: 'UNUSED' });
      asks.set(sessionId, { step, kind, text, label });
      await harness.prompt(sessionId, step);
    }
    /** Run sessions whose tool the engine itself still holds blocked on a person. */
    const waiting = async () => {
      const [questions, permissions] = await Promise.all([enginePending('question', harness.cwd), enginePending('permission', harness.cwd)]);
      return [...asks.entries()].filter(([id, ask]) => ask.kind === 'question'
        ? questions.some(item => item.sessionID === harness.sdk(id) && item.tool?.callID === ask.step.callId)
        : permissions.some(item => item.sessionID === harness.sdk(id) && item.permission === 'read')).map(([id]) => id);
    };
    await expect.poll(waiting, { timeout: 45_000, message: `every run session must block on its own real ask (${(await harness.socketErrors()).join(' ')})` })
      .toEqual([...asks.keys()]);
    // The interactive child's permission is a visible ask through the session route (not auto-resolved).
    const pendingRoute = `/agent-sessions/${encodeURIComponent(target.childSessionId)}/pending-permissions`;
    expect(await harness.api.json<Array<{ tool: string }>>(pendingRoute)).toEqual([expect.objectContaining({ tool: 'read' })]);
    await expect.poll(async () => (await harness.fixture.list()).filter(run => run.objective.startsWith(harness.fixture.marker)).map(run => [run.goalId, run.status]),
      { timeout: 20_000, message: 'a run waiting on a person is Needs you' }).toEqual([[target.goalId, 'needs_you'], [sibling.goalId, 'needs_you']]);
    await refreshRuns(page);
    for (const run of [target, sibling]) {
      const item = runItem(page, run.objective);
      await expect(item.getByTestId('coordinator-run-open').locator('strong')).toHaveText('Needs you — open to answer');
      await expect(item.getByTestId('coordinator-run-stop')).toBeVisible();
    }
    // The in-app bell gets exactly one waiting notice per delegated session that asked.
    expect(harness.waitingNotices().sort()).toEqual([`${target.objective} child is waiting for your approval.`,
      `${target.objective} specialist is waiting for your answer.`, `${sibling.objective} child is waiting for your answer.`].sort());

    // Open run reaches the waiting child, whose real approval card is actionable there.
    const openChild = async (run: SeededRun) => {
      const detail = responseFor(page, 'GET', `/agent-sessions/${run.childSessionId}`);
      // Selecting an engine-bound session rehydrates its pending asks from the API and engine lists.
      const rehydrated = responseFor(page, 'GET', `/agent-sessions/${run.childSessionId}/pending-permissions`);
      await page.getByTestId('coordinator-run-open').filter({ hasText: run.objective }).click();
      await assertResponse(await detail, 'GET', `/agent-sessions/${run.childSessionId}`, 200);
      await assertResponse(await rehydrated, 'GET', `/agent-sessions/${run.childSessionId}/pending-permissions`, 200);
      // Positive proof the run's own child is the selected transcript: its real prompt is shown.
      await expect(page.getByTestId('transcript').getByText(asks.get(run.childSessionId)!.step.prompt, { exact: true })).toHaveCount(1, { timeout: 20_000 });
    };
    const backToRuns = async () => { expect((await openExistingPrimary(page)).root.id).toBe(harness.root.id); await openRuns(page); };
    await openChild(target);
    const approval = page.getByTestId('permission-card');
    await expect(approval).toHaveCount(1, { timeout: 30_000 });
    await expect(approval).toContainText('read');
    await expect(approval.getByTestId('permission-allow-once')).toBeEnabled();
    await backToRuns();

    const reportsBefore = harness.fixture.rootMessageIds();
    const item = runItem(page, target.objective);
    await item.getByTestId('coordinator-run-stop').click();
    const cancelled = responseFor(page, 'POST', '/coordinator-conversations/runs/cancel');
    await item.getByTestId('coordinator-run-stop-confirm').click();
    const response = await cancelled;
    await assertResponse(response, 'POST', '/coordinator-conversations/runs/cancel', 200);
    const body = await response.json() as { kind: string; runs: CoordinatorRun[] };
    expect(body.runs.find(run => run.goalId === target.goalId)).toMatchObject({ status: 'cancelled', reported: false });
    expect(body.runs.find(run => run.goalId === sibling.goalId), 'Stop leaves a sibling run waiting').toMatchObject({ status: 'needs_you' });
    await expect(item.getByTestId('coordinator-run-open').locator('strong')).toHaveText('Stopped');
    await expect(item.getByTestId('coordinator-run-stop')).toHaveCount(0);

    // Withdrawn in the engine: the child's permission and the specialist's question are gone and both turns
    // aborted; the sibling's question is untouched.
    const targetIds = [target.childSessionId, target.specialistId!];
    await expect.poll(waiting, { timeout: 30_000, message: 'Stop must withdraw every ask in the stopped run tree' }).toEqual([sibling.childSessionId]);
    expect(await harness.api.json<unknown[]>(pendingRoute), 'no approval remains for the stopped child').toEqual([]);
    for (const id of targetIds) await expect.poll(() => engineBusy(harness.sdk(id), harness.cwd), { timeout: 30_000, message: `${id} must be aborted` }).toBe(false);
    expect(await engineBusy(harness.sdk(sibling.childSessionId), harness.cwd), 'the sibling child is still blocked on its ask').toBe(true);
    expect(harness.fixture.delegation(target.delegationId)).toMatchObject({ status: 'cancelled', notified_at: null });
    expect(harness.fixture.delegation(sibling.delegationId)).toMatchObject({ status: 'dispatched', notified_at: null });

    // No stale affordance: the stopped child reopens with no approval card; the sibling's question card is still live.
    await openChild(target);
    // A negative check: give any late rehydration time to (wrongly) resurrect the withdrawn card.
    await page.waitForTimeout(2_000);
    await expect(page.getByTestId('permission-card')).toHaveCount(0);
    await expect(page.getByTestId('question-card')).toHaveCount(0);
    await backToRuns();
    await openChild(sibling);
    await expect(page.getByTestId('question-card')).toHaveCount(1, { timeout: 30_000 });
    await expect(page.getByTestId('question-card')).toContainText(asks.get(sibling.childSessionId)!.text);
    await backToRuns();

    // Nothing follows a Stop: no answer reached the withdrawn tools, no report, no wake, no further bell.
    await page.waitForTimeout(3_000);
    for (const id of targetIds) expect(asks.get(id)!.step.results, `${asks.get(id)!.label} was never answered`).toEqual([]);
    for (const { step } of asks.values()) expect(step.requests, `${step.prompt} dispatched once`).toBe(1);
    expect(harness.fixture.rootMessageIds(), 'a stopped run must never deliver a completion report').toEqual(reportsBefore);
    expect(harness.fixture.delegation(target.delegationId)).toMatchObject({ status: 'cancelled', notified_at: null });
    expect(harness.waitingNotices()).toHaveLength(3);
    const runs = (await harness.fixture.list()).filter(run => run.objective.startsWith(harness.fixture.marker));
    expect(runs.map(run => [run.goalId, run.status, run.reported])).toEqual([[target.goalId, 'cancelled', false], [sibling.goalId, 'needs_you', false]]);
  } finally {
    await harness.cleanup();
  }
});

// Restart with a waiting run is not covered here: packaged.restart() also restarts the engine, and the engine
// keeps pending questions only in memory, so no ask survives to be rehydrated. Restart membership/report
// dedupe is proven by packaged-coordinator-multi-run.spec.ts; the native macOS banner is outside Playwright.

test('[AI GAP:rhythm-primary-entry-and-journal] a busy Coordinator child does not freeze the primary chat, and a populated journal reloads in order @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: a dispatched delegation (busy child) blocks or queues the primary composer, a primary
  // send is routed to the child or re-dispatched, the busy run changes status because of primary traffic, or a
  // populated canonical history reloads duplicated, reordered or truncated.
  test.setTimeout(300_000);
  const harness = new Harness(page, sessions);
  try {
    await harness.open();
    await harness.pinRoot();
    const history = async () => {
      const response = await harness.api.fetch('/coordinator-conversations/history', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: harness.root.id, projectId: harness.root.project_id, limit: 50 }) });
      expect(response.status).toBe(200);
      const body = await response.json() as History;
      expect(body.kind).toBe('history');
      // Only this test's nonce rows: an earlier case may already have populated the durable root.
      return body.messages.map(message => [message.role, message.rawText.trim()]).filter(([, text]) => text.includes(harness.transport.nonce));
    };
    const commands: string[] = [];
    const onRequest = (request: import('@playwright/test').Request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/coordinator-conversations/message')
        commands.push(String((request.postDataJSON() as { commandKey?: unknown }).commandKey));
    };
    page.on('request', onRequest);
    const turns: Array<[string, string]> = [];
    const send = async (label: string) => {
      const step = harness.script(`JOURNAL ${label}`, { text: `${label} reply ${harness.transport.nonce}`, hold: false });
      const accepted = responseFor(page, 'POST', '/coordinator-conversations/message');
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      await page.getByTestId('composer-input').fill(step.prompt);
      await page.getByTestId('composer-send').click();
      const response = await accepted;
      await assertResponse(response, 'POST', '/coordinator-conversations/message', 200);
      expect(await response.json()).toMatchObject({ kind: 'foreground_accepted' });
      turns.push(['input', step.prompt], ['output', `${label} reply ${harness.transport.nonce}`]);
      await expect.poll(async () => (await history()), { timeout: 45_000,
        message: `the primary must answer ${label} (${harness.transport.diagnostics()})` }).toEqual(turns);
      return step;
    };
    const ownTexts = () => turns.map(([, text]) => text);
    const expectTranscript = async () => {
      const transcript = page.getByTestId('transcript');
      for (const text of ownTexts()) await expect(transcript.getByText(text, { exact: true })).toHaveCount(1, { timeout: 20_000 });
      const rendered = await transcript.innerText();
      const positions = ownTexts().map(text => rendered.indexOf(text));
      expect(positions, 'primary transcript order').toEqual([...positions].sort((left, right) => left - right));
    };

    // Populate the canonical journal with two real (scripted) primary turns, then reload and reopen.
    const early = [await send('first'), await send('second')];
    await expectTranscript();
    await page.reload();
    expect((await openExistingPrimary(page)).root.id).toBe(harness.root.id);
    await expectTranscript();
    expect((await history()), 'reload keeps the journal exact').toEqual(turns);

    // A dispatched run is seeded on the now-populated root; its child goes busy mid-turn in the real
    // engine (first chunk streamed, turn held open).
    const [run] = await harness.seed([{ status: 'running' }]);
    await expectTranscript();
    expect((await history()), 'seeding a run leaves the journal history exact').toEqual(turns);
    await harness.openSocket();
    const busy = harness.script('CHILD BUSY', { text: `child working ${harness.transport.nonce}`, hold: true });
    await harness.prompt(run.childSessionId, busy);
    await expect.poll(() => engineBusy(harness.sdk(run.childSessionId), harness.cwd), { timeout: 20_000 }).toBe(true);
    await refreshRuns(page);
    await expect(runItem(page, run.objective).getByTestId('coordinator-run-open').locator('strong')).toHaveText('Running');

    // The primary still accepts, dispatches and answers an ordinary message while the child is busy.
    const during = await send('during busy child');
    await expectTranscript();
    expect(await engineBusy(harness.sdk(run.childSessionId), harness.cwd), 'the child is still mid-turn').toBe(true);
    expect(harness.transport.activeTurns, 'only the held child turn is open at the provider').toBe(1);
    const listed = (await harness.fixture.list()).find(item => item.goalId === run.goalId);
    expect(listed, 'primary traffic never changes the busy run').toMatchObject({ status: 'running', reported: false });
    expect(harness.fixture.delegation(run.delegationId)).toMatchObject({ status: 'dispatched', notified_at: null });
    for (const step of [...early, during, busy]) expect(step.requests, `${step.prompt} dispatched once`).toBe(1);
    expect(harness.transport.unexpected).toEqual([]);
    // One durable foreground command per send, each accepted, in journal order around the untouched delegation.
    expect(commands).toHaveLength(3);
    expect(new Set(commands).size, 'each send is its own command, never a replayed key').toBe(3);
    const journal = localRows(`SELECT command_key,kind,json_extract(replay_json,'$.state') AS state FROM coordinator_conversation_commands
      WHERE root_session_id=? AND (command_key IN (?,?,?) OR command_key=?) ORDER BY journal_ordinal`,
    harness.root.id, ...commands, run.delegateCommandKey);
    const foreground = (key: string) => ({ command_key: key, kind: 'foreground', state: 'accepted' });
    expect(journal).toEqual([foreground(commands[0]), foreground(commands[1]),
      { command_key: run.delegateCommandKey, kind: 'delegate_goal', state: 'dispatched' }, foreground(commands[2])]);
    page.off('request', onRequest);
  } finally {
    await harness.cleanup();
  }
});
