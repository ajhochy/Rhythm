// Coordinator run needs-you answering, Stop racing a server-side completion, restart with a waiting run, and
// the renderer side of agent notifications (bell row vs native-host request), against the real packaged app.
// No model: child turns are real engine turns on the tool-calling loopback transport; run rows are seeded
// dispatch receipts (CoordinatorRunFixture). The native host's own OS banner is not observable over CDP
// (fuses block main-process hooks), so these tests assert exactly what the renderer hands that host via
// `rhythm:agent-notifications` — the only input main uses to raise or withdraw a banner.
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { API, assertResponse, expect, localRows, responseFor, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { ensurePrimaryForPrivateActor, openExistingPrimary, openRuns } from './primary-read';
import { CoordinatorRunFixture, type CoordinatorRun, type SeededRun } from './helpers/coordinator-run-fixture';
import { openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { engineBusy, enginePending, questionArgs, within, type ScriptStep } from './helpers/w2-questions-transport';
import { RunNoticeHarness, armDuplicate, bellRows, duplicatesDelivered, expectHandledError, injectFrame, installNoticeProbe,
  noticeEvents, type NativeNoticeEvent } from './helpers/w4-sessions-run-notices';

const status = (page: Page, objective: string) =>
  page.getByTestId('coordinator-runs').locator('li').filter({ hasText: objective }).getByTestId('coordinator-run-open').locator('strong');
const asksFor = (events: NativeNoticeEvent[] | null, sessionId: string) =>
  (events ?? []).filter(event => event.type === 'ask' && event.family === 'question' && event.sessionId === sessionId);
const resolvesFor = (events: NativeNoticeEvent[] | null, sessionId: string) =>
  (events ?? []).filter(event => event.type === 'resolve' && event.family === 'question' && event.sessionId === sessionId);

/** The engine's own pending question ids for one run session's scripted call. */
async function engineAsks(harness: RunNoticeHarness, sessionId: string, step: ScriptStep) {
  const sdk = harness.sdk(sessionId);
  return (await enginePending('question', harness.cwd)).filter(item => item.sessionID === sdk && item.tool?.callID === step.callId).map(item => item.id);
}

async function openRunChild(harness: RunNoticeHarness, run: SeededRun) {
  const detail = responseFor(harness.page, 'GET', `/agent-sessions/${run.childSessionId}`);
  await harness.page.getByTestId('coordinator-run-open').filter({ hasText: run.objective }).click();
  await assertResponse(await detail, 'GET', `/agent-sessions/${run.childSessionId}`, 200);
}

test('[AI GAP:coordinator-run-needs-you-stop-restart] [AI GAP:notification-push-native-presentation] answering an opened waiting run\'s card resumes that child; each wait raises one bell row and one native ask (never a second push banner), re-observation adds none, and answer or Stop withdraws the native ask @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: the answered card not reaching the run's own blocked tool (or reaching it twice), the
  // child not resuming after the answer, the run staying "Needs you" after it resumed, an answer completing
  // or reporting the run, the renderer forwarding a sessionId-bearing waiting notice to main as a `push`
  // (a second, unclickable banner beside the native ask banner), a re-delivered notice frame, a rehydrated
  // ask or the bridge's question recovery poll raising another bell row / native ask / durable notice, and an
  // answered or Stop-withdrawn ask whose native request is never withdrawn (a stale banner that opens nothing).
  test.setTimeout(480_000);
  const probe = await installNoticeProbe(page);
  const harness = new RunNoticeHarness(page, sessions);
  try {
    await harness.open('w4 run notices');
    await harness.pinRoot();
    const [answerRun, stopRun] = await harness.seed([{ status: 'running' }, { status: 'running' }]);
    const A = answerRun.childSessionId, B = stopRun.childSessionId;
    const nonce = harness.transport.nonce;
    const answerText = `answer run ${nonce}: proceed?`, stopText = `stop run ${nonce}: proceed?`;
    const answer = harness.script('ASK answer run', { tool: { name: 'question', args: questionArgs(answerText, ['Yes', 'No']) }, reply: 'UNUSED' });
    const revoke = harness.script('ASK stop run', { tool: { name: 'question', args: questionArgs(stopText, ['Yes', 'No']) }, reply: 'UNUSED' });
    const resumed = harness.held.hold(answer, `answer run resumed ${nonce}`);
    const bodyA = `${answerRun.objective} child is waiting for your answer.`;
    const bodyB = `${stopRun.objective} child is waiting for your answer.`;
    const reportsBefore = harness.fixture.rootMessageIds();
    await harness.openSocket();
    await harness.prompt(A, answer);
    // B's real notice frame is delivered to the renderer's socket twice.
    await armDuplicate(page, `${stopRun.objective} child`);
    await harness.prompt(B, revoke);

    await expect.poll(async () => [(await engineAsks(harness, A, answer)).length, (await engineAsks(harness, B, revoke)).length],
      { timeout: 45_000, message: `both run children must block on their real question (${(await harness.socketErrors()).join(' ')})` }).toEqual([1, 1]);
    await expect.poll(async () => (await harness.fixture.list()).filter(run => run.objective.startsWith(harness.fixture.marker)).map(run => [run.goalId, run.status]),
      { timeout: 20_000 }).toEqual([[answerRun.goalId, 'needs_you'], [stopRun.goalId, 'needs_you']]);
    await expect.poll(() => harness.waitingNotices().map(row => row.body).sort(), { timeout: 20_000 }).toEqual([bodyA, bodyB].sort());
    const notices = harness.waitingNotices();
    await expect.poll(() => duplicatesDelivered(page), { message: 'the real waiting frame must be re-delivered once' }).toBe(1);
    await expect.poll(async () => { const events = await noticeEvents(page); return [asksFor(events, A).length, asksFor(events, B).length]; },
      { timeout: 20_000, message: 'each waiting ask is handed to the native host' }).toEqual([1, 1]);
    for (const body of [bodyA, bodyB]) await expect.poll(() => bellRows(page, body), { timeout: 20_000 }).toBe(1);
    const [askA] = asksFor(await noticeEvents(page), A), [askB] = asksFor(await noticeEvents(page), B);

    // Re-observation: open A twice (each select rehydrates its pending asks) and outlast several 1.5s recovery polls.
    await openRunChild(harness, answerRun);
    await harness.backToRuns();
    await openRunChild(harness, answerRun);
    await expect(page.getByTestId('question-card')).toHaveCount(1, { timeout: 30_000 });
    await page.waitForTimeout(5_000);
    const observed = await noticeEvents(page);
    expect([asksFor(observed, A), asksFor(observed, B)], 'a duplicate observation never re-raises a native ask').toEqual([[askA], [askB]]);
    expect((observed ?? []).filter(event => event.type === 'push' && event.body?.includes(harness.fixture.marker)),
      'a waiting notice must never also become a push banner request').toEqual([]);
    expect(harness.waitingNotices(), 'no further durable notice').toEqual(notices);

    // Answer A from its opened card: the very blocked call gets exactly this answer and the child resumes mid-turn.
    const card = page.getByTestId('question-card');
    await expect(card).toContainText(answerText);
    await card.getByRole('radio', { name: /^Yes/ }).check();
    const replyRoute = `/agent-sessions/${A}/question/${answer.callId}/reply`;
    const replied = responseFor(page, 'POST', replyRoute);
    await card.getByTestId('question-answer').click();
    const reply = await replied;
    await assertResponse(reply, 'POST', replyRoute, 204);
    expect(reply.request().postDataJSON()).toEqual({ answers: [['Yes']] });
    await expect(card).toHaveCount(0);
    await within(resumed.streamed, harness.transport, 'the answered child resuming its turn');
    expect(resumed.answers, 'the engine continued the answered tool once, with the chosen answer').toEqual([expect.stringContaining(`"${answerText}"="Yes"`)]);
    await expect(page.getByTestId('transcript').getByText(resumed.text, { exact: true })).toHaveCount(1, { timeout: 30_000 });
    expect(await engineBusy(harness.sdk(A), harness.cwd), 'the answered child is running its continued turn').toBe(true);
    expect(await engineAsks(harness, A, answer)).toEqual([]);
    await expect.poll(async () => resolvesFor(await noticeEvents(page), A), { timeout: 20_000 })
      .toEqual([{ v: 1, type: 'resolve', family: 'question', sessionId: A, requestId: askA.requestId }]);
    await harness.backToRuns();
    await harness.refreshRuns();
    await expect(status(page, answerRun.objective), 'a resumed run no longer needs the person').toHaveText('Running');
    await expect(status(page, stopRun.objective)).toHaveText('Needs you — open to answer');
    expect(harness.fixture.delegation(answerRun.delegationId), 'answering never completes or reports the run').toMatchObject({ status: 'dispatched', notified_at: null });

    // Revocation: Stop withdraws B's ask; the native host is told to withdraw exactly that request.
    const stopItem = page.getByTestId('coordinator-runs').locator('li').filter({ hasText: stopRun.objective });
    await stopItem.getByTestId('coordinator-run-stop').click();
    const cancelled = responseFor(page, 'POST', '/coordinator-conversations/runs/cancel');
    await stopItem.getByTestId('coordinator-run-stop-confirm').click();
    await assertResponse(await cancelled, 'POST', '/coordinator-conversations/runs/cancel', 200);
    await expect(status(page, stopRun.objective)).toHaveText('Stopped');
    await expect.poll(async () => resolvesFor(await noticeEvents(page), B), { timeout: 20_000 })
      .toEqual([{ v: 1, type: 'resolve', family: 'question', sessionId: B, requestId: askB.requestId }]);
    await expect.poll(() => engineAsks(harness, B, revoke), { timeout: 30_000 }).toEqual([]);
    await openRunChild(harness, stopRun);
    await page.waitForTimeout(2_000);
    await expect(page.getByTestId('question-card'), 'a withdrawn ask leaves no answerable card').toHaveCount(0);
    await harness.backToRuns();

    // Nothing extra after either resolution. The bell keeps its history row (it is a log, not the live ask).
    await page.waitForTimeout(3_000);
    const final = await noticeEvents(page);
    expect([asksFor(final, A).length, asksFor(final, B).length, resolvesFor(final, A).length, resolvesFor(final, B).length]).toEqual([1, 1, 1, 1]);
    for (const body of [bodyA, bodyB]) expect(await bellRows(page, body), `${body} stays one bell row`).toBe(1);
    expect(harness.waitingNotices()).toEqual(notices);
    expect(harness.fixture.rootMessageIds(), 'no completion report reached the Coordinator').toEqual(reportsBefore);
    expect(harness.fixture.delegation(stopRun.delegationId)).toMatchObject({ status: 'cancelled', notified_at: null });
    for (const step of [answer, revoke]) expect(step.requests, `${step.prompt} dispatched once`).toBe(1);
    expect(harness.transport.unexpected).toEqual([]);
  } finally {
    try { await harness.cleanup(); } finally { await probe.dispose(); }
  }
});

test('[AI GAP:notification-push-native-presentation] malformed agent notifications raise nothing, a hostile frame is ignored, and a re-delivered push frame yields one bell row and one native banner request @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: the notify route persisting/broadcasting an empty, non-string, oversized or unparseable
  // notice; the renderer showing or forwarding a frame with a missing/non-numeric id or non-string title; and a
  // duplicate delivery of the same server notification raising a second bell row or a second native banner.
  const probe = await installNoticeProbe(page);
  const nonce = randomUUID().slice(0, 8);
  const title = `[smoke] w4 notice ${nonce}`;
  const owned = () => localRows('SELECT id,title,body FROM agent_notifications WHERE title LIKE ? OR body LIKE ? ORDER BY id', `%${nonce}%`, `%${nonce}%`);
  try {
    await sessions.open();
    const api = sessions.api!;
    const { ownerUserId } = requireDisposableFixture();
    const post = (body: string) => api.fetch('/notifications/agent', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const malformed: Array<[string, string]> = [
      [JSON.stringify({ title: '', body: `${nonce} empty title` }), 'title is required'],
      [JSON.stringify({ title: 7, body: `${nonce} numeric title` }), 'title is required'],
      [JSON.stringify({ title, body: '   ' }), 'body is required'],
      [JSON.stringify({ title, body: `${nonce} ${'x'.repeat(200)}` }), 'body must be 200 characters or fewer'],
      [JSON.stringify({ title: `${title} ${'y'.repeat(200)}`, body: `${nonce} long title` }), 'title must be 200 characters or fewer'],
      [`{"title":"${title}","body":`, 'Malformed JSON request body'],
    ];
    for (const [body, message] of malformed) {
      expectHandledError('BAD_REQUEST', 'POST', '/notifications/agent', message, ownerUserId);
      const response = await post(body);
      expect(response.status, message).toBe(400);
      expect(await response.json()).toEqual({ error: { code: 'BAD_REQUEST', message } });
    }
    const id = 2_000_000_000 + Math.floor(Math.random() * 1_000_000);
    for (const frame of [
      { v: 1, type: 'notification.push', id: String(id), title: `${title} string id`, body: `${nonce} hostile` },
      { v: 1, type: 'notification.push', title: `${title} no id`, body: `${nonce} hostile` },
      { v: 1, type: 'notification.push', id, title: 7, body: `${nonce} hostile` },
    ]) await injectFrame(page, JSON.stringify(frame));
    await page.waitForTimeout(1_500);
    expect(owned(), 'nothing malformed was persisted').toEqual([]);
    expect(await bellRows(page, nonce), 'nothing malformed reached the bell').toBe(0);
    expect((await noticeEvents(page) ?? []).filter(event => event.type === 'push'), 'nothing malformed reached the native host').toEqual([]);

    await armDuplicate(page, `${nonce} valid`);
    const created = await post(JSON.stringify({ title, body: `${nonce} valid` }));
    expect(created.status).toBe(201);
    const row = await created.json() as { id: number };
    expect(owned()).toEqual([{ id: row.id, title, body: `${nonce} valid` }]);
    await expect.poll(() => duplicatesDelivered(page), { message: 'the real frame must be re-delivered once' }).toBe(1);
    await expect.poll(() => bellRows(page, `${nonce} valid`), { timeout: 20_000 }).toBe(1);
    await page.waitForTimeout(1_000);
    expect(await bellRows(page, `${nonce} valid`), 'a duplicate delivery adds no bell row').toBe(1);
    expect((await noticeEvents(page) ?? []).filter(event => event.type === 'push'), 'exactly one native banner request')
      .toEqual([{ v: 1, type: 'push', id: row.id, title, body: `${nonce} valid` }]);
  } finally {
    const rows = owned();
    if (rows.length) {
      const db = openFixtureDb(requireDisposableFixture().dbPath);
      try {
        for (const item of rows) {
          expect(item.title, 'refuse to delete a foreign notification').toBe(title);
          expect(db.prepare('DELETE FROM agent_notifications WHERE id=? AND title=?').run(item.id, title).changes).toBe(1);
        }
      } finally { db.close(); }
    }
    expect(owned()).toEqual([]);
    await probe.dispose();
    await page.goto('rhythm://app/index.html#/tasks');
    await page.reload();
  }
});

test('[AI GAP:coordinator-run-needs-you-stop-restart] confirming Stop on a run that already finished or failed server-side keeps its real outcome: no cancel rewrite, no lost or extra report @tier:no-model', async ({ page, sessions }) => {
  // Regression caught (Stop racing completion): Stop rewriting a delivered or failed result to "cancelled",
  // un-reporting a finished run, the card staying on a stale Running/Stopping state or showing "Stopped" for a
  // run that finished, an error leaving the Stop button live, or the Stop touching a sibling run.
  await sessions.open();
  await ensurePrimaryForPrivateActor(page, sessions.api!);
  const { root, api } = await openExistingPrimary(page);
  await openRuns(page);
  const fixture = new CoordinatorRunFixture(root, api);
  const { ownerUserId, dbPath } = requireDisposableFixture();
  try {
    const [finished, failed, sibling] = await fixture.seed([{ status: 'running', totalTokens: 30 }, { status: 'running' }, { status: 'running' }]);
    const refreshed = responseFor(page, 'POST', '/coordinator-conversations/runs');
    await page.getByTestId('coordinator-refresh').click();
    await assertResponse(await refreshed, 'POST', '/coordinator-conversations/runs', 200);
    for (const run of [finished, failed, sibling]) await expect(status(page, run.objective)).toHaveText('Running');
    const reportsBefore = fixture.rootMessageIds();

    /** The row says Running and the confirmation is open when the run reaches its terminal state server-side. */
    const stopAfter = async (run: SeededRun, land: () => void, terminal: string, label: string) => {
      const item = page.getByTestId('coordinator-runs').locator('li').filter({ hasText: run.objective });
      await item.getByTestId('coordinator-run-stop').click();
      await expect(item).toContainText('Stop this run? Commits already on its branch are kept.');
      land();
      const landed = fixture.delegation(run.delegationId);
      const message = `delegation is already ${terminal} — nothing to cancel`;
      expectHandledError('BAD_REQUEST', 'POST', '/coordinator-conversations/runs/cancel', message, ownerUserId);
      const cancel = responseFor(page, 'POST', '/coordinator-conversations/runs/cancel');
      const reconcile = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === '/coordinator-conversations/runs', { timeout: 20_000 });
      await item.getByTestId('coordinator-run-stop-confirm').click();
      const response = await cancel;
      await assertResponse(response, 'POST', '/coordinator-conversations/runs/cancel', 400);
      expect(await response.json()).toEqual({ error: { code: 'BAD_REQUEST', message } });
      await assertResponse(await reconcile, 'POST', '/coordinator-conversations/runs', 200);
      await expect(status(page, run.objective)).toHaveText(label);
      await expect(item.getByTestId('coordinator-run-stop')).toHaveCount(0);
      expect(fixture.delegation(run.delegationId), 'Stop must not rewrite a terminal outcome').toEqual(landed);
    };

    // Completion won and was reported (the product's notified end state) while the row still showed Running.
    await stopAfter(finished, () => {
      const db = openFixtureDb(dbPath);
      try {
        const now = new Date().toISOString();
        expect(db.prepare(`UPDATE agent_async_delegations SET status='notified', completion_text=?, completed_at=?, notified_at=?, updated_at=?
          WHERE id=? AND child_session_id=? AND parent_session_id=? AND status='dispatched'`)
          .run(`${finished.objective} result`, now, now, now, finished.delegationId, finished.childSessionId, root.id).changes).toBe(1);
      } finally { db.close(); }
    }, 'notified', 'Finished');
    await expect(page.getByTestId('coordinator-runs').locator('li').filter({ hasText: finished.objective }).locator('small'))
      .toContainText('reported in chat');
    // The child failed (the product's own dispatch-failure write) while the row still showed Running.
    await stopAfter(failed, () => fixture.markDispatchFailed(failed), 'failed', 'Failed');

    const listed = (await fixture.list()).filter(run => run.objective.startsWith(fixture.marker));
    const byGoal = (id: string) => listed.find(run => run.goalId === id) as CoordinatorRun;
    expect(byGoal(finished.goalId)).toMatchObject({ status: 'finished', reported: true, usage: { totalTokens: 30 } });
    expect(byGoal(failed.goalId)).toMatchObject({ status: 'failed', reported: false });
    expect(byGoal(sibling.goalId), 'a sibling is untouched').toMatchObject({ status: 'running', reported: false });
    expect(fixture.delegation(sibling.delegationId)).toMatchObject({ status: 'dispatched', notified_at: null });
    await expect(page.getByTestId('coordinator-runs').locator('li').filter({ hasText: sibling.objective }).getByTestId('coordinator-run-stop')).toBeVisible();
    await page.waitForTimeout(2_000);
    expect(fixture.rootMessageIds(), 'a refused Stop adds no Coordinator message').toEqual(reportsBefore);
  } finally {
    await fixture.cleanup();
  }
});

