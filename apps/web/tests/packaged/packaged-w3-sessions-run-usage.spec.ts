// Coordinator Runs usage against REAL engine-reported tokens (no model): a run's child and its specialist each
// take one real engine turn through the loopback transport, which reports provider usage; the Runs list and card
// must then show exactly what the engine recorded. Run rows come from the shared CoordinatorRunFixture (only the
// dispatch receipt is seeded) and the seeded token row is removed, so every counted token is engine-reported.
import type { Page } from '@playwright/test';
import { API, ENGINE, assertResponse, expect, expectOwnedApiErrorLine, localRows, responseFor, test } from './feature-test';
import { ensurePrimaryForPrivateActor, openExistingPrimary, openRuns } from './primary-read';
import { CoordinatorRunFixture } from './helpers/coordinator-run-fixture';
import { engineMessages, openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { W3ScriptedTransport, within, type W3Step } from './helpers/w3-sessions-transport';

type DispatchWindow = Window & { __w3UsageSocket?: WebSocket; __w3UsageErrors?: string[] };
type Usage = { inputTokens: number; outputTokens: number; totalTokens: number };
type EngineTokens = { total?: number; input: number; output: number; reasoning: number; cache: { read: number; write: number } };

async function openSocket(page: Page) {
  await page.evaluate(apiBase => new Promise<void>((resolve, reject) => {
    const holder = window as DispatchWindow;
    const socket = new WebSocket(`${apiBase.replace(/^http/, 'ws')}/ws/agents`);
    holder.__w3UsageErrors = [];
    socket.addEventListener('message', event => {
      try { const frame = JSON.parse(String(event.data)) as { type?: string }; if (frame.type === 'error') holder.__w3UsageErrors!.push(String(event.data)); } catch { /* not JSON */ }
    });
    socket.addEventListener('open', () => { holder.__w3UsageSocket = socket; resolve(); }, { once: true });
    socket.addEventListener('error', () => reject(new Error('the packaged WebSocket could not connect to the real API')), { once: true });
  }), API);
}

test('[AI GAP:coordinator-current-multi-run] a run\'s Runs usage equals the tokens the engine itself reported for its child and specialist turns, and a sibling run counts none @tier:no-model', async ({ page, sessions }) => {
  // Regression caught: Runs usage read from anything but the engine-reported message tokens (a stale or seeded
  // figure), a specialist's turn dropped from its run tree or counted under the sibling run, an assistant message's
  // tokens persisted twice by the bridge (double count), or the card rendering a different total than the list.
  test.setTimeout(360_000);
  const manifest = requireDisposableFixture();
  await sessions.open();
  await ensurePrimaryForPrivateActor(page, sessions.api!);
  const transport = new W3ScriptedTransport(sessions.api!);
  const dispatched = new Set<string>();
  const steps: W3Step[] = [];
  let fixture: CoordinatorRunFixture | undefined;
  let cwd = '';
  let socketOpen = false;
  try {
    await transport.start('[smoke] w3-sessions run usage');
    const opened = await openExistingPrimary(page);
    const root = opened.root as { id: string; project_id?: unknown };
    cwd = String(localRows('SELECT cwd FROM agent_sessions WHERE id=?', root.id)[0].cwd);
    fixture = new CoordinatorRunFixture(root, opened.api);
    // Finished (notified) runs: a child turn ending never claims a completion or wakes the root.
    const [target, sibling] = await fixture.seed([{ status: 'finished', specialistTokens: 0 }, { status: 'finished' }]);
    // Drop the fixture's seeded specialist usage row: every token below must be engine-reported.
    const db = openFixtureDb(manifest.dbPath);
    try {
      expect(db.prepare('DELETE FROM agent_session_messages WHERE session_id=? AND raw_text=? AND sdk_message_id IS NULL')
        .run(target.specialistId, `${target.objective} specialist usage`).changes).toBe(1);
    } finally { db.close(); }
    const tree = [target.childSessionId, target.specialistId!, sibling.childSessionId];
    expect(localRows(`SELECT id FROM agent_session_messages WHERE tokens_json IS NOT NULL AND session_id IN (?,?,?)`, ...tree),
      'no token row exists before the real turns').toEqual([]);
    const before = await fixture.list();
    expect(before.filter(run => run.objective.startsWith(fixture!.marker)).map(run => [run.goalId, run.usage.totalTokens]))
      .toEqual([[target.goalId, 0], [sibling.goalId, 0]]);

    // One real engine turn each for the run's child and its specialist, with distinct provider-reported usage.
    await openSocket(page);
    socketOpen = true;
    const usages = new Map([[target.childSessionId, { prompt_tokens: 1200, completion_tokens: 34 }],
      [target.specialistId!, { prompt_tokens: 500, completion_tokens: 67 }]]);
    for (const [sessionId, usage] of usages) {
      const step = transport.script(`${fixture.marker} USAGE ${sessionId} ${transport.nonce}`, `usage reply ${sessionId} ${transport.nonce}`, { usage });
      steps.push(step);
      dispatched.add(sessionId);
      const { profileId, providerId, modelId } = transport;
      await page.evaluate(frame => {
        const socket = (window as DispatchWindow).__w3UsageSocket;
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('the owned dispatch socket is not open');
        socket.send(JSON.stringify(frame));
      }, { v: 1, type: 'session.input', id: sessionId, data: step.prompt, agent: profileId, profileId, modelOverride: { providerId, modelId } });
      try { await within(step.started, transport, `${step.prompt} reaching the receiver`); } catch (error) {
        throw new Error(`${String(error)} socket errors: ${JSON.stringify(await page.evaluate(() => (window as DispatchWindow).__w3UsageErrors))}`);
      }
    }

    // The engine's own record of each turn.
    const sdk = (id: string) => String(localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', id)[0]?.s ?? '');
    const engineTokens = async (id: string) => {
      const messages = await engineMessages(sdk(id), cwd);
      return messages.filter(message => message.info.role === 'assistant' && message.info.time?.completed)
        .map(message => (message.info as unknown as { tokens: EngineTokens }).tokens);
    };
    for (const [index, [id, usage]] of [...usages].entries()) {
      await expect.poll(async () => (await engineTokens(id)).map(tokens => tokens.total), { timeout: 60_000,
        message: `the engine must record the scripted usage for ${id}` })
        .toEqual([usage.prompt_tokens + usage.completion_tokens]);
      expect(steps[index].served).toBe(1);
    }
    const reported = (await Promise.all([...usages.keys()].map(engineTokens))).flat();
    const expected: Usage = {
      inputTokens: reported.reduce((sum, tokens) => sum + tokens.input, 0),
      outputTokens: reported.reduce((sum, tokens) => sum + tokens.output, 0),
      totalTokens: reported.reduce((sum, tokens) => sum + (tokens.total ?? 0), 0),
    };
    expect(expected.totalTokens).toBe(1200 + 34 + 500 + 67);

    // The authoritative list counts exactly the engine-reported tokens, once, under the right run only.
    await expect.poll(async () => (await fixture!.list()).find(run => run.goalId === target.goalId)?.usage.totalTokens,
      { timeout: 30_000, message: 'the bridge must persist the engine-reported tokens' }).toBe(expected.totalTokens);
    const runs = (await fixture.list()).filter(run => run.objective.startsWith(fixture!.marker));
    expect((runs.find(run => run.goalId === target.goalId)!.usage as unknown as Usage)).toMatchObject(expected);
    expect(runs.find(run => run.goalId === sibling.goalId)!.usage.totalTokens, 'a sibling run counts none of them').toBe(0);
    for (const id of usages.keys()) expect(localRows('SELECT id FROM agent_session_messages WHERE tokens_json IS NOT NULL AND session_id=?', id),
      `${id}: one persisted usage row per engine assistant message`).toHaveLength(1);

    // The Runs card renders the same totals.
    await page.reload();
    expect((await openExistingPrimary(page)).root.id).toBe(root.id);
    await openRuns(page);
    const refreshed = responseFor(page, 'POST', '/coordinator-conversations/runs');
    await page.getByTestId('coordinator-refresh').click();
    await assertResponse(await refreshed, 'POST', '/coordinator-conversations/runs', 200);
    const row = (objective: string) => page.getByTestId('coordinator-run-open').filter({ hasText: objective }).locator('small');
    await expect(row(target.objective)).toContainText(`${expected.totalTokens.toLocaleString('en-US')} tokens`);
    await expect(row(sibling.objective)).toContainText('0 tokens');
    expect(transport.unexpected).toEqual([]);
  } finally {
    const errors: unknown[] = [];
    const attempt = async (work: () => unknown) => { try { await work(); } catch (error) { errors.push(error); } };
    await attempt(() => page.goto('rhythm://app/index.html#/tasks'));
    if (socketOpen) await attempt(() => page.evaluate(() => {
      const holder = window as DispatchWindow;
      holder.__w3UsageSocket?.close();
      delete holder.__w3UsageSocket;
      delete holder.__w3UsageErrors;
    }));
    for (const step of steps) step.release();
    for (const id of dispatched) await attempt(async () => {
      const sdk = localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', id)[0]?.s;
      if (typeof sdk !== 'string' || !sdk) return;
      const removed = await fetch(`${ENGINE}/session/${encodeURIComponent(sdk)}?directory=${encodeURIComponent(cwd)}`,
        { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
      expect(removed.status, `owned engine run session ${sdk} removal`).toBe(200);
    });
    if (fixture) {
      // The renderer may reread a run session while fixture.cleanup deletes it (four parallel detail reads at most).
      for (const run of fixture.runs) for (const id of [run.childSessionId, run.specialistId]) {
        if (id) for (let read = 0; read < 4; read += 1)
          expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${id}?transcriptLimit=50 — AgentSession not found { authUserId: ${manifest.ownerUserId} }`);
      }
      await attempt(() => fixture!.cleanup());
    }
    await attempt(() => transport.cleanup());
    if (errors.length) throw new AggregateError(errors, 'owned run usage qualification cleanup failed');
  }
});
