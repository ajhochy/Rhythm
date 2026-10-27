import { test as gap } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, expect, API, ENGINE, ObservedApi, expectedRevision, responseFor, assertResponse, localRows } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { ensurePrimaryForPrivateActor, existingPrimary, openExistingPrimary, openRuns } from './primary-read';

test('[P0] primary: permanent entry reopens the server-designated root and canonical history @tier:no-model', async ({ page, sessions }) => {
  // Catches an ordinary SDK fallback, wrong primary identity or a Ready composer backed by a different conversation.
  await sessions.open();
  await ensurePrimaryForPrivateActor(page, sessions.api!);
  const history = responseFor(page, 'POST', '/coordinator-conversations/history');
  const { root } = await openExistingPrimary(page);
  const response = await history; await assertResponse(response, 'POST', '/coordinator-conversations/history', 200);
  const body = await response.json();
  expect(body).toMatchObject({ kind: 'history', conversation: { sessionId: root.id, primaryOwnerRoot: true }, messages: expect.any(Array) });
  await openRuns(page);
  await expect(page.getByTestId('coordinator-conversation-card')).toContainText('Coding runs');
  const reopened = responseFor(page, 'POST', '/coordinator-conversations/resolve');
  await page.getByTestId('rhythm-primary-entry').click();
  expect(await (await reopened).json()).toMatchObject({ created: false, sessionId: root.id });
  await expect(page.getByTestId(`session-${root.id}`)).toHaveAttribute('aria-current', 'true');
});

test('[P0] primary: failed resolve preserves the ordinary session and visibly retries @tier:no-model', async ({ page, sessions }) => {
  // Catches failed primary entry replacing an ordinary chat with an unrelated empty SDK session.
  await sessions.open();
  const root = await ensurePrimaryForPrivateActor(page, sessions.api!);
  const own = await sessions.create(' primary fallback');
  // setup_unavailable is a valid first-use acknowledgement, not a failed
  // transport. Use an invalid acknowledgement to exercise failure/retry.
  const fail = async (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: { error: 'temporary service failure' } });
  await page.route('**/coordinator-conversations/resolve', fail);
  const failed = responseFor(page, 'POST', '/coordinator-conversations/resolve');
  await page.getByTestId('rhythm-primary-entry').click();
  await assertResponse(await failed, 'POST', '/coordinator-conversations/resolve', 503);
  await expect(page.getByText('Rhythm could not be opened. Your ordinary chats are unchanged.', { exact: true })).toBeVisible();
  await expect(page.getByTestId(`session-${own.id}`)).toHaveAttribute('aria-current', 'true');
  expect(await sessions.read(own.id)).toMatchObject({ name: own.name });
  await page.unroute('**/coordinator-conversations/resolve', fail);
  expect((await openExistingPrimary(page)).root.id).toBe(root.id);
});

test('[P0] primary: rapid entry and reload keep one canonical root @tier:no-model', async ({ page, sessions }) => {
  // Catches duplicate primary allocation and stale selected-session hydration winning over the resolved root.
  await sessions.open();
  const root = await ensurePrimaryForPrivateActor(page, sessions.api!);
  const rootsBefore = localRows('SELECT id FROM agent_sessions WHERE owner_user_id=? AND coordinator_conversation_json IS NOT NULL ORDER BY id', root.owner_user_id);
  await page.route('**/coordinator-conversations/setup', route => route.abort('blockedbyclient'));
  const resolved = responseFor(page, 'POST', '/coordinator-conversations/resolve');
  await page.getByTestId('rhythm-primary-entry').dblclick();
  expect(await (await resolved).json()).toMatchObject({ created: false, sessionId: root.id });
  await expect(page.getByTestId(`session-${root.id}`)).toHaveAttribute('aria-current', 'true');
  await page.reload();
  expect((await openExistingPrimary(page)).root.id).toBe(root.id);
  await expect(page.getByTestId(`session-${root.id}`)).toHaveAttribute('aria-current', 'true');
  expect((await existingPrimary(page)).id).toBe(root.id);
  expect(localRows('SELECT id FROM agent_sessions WHERE owner_user_id=? AND coordinator_conversation_json IS NOT NULL ORDER BY id', root.owner_user_id)).toEqual(rootsBefore);
});

// Private first-use profile choice, dismissal, and retry are exercised in
// packaged-ai-000-primary-first-use.spec.ts against a fresh synthetic actor.

