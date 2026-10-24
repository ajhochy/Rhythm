import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test, expect, API, ENGINE, responseFor, assertResponse, expectedRevision, type Row } from './feature-test';
import { test as gap } from '@playwright/test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type TranscriptMessage = { id: number; rawText: string };
type TranscriptPageInfo = { nextCursor: string | null; hasMore: boolean };
type TranscriptDetail = { messages: TranscriptMessage[]; transcriptPage: TranscriptPageInfo };
type TranscriptPage = { messages: TranscriptMessage[]; pageInfo: TranscriptPageInfo };
type WritableDb = {
  prepare(sql: string): { run(...args: unknown[]): { changes: number } };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const pagingTitle = '[P0] conversation: private owned older history keeps API and renderer page boundaries canonical @tier:no-model';
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));

function modelOptIn() {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: real-model conversation checks require RHYTHM_FEATURE_MODEL=1').toBe('1');
}

async function engineMessages(row: Row, directory: string) {
  expect(row.sdkSessionId, 'UNVERIFIED: new session has no real engine identity').toEqual(expect.any(String));
  const response = await fetch(`${ENGINE}/session/${row.sdkSessionId}/message?directory=${encodeURIComponent(directory)}&limit=50`, { signal: AbortSignal.timeout(20_000) });
  expect(response.status).toBe(200);
  return await response.json() as Array<{ info: { role: string; providerID?: string; modelID?: string }; parts: Array<{ type: string; text?: string }> }>;
}

test('[P0] conversation: real answer, canonical transcript and reload agree without duplicate user messages @tier:paid-model', async ({ page, sessions }) => {
  // Catches optimistic success without provider execution and confirmed user messages reappearing below the reply (#1582/721b56d5).
  test.setTimeout(240_000); modelOptIn();
  await sessions.open();
  const row = await sessions.create(' model');
  await page.getByTestId(`session-${row.id}`).click();
  const prompt = `${sessions.prefix}: Compute 37 + 54. Reply with only the result as digits. Do not use tools.`;
  await page.getByTestId('composer-input').fill(prompt);
  await page.getByTestId('composer-send').click();
  await expect(page.getByTestId('transcript').getByText('91', { exact: true })).toBeVisible({ timeout: 180_000 });
  // A streamed UI token can arrive before the engine's durable part update.
  await expect.poll(async () => (await engineMessages(row, sessions.directory!)).some(message => message.info.role === 'assistant' && message.parts.some(part => part.type === 'text' && part.text?.trim() === '91')), { timeout: 30_000 }).toBe(true);
  const messages = await engineMessages(row, sessions.directory!);
  const user = messages.filter(message => message.info.role === 'user' && message.parts.some(part => part.text === prompt));
  expect(user, 'engine must store exactly one copy of this prompt').toHaveLength(1);
  expect(messages.some(message => message.info.role === 'assistant' && message.parts.some(part => part.type === 'text' && part.text?.trim() === '91'))).toBe(true);
  expect(messages.find(message => message.info.role === 'assistant')?.info).toMatchObject({ providerID: expect.any(String), modelID: expect.any(String) });
  await expect.poll(async () => {
    const body = await sessions.api!.json<{ messages: Array<{ rawText: string }> }>(`/agent-sessions/${row.id}`);
    return body.messages.some(message => message.rawText.trim() === '91');
  }, { timeout: 30_000 }).toBe(true);
  const detail = await sessions.api!.json<{ session: Row; messages: Array<{ role: string; rawText: string }> }>(`/agent-sessions/${row.id}`);
  expect(detail.session).toMatchObject({ id: row.id, name: row.name });
  expect(detail.messages.filter(message => message.rawText === prompt)).toHaveLength(1);
  expect(detail.messages.some(message => message.rawText.trim() === '91')).toBe(true);
  await page.reload();
  await page.getByTestId(`session-${row.id}`).click();
  await expect(page.getByTestId('transcript').getByText(prompt, { exact: true })).toHaveCount(1);
  await expect(page.getByTestId('transcript').getByText('91', { exact: true })).toBeVisible();
  const order = await page.getByTestId('transcript').innerText();
  expect(order.indexOf(prompt)).toBeLessThan(order.lastIndexOf('91'));
});

gap('[P0] conversation: UNVERIFIED reconnect preserves one canonical transcript @tier:no-model', () => {
  // Would catch lost deltas or duplicate/reordered rows after a controlled stream disconnect and reconciliation.
  throw new Error('UNVERIFIED: arithmetic/reload does not exercise controlled stream disconnect/reconnect with API, engine, and UI order assertions');
});