test('[AI GAP:coordinator-run-needs-you-stop-restart] [AI GAP:notification-push-native-presentation] quitting and relaunching with a run waiting on a person re-raises no durable notice, bell row, native ask or report @tier:no-model', async ({ page, sessions, packaged }) => {
  // Regression caught: restart recovery (bridge question recovery, run rehydration, waking-claim redelivery)
  // writing a second "Rhythm needs you" notice for an ask already notified, replaying the persisted notice into
  // the bell more than once, raising a native ask for an ask the restarted engine no longer holds, or treating
  // the interrupted child as completed and reporting it to the Coordinator.
  // The engine keeps pending questions in memory, so an ask cannot survive the relaunch; the run must then read
  // as Running (never a phantom Needs you), and if a future engine persists asks, their re-registration must
  // still not add a durable notice.
  test.setTimeout(720_000);
  const harness = new RunNoticeHarness(page, sessions);
  let probe: { dispose(): Promise<void> } | undefined;
  try {
    await harness.open('w4 run restart');
    await harness.pinRoot();
    const [run] = await harness.seed([{ status: 'running' }]);
    const text = `restart run ${harness.transport.nonce}: proceed?`;
    const step = harness.script('ASK restart run', { tool: { name: 'question', args: questionArgs(text, ['Yes', 'No']) }, reply: 'UNUSED' });
    await harness.openSocket();
    await harness.prompt(run.childSessionId, step);
    await expect.poll(async () => (await engineAsks(harness, run.childSessionId, step)).length, { timeout: 45_000 }).toBe(1);
    const body = `${run.objective} child is waiting for your answer.`;
    await expect.poll(() => harness.waitingNotices().map(row => row.body), { timeout: 20_000 }).toEqual([body]);
    await expect.poll(() => bellRows(page, body), { timeout: 20_000 }).toBe(1);
    await expect.poll(async () => (await harness.fixture.list()).find(item => item.goalId === run.goalId)?.status, { timeout: 20_000 }).toBe('needs_you');
    const notices = harness.waitingNotices();
    const reportsBefore = harness.fixture.rootMessageIds();
    const delegationBefore = harness.fixture.delegation(run.delegationId);

    const next = await packaged.restart();
    harness.page = next;
    probe = await installNoticeProbe(next);
    await waitForSignedIn(next);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await next.goto('rhythm://app/index.html#/agents');
    await next.reload();
    await waitForSignedIn(next);
    // Outlast the bridge's 1.5s question recovery poll and its 10s engine health poll.
    await next.waitForTimeout(12_000);

    const pending = await engineAsks(harness, run.childSessionId, step);
    expect(harness.waitingNotices(), 'restart must not write another notice for the same wait').toEqual(notices);
    expect(await bellRows(next, body), 'restart must not replay the notice into the bell twice').toBeLessThanOrEqual(1);
    expect(asksFor(await noticeEvents(next), run.childSessionId).length, 'a native ask only for an ask the engine still holds')
      .toBe(pending.length ? 1 : 0);
    expect((await noticeEvents(next) ?? []).filter(event => event.type === 'push' && event.body?.includes(harness.fixture.marker))).toEqual([]);
    expect(harness.fixture.delegation(run.delegationId), 'restart must not complete, fail or report the interrupted run').toEqual(delegationBefore);
    expect(harness.fixture.rootMessageIds(), 'restart must not deliver a completion report').toEqual(reportsBefore);
    const expected = pending.length ? 'needs_you' : 'running';
    expect((await harness.fixture.list()).find(item => item.goalId === run.goalId)).toMatchObject({ status: expected, reported: false });
    expect((await openExistingPrimary(next)).root.id).toBe(harness.root.id);
    await openRuns(next);
    await harness.refreshRuns();
    await expect(status(next, run.objective)).toHaveText(pending.length ? 'Needs you — open to answer' : 'Running');
    expect(localRows(`SELECT COUNT(*) AS n FROM agent_notifications WHERE title='Rhythm needs you' AND body=?`, body)).toEqual([{ n: 1 }]);
  } finally {
    try { await harness.cleanup(); } finally { await probe?.dispose(); }
  }
});