const scopedTitle = '[P0] primary: scoped message persists once on the canonical Coordinator root after a lost acknowledgement, retry and reload @tier:paid-model';
if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  gap(scopedTitle, () => { throw new Error('UNVERIFIED: fresh private synthetic actor and bounded model loan required'); });
} else test(scopedTitle, async ({ page, sessions }) => {
  // Catches a primary composer sending through the ordinary SDK path, a Retry that re-dispatches an already
  // accepted command (two SDK prompts / two model turns), or history that duplicates or drops the turn on reload.
  test.setTimeout(240_000);
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: one real model turn requires explicit opt-in').toBe('1');
  const manifest = readQualificationFixture(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!, expectedRevision).manifest;
  expect(manifest.syntheticActor, 'private model actor required').toBeDefined();
  expect(manifest.publicUserSeed.email).toMatch(/\.invalid$/);
  const loan = manifest.syntheticActor!.modelLoan as { issuedAt: number; stopAt: number; expires: number } | undefined;
  const now = Date.now();
  expect(loan && Number.isSafeInteger(loan.issuedAt) && Number.isSafeInteger(loan.stopAt) && Number.isSafeInteger(loan.expires)
    && loan.issuedAt <= now && loan.stopAt - loan.issuedAt <= 600_000 && loan.stopAt <= loan.expires - 1_200_000
    && loan.stopAt - now > 210_000, 'UNVERIFIED: bounded model loan with 3.5 minutes left required').toBe(true);
  const api = new ObservedApi(API, { authorization: `Bearer ${readFileSync(manifest.syntheticActor!.tokenPath, 'utf8')}` });
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  const visibility = await api.fetch('/agent-models/visibility', { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ updates: [{ provider: 'openai', modelId: 'gpt-6-luna', visible: true }] }) });
  expect(visibility.status).toBe(200);
  expect((await api.json<Array<{ provider: string; modelId: string; visible: boolean; authorized: boolean }>>('/agents/models/catalog/full'))
    .find(row => row.provider === 'openai' && row.modelId === 'gpt-6-luna')).toMatchObject({ visible: true, authorized: true });

  await sessions.open();
  const root = await ensurePrimaryForPrivateActor(page, sessions.api!);
  expect(root.owner_user_id).toBe(manifest.ownerUserId);
  const project = localRows('SELECT cwd FROM projects WHERE id=?', root.project_id);
  expect(project).toHaveLength(1);
  const cwd = String(project[0].cwd);
  // Pin the loaned model so the one turn is attributable (no Grid decision call).
  await page.getByTestId('session-actions').click();
  await page.getByTestId('composer-model').selectOption('openai/gpt-6-luna');
  const pinned = responseFor(page, 'PATCH', `/agent-sessions/${root.id}`);
  await page.getByTestId('model-session-default').click();
  await assertResponse(await pinned, 'PATCH', `/agent-sessions/${root.id}`, 200);
  expect(localRows('SELECT model_mode,provider_id,model_id FROM agent_sessions WHERE id=?', root.id))
    .toEqual([{ model_mode: 'fixed', provider_id: 'openai', model_id: 'gpt-6-luna' }]);

  const prompt = `[smoke] primary-once-${randomUUID()}: Compute 12 + 7. Reply only with digits. No tools are needed.`;
  const commands: Array<Record<string, unknown>> = [];
  const ordinarySends: string[] = [];
  const onRequest = (request: import('@playwright/test').Request) => {
    const url = new URL(request.url());
    if (request.method() !== 'POST') return;
    if (url.pathname === '/coordinator-conversations/message') commands.push(request.postDataJSON() as Record<string, unknown>);
    // The ordinary SDK HTTP send; a WebSocket send would show up as a second engine user message below.
    else if (url.pathname === `/agent-sessions/${root.id}/messages`) ordinarySends.push(url.pathname);
  };
  page.on('request', onRequest);
  // Lose only the first acknowledgement: the server receives and accepts the command; the UI never learns it.
  const first: { status?: number; kind?: string; taken?: boolean } = {};
  const dropAck = async (route: import('@playwright/test').Route) => {
    if (first.taken) return route.continue();
    first.taken = true;
    const response = await route.fetch();
    first.kind = (await response.json() as { kind?: string }).kind;
    first.status = response.status();
    await route.abort('failed');
  };
  await page.route('**/coordinator-conversations/message', dropAck);
  try {
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-send').click();
    await expect.poll(() => first.status ?? null, { timeout: 20_000 }).toBe(200);
    expect(first.kind, 'the server accepted the command whose acknowledgement was lost').toBe('foreground_accepted');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ sessionId: root.id, projectId: root.project_id, message: prompt });
    const commandKey = String(commands[0].commandKey);
    const journal = () => localRows(`SELECT command_key,kind,json_extract(replay_json,'$.state') AS state
      FROM coordinator_conversation_commands WHERE root_session_id=? AND kind='foreground' ORDER BY journal_ordinal`, root.id);
    // Retry only once the server has settled the first dispatch; an earlier retry is a legitimate "uncertain".
    await expect.poll(journal, { timeout: 60_000 }).toEqual([{ command_key: commandKey, kind: 'foreground', state: 'accepted' }]);
    await openRuns(page);
    const retried = responseFor(page, 'POST', '/coordinator-conversations/message');
    await page.getByTestId('coordinator-retry').click();
    const retry = await retried;
    await assertResponse(retry, 'POST', '/coordinator-conversations/message', 200);
    expect(await retry.json()).toMatchObject({ kind: 'foreground_accepted' });
    expect(commands, 'Retry must resend the identical command, never a new one').toEqual([commands[0], commands[0]]);
    await expect(page.getByTestId('coordinator-retry')).toHaveCount(0);

    type EngineMessage = { info: { id: string; role: string; parentID?: string; providerID?: string; modelID?: string;
      time?: { completed?: number } }; parts: Array<{ type: string; text?: string }> };
    const engine = async (): Promise<EngineMessage[]> => {
      const sdkId = String(localRows('SELECT sdk_session_id FROM agent_sessions WHERE id=?', root.id)[0]?.sdk_session_id ?? '');
      if (!sdkId) return [];
      const response = await fetch(`${ENGINE}/session/${encodeURIComponent(sdkId)}/message?directory=${encodeURIComponent(cwd)}&limit=50`,
        { signal: AbortSignal.timeout(10_000) });
      return response.ok ? await response.json() as EngineMessage[] : [];
    };
    const view = (items: EngineMessage[]) => items.filter(item => item.info.role === 'user' || item.info.role === 'assistant')
      .map(item => ({ id: item.info.id, role: item.info.role, parentID: item.info.parentID ?? null,
        text: item.parts.filter(part => part.type === 'text').map(part => part.text).join(''), completed: Boolean(item.info.time?.completed) }));
    await expect.poll(async () => view(await engine()).some(item => item.role === 'assistant' && item.completed),
      { timeout: Math.min(120_000, loan!.stopAt - Date.now() - 30_000), intervals: [1_500] }).toBe(true);
    const sdk = await engine();
    const users = sdk.filter(item => item.info.role === 'user');
    expect(users, 'exactly one SDK prompt for one accepted command').toHaveLength(1);
    expect(users[0].parts.filter(part => part.type === 'text').map(part => part.text)).toContain(prompt);
    const assistants = sdk.filter(item => item.info.role === 'assistant');
    expect(assistants, 'exactly one model turn').toHaveLength(1);
    expect(assistants[0].info).toMatchObject({ parentID: users[0].info.id, providerID: 'openai', modelID: 'gpt-6-luna' });
    expect(view(assistants)[0].text).toBe('19');
    expect(ordinarySends, 'the primary composer must not use the ordinary session send path').toEqual([]);

    const history = async () => {
      const response = await api.fetch('/coordinator-conversations/history', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: root.id, projectId: root.project_id, limit: 50 }) });
      expect(response.status).toBe(200);
      return await response.json() as { kind: string; conversation: { sessionId: string; primaryOwnerRoot: boolean };
        messages: Array<{ role: string; sdkMessageId: string; rawText: string }> };
    };
    await expect.poll(async () => (await history()).messages.map(item => [item.role, item.sdkMessageId, item.rawText]))
      .toEqual([['input', users[0].info.id, prompt], ['output', assistants[0].info.id, '19']]);
    const canonical = await history();
    expect(canonical.conversation).toMatchObject({ sessionId: root.id, primaryOwnerRoot: true });
    const provenance = await api.json<{ dispatches: Array<{ sdkUserMessageId: string; finalModelId: string; outcome: string }> }>(
      `/agent-sessions/${encodeURIComponent(root.id)}/model-provenance`);
    expect(provenance.dispatches).toEqual([expect.objectContaining({ sdkUserMessageId: users[0].info.id, finalModelId: 'gpt-6-luna', outcome: 'accepted' })]);
    const transcript = page.getByTestId('transcript');
    await expect(transcript.getByText(prompt, { exact: true })).toHaveCount(1);

    // Reload and reopen: no resend, same root, identical canonical history and SDK transcript.
    await page.reload();
    expect((await openExistingPrimary(page)).root.id).toBe(root.id);
    expect((await history()).messages).toEqual(canonical.messages);
    expect(view(await engine())).toEqual(view(sdk));
    expect(journal()).toEqual([{ command_key: commandKey, kind: 'foreground', state: 'accepted' }]);
    expect(commands).toHaveLength(2);
    await expect(page.getByTestId('transcript').getByText(prompt, { exact: true })).toHaveCount(1);
    await expect(page.getByTestId('transcript').getByText('19', { exact: true })).toHaveCount(1);
    // The canonical root is durable for this fresh actor; the caller scrubs the whole fixture afterwards.
  } finally {
    page.off('request', onRequest);
    await page.unroute('**/coordinator-conversations/message', dropAck);
  }
});