if (!manifestPath) {
  gap(pagingTitle, () => {
    throw new Error('UNVERIFIED: an explicit disposable synthetic actor manifest is required for owned transcript paging');
  });
} else test(pagingTitle, async ({ page, sessions }) => {
  // Regression caught: a valid exclusive before cursor could still duplicate, skip, or reorder renderer history at a page boundary.
  expect(process.env.RHYTHM_FEATURE_MODEL, 'paging fixture must not opt into a model provider').not.toBe('1');
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor, 'owned paging rows require the private synthetic actor').toBeDefined();
  await sessions.open();
  const me = await sessions.api!.json<{ user: { id: number; email: string } }>('/auth/me');
  expect(me.user).toMatchObject({
    id: manifest.ownerUserId,
    email: manifest.publicUserSeed.email,
  });
  const row = await sessions.create(' paged older history');
  const nonce = randomUUID();
  const markers = Array.from(
    { length: 61 },
    (_, index) => `[smoke] W8 transcript ${nonce} ${String(index).padStart(2, '0')}`,
  );
  const Database = requireApi('better-sqlite3') as new (
    file: string,
    options: { fileMustExist: true },
  ) => WritableDb;
  const db = new Database(manifest.dbPath, { fileMustExist: true });
  try {
    const insert = db.prepare(`INSERT INTO agent_session_messages
      (session_id, role, raw_text, stripped_text, created_at) VALUES (?, ?, ?, ?, ?)`);
    db.transaction(() => {
      for (const [index, marker] of markers.entries()) {
        expect(insert.run(
          row.id,
          index % 2 === 0 ? 'input' : 'output',
          marker,
          marker,
          new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(),
        ).changes).toBe(1);
      }
    })();
  } finally {
    db.close();
  }

  const markerIndexes = (messages: TranscriptMessage[]) => messages.map((message) => markers.indexOf(message.rawText));
  const assertOrderedPage = (messages: TranscriptMessage[]) => {
    const indexes = markerIndexes(messages);
    expect(indexes.every((index) => index >= 0)).toBe(true);
    expect(indexes).toEqual([...indexes].sort((left, right) => left - right));
    expect(new Set(messages.map((message) => message.id)).size).toBe(messages.length);
  };
  const detailResponse = () => page.waitForResponse((response) => {
    if (response.request().method() !== 'GET') return false;
    const url = new URL(response.url());
    return url.origin === API
      && url.pathname === `/agent-sessions/${row.id}`
      && url.searchParams.get('transcriptLimit') === '50';
  }, { timeout: 20_000 });
  const scrollToOlderBoundary = async () => {
    const reader = page.getByRole('region', { name: 'Transcript reading area' });
    await expect.poll(() => reader.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await reader.hover();
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => reader.evaluate((element) => element.scrollTop)).toBe(0);
  };
  const loadAllPages = async () => {
    const initialPending = detailResponse();
    await page.getByTestId(`session-${row.id}`).click();
    const initialResponse = await initialPending;
    await assertResponse(initialResponse, 'GET', `/agent-sessions/${row.id}`, 200);
    const initial = await initialResponse.json() as TranscriptDetail;
    assertOrderedPage(initial.messages);
    expect(initial.messages.map((message) => message.rawText)).toEqual(markers.slice(-50));
    expect(initial.transcriptPage).toMatchObject({
      hasMore: true,
      nextCursor: String(initial.messages[0]?.id),
    });

    const olderPages: TranscriptPage[] = [];
    let pageInfo = initial.transcriptPage;
    while (pageInfo.hasMore) {
      const before = pageInfo.nextCursor;
      expect(before).not.toBeNull();
      await scrollToOlderBoundary();
      const olderPending = page.waitForResponse((response) => {
        if (response.request().method() !== 'GET') return false;
        const url = new URL(response.url());
        return url.origin === API
          && url.pathname === `/agent-sessions/${row.id}/messages`
          && url.searchParams.get('limit') === '50'
          && url.searchParams.get('before') === before;
      }, { timeout: 20_000 });
      await expect(page.getByTestId('load-older')).toBeEnabled();
      await page.getByTestId('load-older').click();
      const olderResponse = await olderPending;
      await assertResponse(olderResponse, 'GET', `/agent-sessions/${row.id}/messages`, 200);
      const older = await olderResponse.json() as TranscriptPage;
      assertOrderedPage(older.messages);
      expect(older.messages.every((message) => message.id < Number(before))).toBe(true);
      olderPages.push(older);
      pageInfo = older.pageInfo;
    }
    await expect(page.getByTestId('load-older')).toHaveCount(0);
    const ordered = [...olderPages]
      .reverse()
      .flatMap((older) => older.messages)
      .concat(initial.messages);
    expect(ordered.map((message) => message.rawText)).toEqual(markers);
    expect(new Set(ordered.map((message) => message.id)).size).toBe(markers.length);
    await expect(page.getByTestId('transcript')).toContainText(markers[0]);
    for (const marker of markers) {
      await expect(page.getByTestId('transcript').getByText(marker, { exact: true })).toHaveCount(1);
    }
    const rendered = await page.getByTestId('transcript').innerText();
    const positions = markers.map((marker) => rendered.indexOf(marker));
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  };

  await loadAllPages();
  await page.reload();
  await loadAllPages();
});

