import type { Page } from '@playwright/test';
import { test as gap } from '@playwright/test';
import { test, expect, API, responseFor, assertResponse, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { ensurePrimaryForPrivateActor, openExistingPrimary, openRuns } from './primary-read';
import { CoordinatorRunFixture, type CoordinatorRun } from './helpers/coordinator-run-fixture';

const labels: Record<string, string> = { running: 'Running', needs_you: 'Needs you', finished: 'Finished', failed: 'Failed', cancelled: 'Stopped', unknown: 'Status unknown' };
const runLine = (run: CoordinatorRun) => [run.branch ?? 'branch pending', `${run.usage.totalTokens.toLocaleString()} tokens`,
  ...(run.reported ? ['reported in chat'] : [])].join(' · ');
const runItem = (page: Page, objective: string) => page.getByTestId('coordinator-runs').locator('li').filter({ hasText: objective });

/** Every Runs row must render exactly what the authoritative list says, and nothing else. */
async function expectRowsAgree(page: Page, runs: CoordinatorRun[]) {
  await expect(page.getByTestId('coordinator-run-open')).toHaveCount(runs.length);
  for (const run of runs) {
    const row = page.getByTestId('coordinator-run-open').filter({ hasText: run.objective });
    await expect(row).toHaveCount(1);
    await expect(row.locator('strong')).toHaveText(run.status === 'needs_you' ? 'Needs you — open to answer' : labels[run.status]);
    await expect(row.locator('small')).toHaveText(runLine(run));
    if (!run.childSessionId) await expect(row).toBeDisabled();
    await expect(runItem(page, run.objective).getByTestId('coordinator-run-stop'))
      .toHaveCount(run.status === 'running' || run.status === 'needs_you' ? 1 : 0);
  }
}

async function openPrimaryRuns(page: Page, sessions: { open(): Promise<unknown>; api?: import('./feature-test').ObservedApi }) {
  await sessions.open();
  await ensurePrimaryForPrivateActor(page, sessions.api!);
  const opened = await openExistingPrimary(page);
  await openRuns(page);
  return opened;
}

async function refreshRuns(page: Page) {
  const pending = responseFor(page, 'POST', '/coordinator-conversations/runs');
  await page.getByTestId('coordinator-refresh').click();
  await assertResponse(await pending, 'POST', '/coordinator-conversations/runs', 200);
}

test('[P0] coordinator: Runs rows agree with the authoritative run list @tier:no-model', async ({ page, sessions }) => {
  // Catches a fabricated/obsolete bounded-coding card, stale status or a run from a foreign Coordinator.
  const { root, api } = await openPrimaryRuns(page, sessions);
  const fixture = new CoordinatorRunFixture(root, api);
  try {
    const seeded = await fixture.seed([
      { status: 'running' },
      { status: 'finished', totalTokens: 120, specialistTokens: 30 },
      { status: 'failed', totalTokens: 40 },
      { status: 'cancelled' },
    ], { decoy: true });
    await refreshRuns(page);
    const listed = await fixture.list();
    // Bug: Runs built from every root delegation, not from this Coordinator's goal commands, lists the decoy.
    expect(listed.map(run => run.delegationId)).not.toContain(fixture.decoys[0].delegationId);
    expect(listed.map(run => run.goalId).sort()).toEqual(seeded.map(run => run.goalId).sort());
    for (const run of seeded) {
      // Regression caught: status/report/usage read from anything but the durable delegation + session tree.
      expect(listed.find(item => item.goalId === run.goalId)).toMatchObject({ objective: run.objective, repoPath: null,
        delegationId: run.delegationId, childSessionId: run.childSessionId, worktreePath: null, branch: run.branch,
        status: run.status, reported: run.status === 'finished', usage: { totalTokens: run.totalTokens } });
    }
    await expectRowsAgree(page, listed);

    // Stale status: the running child fails server-side; Refresh must show it, not the cached Running card.
    const running = seeded.find(run => run.status === 'running')!;
    fixture.markDispatchFailed(running);
    await refreshRuns(page);
    const after = await fixture.list();
    expect(after.find(run => run.goalId === running.goalId)).toMatchObject({ status: 'failed', reported: false });
    await expectRowsAgree(page, after);
    expect((await sessions.api!.json<{ session: { id: string } }>(`/agent-sessions/${root.id}`)).session.id).toBe(root.id);
  } finally {
    await fixture.cleanup();
  }
});

// Two simultaneous repo goals, confined branches and once-only reports need two
// real model-driven SDK children, so they are proven at @tier:paid-model by
// packaged-ai-private-coordinator-two-goal.spec.ts (not duplicated here):
//  - two concurrent goals: two distinct goal/delegation/child/worktree ids and
//    intersecting persisted child SDK execution intervals;
//  - confined branches: each worktree is under the fixture OpenCode XDG root,
//    attached to its own nonce repo, on run.branch, with one answer.txt commit,
//    while each source repo's HEAD, status and remotes are unchanged;
//  - once-only reports: exactly one marked async wake per goal, notified_at set,
//    a re-read run list identical, and a post-wake Secretary report per goal.

test('[P0] coordinator: open-run and confirmed Stop cancel exactly that run, with no completion report @tier:no-model', async ({ page, sessions }) => {
  // Catches Stop without confirmation, stopping a sibling run, a cancelled run that still reports, or Open run reaching another session.
  const { root, api } = await openPrimaryRuns(page, sessions);
  const fixture = new CoordinatorRunFixture(root, api);
  try {
    const [target, sibling, done] = await fixture.seed([
      { status: 'running', totalTokens: 50, specialistTokens: 20 },
      { status: 'running' },
      { status: 'finished', totalTokens: 10 },
    ]);
    await refreshRuns(page);
    await expectRowsAgree(page, await fixture.list());

    // Open run reaches exactly the run's own child session.
    const detail = responseFor(page, 'GET', `/agent-sessions/${target.childSessionId}`);
    await page.getByTestId('coordinator-run-open').filter({ hasText: target.objective }).click();
    const opened = await detail;
    await assertResponse(opened, 'GET', `/agent-sessions/${target.childSessionId}`, 200);
    expect((await opened.json() as { session: { id: string; parentSessionId: string } }).session)
      .toMatchObject({ id: target.childSessionId, parentSessionId: root.id });
    expect((await openExistingPrimary(page)).root.id).toBe(root.id);
    await openRuns(page);

    const cancels: unknown[] = [];
    const onRequest = (request: import('@playwright/test').Request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/coordinator-conversations/runs/cancel') cancels.push(request.postDataJSON());
    };
    page.on('request', onRequest);
    const reportsBefore = fixture.rootMessageIds();
    try {
      const item = runItem(page, target.objective);
      await item.getByTestId('coordinator-run-stop').click();
      await expect(item).toContainText('Stop this run? Commits already on its branch are kept.');
      await item.getByRole('button', { name: 'Keep running' }).click();
      await expect(item.getByTestId('coordinator-run-stop')).toBeVisible();
      expect(cancels, 'declining the confirmation must not stop anything').toEqual([]);
      expect(fixture.delegation(target.delegationId)).toMatchObject({ status: 'dispatched' });

      await item.getByTestId('coordinator-run-stop').click();
      const cancelled = responseFor(page, 'POST', '/coordinator-conversations/runs/cancel');
      await item.getByTestId('coordinator-run-stop-confirm').click();
      const response = await cancelled;
      await assertResponse(response, 'POST', '/coordinator-conversations/runs/cancel', 200);
      expect(cancels).toEqual([{ sessionId: root.id, projectId: root.project_id, goalId: target.goalId }]);
      const body = await response.json() as { kind: string; runs: CoordinatorRun[] };
      expect(body.kind).toBe('runs');
      const byGoal = (id: string) => body.runs.find(run => run.goalId === id);
      expect(byGoal(target.goalId)).toMatchObject({ status: 'cancelled', reported: false, usage: { totalTokens: 70 } });
      expect(byGoal(sibling.goalId)).toMatchObject({ status: 'running' });
      expect(byGoal(done.goalId)).toMatchObject({ status: 'finished', reported: true });
      await expectRowsAgree(page, body.runs);
      expect(await fixture.list()).toEqual(body.runs);

      // Durable: only the target delegation is cancelled, and no completion report reached the Coordinator chat.
      expect(fixture.delegation(target.delegationId)).toMatchObject({ status: 'cancelled', notified_at: null });
      expect(fixture.delegation(sibling.delegationId)).toMatchObject({ status: 'dispatched', notified_at: null });
      await page.waitForTimeout(2_000);
      expect(fixture.rootMessageIds(), 'a stopped run must never deliver a completion report').toEqual(reportsBefore);
      expect(fixture.delegation(target.delegationId)).toMatchObject({ status: 'cancelled', notified_at: null });
    } finally { page.off('request', onRequest); }
  } finally {
    await fixture.cleanup();
  }
});

gap('[P0] coordinator: UNVERIFIED needs-you run shows its question and Stop withdraws it @tier:no-model', () => {
  // Would catch stopping only the root while specialists keep running or stale question/approval cards remaining actionable.
  throw new Error('UNVERIFIED: "Needs you" comes only from the stream bridge\'s in-memory pending permission/question maps, '
    + 'filled by engine permission.asked/question.asked events that only a real model tool call emits; a seeded row cannot '
    + 'produce one. Requires a paid-model run whose workflow child hits an ask-gated tool (two-goal setup), then Stop and '
    + 'assert GET /agent-sessions/:child/pending-permissions is empty, the engine child is aborted, and no wake arrives.');
});

test('[P0] coordinator: restart preserves runs and emits no duplicate report @tier:no-model', async ({ page, sessions, packaged }) => {
  // Catches losing durable membership or replaying notifications after restart.
  // A full quit/relaunch plus the engine's post-ready reconciliation (16-58s+ observed at cold start).
  test.setTimeout(360_000);
  const { root, api } = await openPrimaryRuns(page, sessions);
  const fixture = new CoordinatorRunFixture(root, api);
  try {
    const seeded = await fixture.seed([
      { status: 'finished', totalTokens: 60 },
      { status: 'running', totalTokens: 20, specialistTokens: 10 },
      { status: 'failed' },
    ]);
    await refreshRuns(page);
    const before = await fixture.list();
    await expectRowsAgree(page, before);
    const messagesBefore = fixture.rootMessageIds();
    const delegationsBefore = seeded.map(run => fixture.delegation(run.delegationId));

    // The test-scoped `page` is closed after this; only `next` is live.
    const next = await packaged.restart();
    await waitForSignedIn(next);
    // The API's post-ready restart recovery (waking-claim redelivery) has run once the bridge is live.
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await next.goto('rhythm://app/index.html#/agents');
    await next.reload();
    await waitForSignedIn(next);
    expect((await openExistingPrimary(next)).root.id).toBe(root.id);
    await openRuns(next);
    await refreshRuns(next);
    const after = await fixture.list();
    expect(after, 'restart must not lose, reorder or re-status a durable run').toEqual(before);
    await expectRowsAgree(next, after);
    expect(seeded.map(run => fixture.delegation(run.delegationId)), 'restart must not redeliver or re-terminate a run').toEqual(delegationsBefore);
    expect(fixture.rootMessageIds(), 'restart must not replay a completion report into the Coordinator chat').toEqual(messagesBefore);
  } finally {
    await fixture.cleanup();
  }
});