test('[P0] conversation: blank send and discarded draft leave the backend transcript unchanged @tier:no-model', async ({ page, sessions }) => {
  // Catches empty sends allocating turns and reload persisting an unsent draft as if the model had received it.
  await sessions.open();
  const row = await sessions.create(' empty composer');
  await page.getByTestId(`session-${row.id}`).click();
  const before = await sessions.api!.json<{ messages: unknown[] }>(`/agent-sessions/${row.id}`);
  await page.getByTestId('composer-input').fill('   ');
  await page.getByTestId('composer-send').click();
  await page.getByTestId('composer-input').fill(`${sessions.prefix} unsent`);
  await page.reload();
  await page.getByTestId(`session-${row.id}`).click();
  await expect(page.getByTestId('empty-state')).toContainText('Start this conversation');
  await expect(page.getByText(`${sessions.prefix} unsent`, { exact: true })).toHaveCount(0);
  const after = await sessions.api!.json<{ messages: unknown[] }>(`/agent-sessions/${row.id}`);
  expect(after.messages).toEqual(before.messages);
  const health = await fetch(`${API}/health`); expect(await health.json()).toMatchObject({ status: 'ok' });
});

test('[P0] conversation: two owned sessions retain independent answers across switching and reload @tier:paid-model', async ({ page, sessions }) => {
  // Catches one session's in-flight events or cached transcript being applied to a different selected session.
  test.setTimeout(360_000); modelOptIn();
  await sessions.open();
  const first = await sessions.create(' first');
  const firstPrompt = `${sessions.prefix} first: Compute 101 + 202. Reply only with digits. Do not use tools.`;
  await page.getByTestId('composer-input').fill(firstPrompt);
  await page.getByTestId('composer-send').click();
  const second = await sessions.create(' second');
  const secondPrompt = `${sessions.prefix} second: Compute 17 + 25. Reply only with digits. Do not use tools.`;
  await page.getByTestId('composer-input').fill(secondPrompt);
  await page.getByTestId('composer-send').click();
  await expect(page.getByTestId('transcript').getByText('42', { exact: true })).toBeVisible({ timeout: 180_000 });
  await expect(page.getByTestId('transcript').getByText(firstPrompt, { exact: true })).toHaveCount(0);
  await page.getByTestId(`session-${first.id}`).click();
  await expect(page.getByTestId('transcript').getByText('303', { exact: true })).toBeVisible({ timeout: 180_000 });
  await expect(page.getByTestId('transcript').getByText(secondPrompt, { exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByTestId(`session-${second.id}`).click();
  await expect(page.getByTestId('transcript').getByText('42', { exact: true })).toBeVisible();
  for (const [row, own, foreign, answer] of [[first, firstPrompt, secondPrompt, '303'], [second, secondPrompt, firstPrompt, '42']] as const) {
    const messages = await engineMessages(row, sessions.directory!);
    const text = messages.flatMap(message => message.parts.map(part => part.text ?? ''));
    expect(text).toContain(own); expect(text).not.toContain(foreign);
    expect(text.some(value => value.trim() === answer)).toBe(true);
  }
});

test('[P0] conversation: cancel stops an observed real engine turn and restores sending @tier:paid-model', async ({ page, sessions }) => {
  // Catches a cosmetic Cancel that leaves the provider running or a stale busy flag that permanently disables the composer.
  test.setTimeout(180_000); modelOptIn();
  await sessions.open();
  const row = await sessions.create(' cancellation');
  await page.getByTestId(`session-${row.id}`).click();
  const prompt = `${sessions.prefix}: Write every integer from 1 through 10000 separated by commas. Start immediately and do not use tools.`;
  await page.getByTestId('composer-input').fill(prompt);
  await page.getByTestId('composer-send').click();
  const state = async () => {
    const response = await fetch(`${ENGINE}/session/status?directory=${encodeURIComponent(sessions.directory!)}`, { signal: AbortSignal.timeout(20_000) });
    expect(response.status).toBe(200);
    const statuses = await response.json() as Record<string, { type: string }>;
    return statuses[String(row.sdkSessionId)]?.type ?? 'idle';
  };
  await expect.poll(state, { timeout: 30_000, message: 'the real engine must observe this turn as busy before Cancel is exercised' }).toBe('busy');
  await expect(page.getByTestId('transcript')).toContainText(/1,\s*2,\s*3/, { timeout: 30_000 });
  expect(await state(), 'rendered output must arrive while the real engine is still busy').toBe('busy');
  const cancelled = responseFor(page, 'POST', `/agent-sessions/${row.id}/cancel`);
  await page.getByTestId('composer-cancel').click();
  await assertResponse(await cancelled, 'POST', `/agent-sessions/${row.id}/cancel`, 204);
  await expect.poll(state, { timeout: 30_000 }).toBe('idle');
  await expect(page.getByTestId('composer-send')).toBeVisible();
  const messages = await engineMessages(row, sessions.directory!);
  expect(messages.filter(message => message.info.role === 'user' && message.parts.some(part => part.text === prompt))).toHaveLength(1);
  await expect(page.getByTestId('transcript')).toContainText(prompt);
});
