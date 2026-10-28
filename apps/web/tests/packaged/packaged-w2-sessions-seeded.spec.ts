// Fixture-DB seeded history that only an old build or another owner could have produced.
// Every row is nonce-owned in the disposable qualification DB and removed by exact id.
import { randomUUID } from 'node:crypto';
import type { Page, Response } from '@playwright/test';
import { API, expect, expectOwnedApiErrorLine, localRows, ObservedApi, responseFor, test } from './feature-test';
import { expandRailGroup, openFixtureDb, openSessionInspector, preserveRailGroups, requireDisposableFixture } from './helpers/w2-sessions-fixture';

// apps/api_server/src/services/mobile_transcript_bounds.ts PAGE_BUDGET_BYTES / PART_BODY_LIMIT_BYTES.
const PAGE_BUDGET_BYTES = 4 * 1024 * 1024;
const PART_BODY_LIMIT_BYTES = 32 * 1024;

type SeedSession = { id: string; name: string; ownerUserId: number; category: 'chat' | 'scheduled'; isSystem: 0 | 1;
  modelId: string | null; providerId: string | null };
type SeedMessage = { role: 'input' | 'output'; text: string; parts: unknown[] };
type StructuredMessage = { id: number; role: string; rawText: string; parts: Array<Record<string, any>> };
type DetailPage = { session: { id: string }; messages: StructuredMessage[]; transcriptPage: { nextCursor: string | null; hasMore: boolean } };
type OlderPage = { messages: StructuredMessage[]; pageInfo: { nextCursor: string | null; hasMore: boolean } };
type Provenance = { available: boolean; requestedModelId: string | null; servedModels: string[]; multiModel: boolean;
  routed: boolean; steps: { unattributed: number }; dispatches: unknown[] };

async function openAgents(page: Page): Promise<ObservedApi> {
  const pending = responseFor(page, 'GET', '/agent-sessions');
  await page.goto('rhythm://app/index.html#/agents');
  // An unchanged hash route can be a same-document navigation with no collection request.
  await page.reload();
  const response = await pending;
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).origin).toBe(API);
  return ObservedApi.from(response);
}

function insertSessions(dbPath: string, rows: SeedSession[], cwd: string) {
  const now = new Date().toISOString();
  const db = openFixtureDb(dbPath);
  try {
    db.transaction(() => {
      for (const row of rows) {
        expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(row.id)).toBeUndefined();
        db.prepare(`INSERT INTO agent_sessions
          (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,provider_id,model_id,model_mode,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, 'coding-agent', 'coding-agent', 'closed', cwd, row.name,
          row.ownerUserId, row.isSystem, row.category, row.providerId, row.modelId, 'fixed', now, now, now);
      }
    })();
  } finally { db.close(); }
}

function insertMessages(dbPath: string, sessionId: string, messages: SeedMessage[]): number[] {
  const db = openFixtureDb(dbPath);
  try {
    return db.transaction(() => messages.map((message, index) => Number(db.prepare(`INSERT INTO agent_session_messages
      (session_id,role,raw_text,stripped_text,created_at,sdk_message_id,parts_json) VALUES (?,?,?,?,?,?,?)`)
      .run(sessionId, message.role, message.text, message.text, new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(),
        `msg_w2seed${sessionId.slice(0, 8)}${index}`, JSON.stringify(message.parts)).lastInsertRowid)))();
  } finally { db.close(); }
}

/** Exact cleanup: only rows whose id, name and owner still match the seed. */
function deleteSeeded(dbPath: string, rows: SeedSession[], foreignUser?: { id: number; name: string; email: string }) {
  const db = openFixtureDb(dbPath);
  try {
    db.transaction(() => {
      for (const row of rows) {
        const current = db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(row.id);
        if (!current) continue;
        // Children before parents: messages and served steps cascade, but delete explicitly for an exact count.
        db.prepare('DELETE FROM agent_served_steps WHERE session_id=?').run(row.id);
        db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(row.id);
        expect(db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id IS ?')
          .run(row.id, row.name, row.ownerUserId).changes, `cleanup must remove only ${row.id}`).toBe(1);
      }
      if (foreignUser && db.prepare('SELECT id FROM users WHERE id=?').get(foreignUser.id)) {
        expect(db.prepare('DELETE FROM users WHERE id=? AND name=? AND email=?')
          .run(foreignUser.id, foreignUser.name, foreignUser.email).changes, 'cleanup must remove only the nonce foreign user').toBe(1);
      }
    })();
  } finally { db.close(); }
  const ids = rows.map(row => row.id);
  expect(localRows(`SELECT id FROM agent_sessions WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids), 'seeded sessions leaked').toEqual([]);
}

async function bodyBytes(response: Response) { return (await response.body()).byteLength; }

test('[AI GAP:transcript-byte-bounds] historical inline attachments stay under the page byte ceiling across API, cursor and UI @tier:no-model', async ({ page }) => {
  // Regression caught (#1587 / 20554dadd2): a transcript page holding historical inline base64 attachments was
  // returned unbounded (15.7 MB measured), over the 8 MB gateway ceiling, so the transcript could never be reopened;
  // an older-page read failure must also be visible rather than leaving the transcript silently stale.
  test.setTimeout(180_000);
  const manifest = requireDisposableFixture();
  const nonce = randomUUID().slice(0, 8);
  const session: SeedSession = { id: randomUUID(), name: `[smoke] w2 transcript bytes ${nonce}`, ownerUserId: manifest.ownerUserId,
    category: 'chat', isSystem: 0, modelId: null, providerId: null };
  const marker = (index: number) => `W2BYTES-${nonce}-m${index}`;
  const dataUrl = (bytes: number) => `data:image/png;base64,${'A'.repeat(bytes)}`;
  const LARGE = 1_500_000;
  const OVERSIZED = 6_000_000;
  const withAttachment = (index: number, bytes: number): SeedMessage => ({ role: 'output', text: marker(index), parts: [
    { id: `prt_w2${nonce}text${index}`, type: 'text', text: marker(index) },
    { id: `prt_w2${nonce}tool${index}`, type: 'tool', tool: 'screenshot', callID: `call_w2${nonce}${index}`,
      state: { status: 'completed', input: {}, output: 'captured', title: 'screenshot', metadata: {}, time: { start: 1, end: 2 },
        attachments: [{ id: `att_w2${nonce}${index}`, type: 'file', mime: 'image/png', filename: `m${index}.png`, url: dataUrl(bytes) }] } },
  ] });
  const plain = (index: number, role: 'input' | 'output'): SeedMessage => ({ role, text: marker(index), parts: [{ id: `prt_w2${nonce}text${index}`, type: 'text', text: marker(index) }] });
  // m1..m3 plain; m4 one oversized historical attachment; m5..m7 large but individually deliverable; m8 newest.
  const seed = [plain(1, 'input'), plain(2, 'output'), plain(3, 'input'), withAttachment(4, OVERSIZED),
    withAttachment(5, LARGE), withAttachment(6, LARGE), withAttachment(7, LARGE), plain(8, 'output')];
  let seeded = false;
  let restoreRail: (() => Promise<void>) | undefined;
  try {
    const api = await openAgents(page);
    restoreRail = await preserveRailGroups(page);
    insertSessions(manifest.dbPath, [session], manifest.fixtureRoot);
    seeded = true;
    const ids = insertMessages(manifest.dbPath, session.id, seed);
    expect(localRows('SELECT count(*) AS n FROM agent_session_messages WHERE session_id=?', session.id)).toEqual([{ n: 8 }]);
    const idOf = (index: number) => ids[index - 1];

    // API: the newest page keeps whole rows while they fit and stops before the budget.
    const first = await api.fetch(`/agent-sessions/${session.id}?transcriptLimit=50`);
    expect(first.status).toBe(200);
    const firstText = await first.text();
    expect(Buffer.byteLength(firstText), 'first page must stay under the transcript byte budget').toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    const firstBody = JSON.parse(firstText) as DetailPage;
    expect(firstBody.messages.map(message => message.id)).toEqual([idOf(6), idOf(7), idOf(8)]);
    expect(firstBody.transcriptPage).toEqual({ nextCursor: String(idOf(6)), hasMore: true });
    // Rows that fit are delivered verbatim, never silently clamped.
    expect(firstBody.messages[0].parts[1].state.attachments[0].url.length).toBe(dataUrl(LARGE).length);

    const second = await api.fetch(`/agent-sessions/${session.id}/messages?limit=50&before=${idOf(6)}`);
    const secondText = await second.text();
    expect(second.status).toBe(200);
    expect(Buffer.byteLength(secondText)).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    const secondBody = JSON.parse(secondText) as OlderPage;
    expect(secondBody.messages.map(message => message.id), 'the oversized row must not ride along with a large one').toEqual([idOf(5)]);
    expect(secondBody.pageInfo).toEqual({ nextCursor: String(idOf(5)), hasMore: true });

    const third = await api.fetch(`/agent-sessions/${session.id}/messages?limit=50&before=${idOf(5)}`);
    const thirdText = await third.text();
    expect(third.status).toBe(200);
    expect(Buffer.byteLength(thirdText)).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    const thirdBody = JSON.parse(thirdText) as OlderPage;
    expect(thirdBody.messages.map(message => message.id)).toEqual([idOf(1), idOf(2), idOf(3), idOf(4)]);
    expect(thirdBody.pageInfo).toEqual({ nextCursor: null, hasMore: false });
    // The undeliverable singleton keeps message/part/attachment identity; only the inline data URI is dropped.
    const bounded = thirdBody.messages[3];
    expect(bounded.parts.map(part => part.id)).toEqual([`prt_w2${nonce}text4`, `prt_w2${nonce}tool4`]);
    expect(bounded.parts[0].text).toBe(marker(4));
    expect(bounded.parts[1].state.attachments[0]).toMatchObject({ id: `att_w2${nonce}4`, url: '' });
    expect(bounded.parts[1].metadata.truncated).toContainEqual({ field: `attachments.att_w2${nonce}4.url`,
      originalLength: dataUrl(OVERSIZED).length, keptLength: 0 });
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(PART_BODY_LIMIT_BYTES * 4);
    // The cursor walk returns every seeded row exactly once, oldest-first overall.
    expect([...thirdBody.messages, ...secondBody.messages, ...firstBody.messages].map(message => message.id)).toEqual(ids);

    // UI: the real detail request is under budget and renders the newest page only.
    await page.reload();
    // The seeded session has no project; its rail group may have been left collapsed by an earlier case.
    await expandRailGroup(page);
    const detail = responseFor(page, 'GET', `/agent-sessions/${session.id}`);
    await page.getByTestId(`session-${session.id}`).click();
    const detailResponse = await detail;
    expect(detailResponse.status()).toBe(200);
    expect(await bodyBytes(detailResponse)).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    const transcript = page.getByTestId('transcript');
    for (const index of [6, 7, 8]) await expect(transcript).toContainText(marker(index), { timeout: 20_000 });
    for (const index of [1, 2, 3, 4, 5]) await expect(transcript).not.toContainText(marker(index));

    // A failed older-page read is visible and retryable, never a silent stale transcript.
    // ponytail: the network fault is injected for this one route; the retry below is the real API.
    const olderPath = (url: URL) => url.pathname === `/agent-sessions/${session.id}/messages`;
    await page.route(olderPath, route => route.abort('failed'));
    await page.getByTestId('load-older').click();
    await expect(transcript.getByRole('alert')).toContainText('Older messages could not be loaded. Try again.');
    await expect(transcript).not.toContainText(marker(5));
    await page.unroute(olderPath);

    const older = responseFor(page, 'GET', `/agent-sessions/${session.id}/messages`);
    await page.getByTestId('load-older').click();
    const olderResponse = await older;
    expect(olderResponse.status()).toBe(200);
    expect(await bodyBytes(olderResponse)).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    expect(new URL(olderResponse.url()).searchParams.get('before')).toBe(String(idOf(6)));
    await expect(transcript).toContainText(marker(5));
    await expect(transcript.getByRole('alert')).toHaveCount(0);
    const oldest = responseFor(page, 'GET', `/agent-sessions/${session.id}/messages`);
    await page.getByTestId('load-older').click();
    const oldestResponse = await oldest;
    expect(oldestResponse.status()).toBe(200);
    expect(await bodyBytes(oldestResponse)).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    for (const index of [1, 2, 3, 4, 5, 6, 7, 8]) await expect(transcript).toContainText(marker(index));
    await expect(page.getByTestId('load-older'), 'the final page must end pagination').toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
    await restoreRail?.();
    await page.goto('rhythm://app/index.html#/tasks');
    if (seeded) deleteSeeded(manifest.dbPath, [session]);
  }
});

test('[AI GAP:served-model-provenance] Session Details projects historical unstamped, alias and unknown served rows without inventing a model @tier:no-model', async ({ page }) => {
  // Regression caught (#1576): old rows with no served stamp rendered a guessed model, an alias request was shown as
  // the served model, and the provider's out-of-shape id disappeared instead of the visible <unrecognized> sentinel.
  test.setTimeout(150_000);
  const manifest = requireDisposableFixture();
  const nonce = randomUUID().slice(0, 8);
  const make = (label: string, modelId: string | null): SeedSession => ({ id: randomUUID(), name: `[smoke] w2 provenance ${label} ${nonce}`,
    ownerUserId: manifest.ownerUserId, category: 'chat', isSystem: 0, modelId, providerId: modelId ? 'openai' : null });
  const historical = make('historical', 'gpt-6-luna');
  const unknown = make('unknown', null);
  const alias = make('alias', 'gpt-6-luna');
  const rows = [historical, unknown, alias];
  const stepFinish = (id: string, served?: string) => ({ id, type: 'step-finish', reason: 'stop', cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, ...(served ? { served: { modelID: served } } : {}) });
  const datedServed = 'gpt-6-luna-2026-09-15';
  let seeded = false;
  let restoreRail: (() => Promise<void>) | undefined;
  try {
    await openAgents(page);
    restoreRail = await preserveRailGroups(page);
    insertSessions(manifest.dbPath, rows, manifest.fixtureRoot);
    seeded = true;
    // Pre-capture history: two step-finish parts with no served identity and no ledger rows.
    insertMessages(manifest.dbPath, historical.id, [
      { role: 'input', text: `historical question ${nonce}`, parts: [{ id: `prt_w2h${nonce}0`, type: 'text', text: `historical question ${nonce}` }] },
      { role: 'output', text: `historical answer ${nonce}`, parts: [{ id: `prt_w2h${nonce}1`, type: 'text', text: `historical answer ${nonce}` },
        stepFinish(`prt_w2h${nonce}2`), stepFinish(`prt_w2h${nonce}3`)] },
    ]);
    insertMessages(manifest.dbPath, unknown.id, [
      { role: 'output', text: `unknown answer ${nonce}`, parts: [{ id: `prt_w2u${nonce}0`, type: 'text', text: `unknown answer ${nonce}` }] },
    ]);
    insertMessages(manifest.dbPath, alias.id, [
      { role: 'output', text: `alias answer ${nonce}`, parts: [{ id: `prt_w2a${nonce}0`, type: 'text', text: `alias answer ${nonce}` },
        stepFinish(`prt_w2a${nonce}1`, datedServed), stepFinish(`prt_w2a${nonce}2`, '<unrecognized>')] },
    ]);
    // Historical ledger rows exactly as the repository writes them: alias request -> dated served id, then the sentinel.
    const db = openFixtureDb(manifest.dbPath);
    try {
      db.transaction(() => {
        for (const [index, served] of [[1, datedServed], [2, '<unrecognized>']] as const) {
          db.prepare(`INSERT INTO agent_served_steps (id,session_id,sdk_message_id,sdk_part_id,request_model_id,served_model_id,served_response_id,created_at)
            VALUES (?,?,?,?,?,?,?,?)`).run(randomUUID(), alias.id, `msg_w2seed${alias.id.slice(0, 8)}0`, `prt_w2a${nonce}${index}`,
            'gpt-6-luna', served, null, new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString());
        }
      })();
    } finally { db.close(); }

    const expected: Record<string, Provenance> = {
      [historical.id]: { available: true, requestedModelId: 'gpt-6-luna', servedModels: [], multiModel: false, routed: false, steps: { unattributed: 2 }, dispatches: [] },
      [unknown.id]: { available: true, requestedModelId: null, servedModels: [], multiModel: false, routed: false, steps: { unattributed: 0 }, dispatches: [] },
      [alias.id]: { available: true, requestedModelId: 'gpt-6-luna', servedModels: [datedServed, '<unrecognized>'], multiModel: true, routed: true, steps: { unattributed: 0 }, dispatches: [] },
    };
    await page.reload();
    for (const pass of ['initial', 'after reload'] as const) {
      if (pass === 'after reload') await page.reload();
      await expandRailGroup(page);
      for (const row of rows) {
        const projection = responseFor(page, 'GET', `/agent-sessions/${row.id}/model-provenance`);
        await openSessionInspector(page, row.id, 'context');
        const response = await projection;
        expect(response.status(), `${pass}: model-provenance for ${row.name}`).toBe(200);
        // The UI renders the same API projection a reviewer reads, for each historical shape.
        expect(await response.json(), `${pass}: ${row.name}`).toEqual(expected[row.id]);
        const card = page.getByTestId('model-provenance');
        await expect(card.getByRole('heading', { name: 'Served by' })).toBeVisible();
        if (row === historical) {
          await expect(card).toContainText('Not recorded (2 steps before provenance capture)');
          await expect(card.getByTestId('model-provenance-requested')).toHaveText('Requested gpt-6-luna — unverified');
          await expect(card.locator('li')).toHaveCount(0);
        } else if (row === unknown) {
          await expect(card).toContainText('No served steps recorded yet.');
          await expect(card.getByTestId('model-provenance-requested')).toHaveCount(0);
          await expect(card.locator('li')).toHaveCount(0);
        } else {
          await expect(card.locator('li')).toHaveText([datedServed, '<unrecognized>']);
          await expect(card).toContainText('Spanned 2 models');
          await expect(card.getByTestId('model-provenance-routed')).toBeVisible();
          await expect(card.getByTestId('model-provenance-requested')).toHaveCount(0);
        }
      }
    }
  } finally {
    await restoreRail?.();
    await page.goto('rhythm://app/index.html#/tasks');
    if (seeded) deleteSeeded(manifest.dbPath, rows);
  }
});

test('[AI GAP:sessions-crud] a second synthetic owner\'s sessions never appear in the signed-in owner\'s history or rail @tier:no-model', async ({ page }) => {
  // Regression caught: owner scoping on the paged history/rail could regress to the legacy unscoped list, so another
  // account's chats and scheduled runs on the same desktop would render for the signed-in owner.
  // Account switching itself (signing out, then in as the second owner) stays UNVERIFIED: the fixture issues one actor token.
  test.setTimeout(120_000);
  const manifest = requireDisposableFixture();
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  // A nonce-derived negative key avoids advancing the fixture's AUTOINCREMENT sequence.
  const foreignUser = { id: -1 - Number.parseInt(nonce.slice(0, 8), 16), name: `[smoke] w2 foreign ${nonce}`, email: `w2-foreign-${nonce}@example.invalid` };
  const tag = `w2iso${nonce}`;
  const own: SeedSession = { id: randomUUID(), name: `[smoke] ${tag} own`, ownerUserId: manifest.ownerUserId, category: 'chat', isSystem: 0, modelId: null, providerId: null };
  const foreignChat: SeedSession = { id: randomUUID(), name: `[smoke] ${tag} foreign chat`, ownerUserId: foreignUser.id, category: 'chat', isSystem: 0, modelId: null, providerId: null };
  const foreignScheduled: SeedSession = { id: randomUUID(), name: `[smoke] ${tag} foreign scheduled`, ownerUserId: foreignUser.id, category: 'scheduled', isSystem: 1, modelId: null, providerId: null };
  const rows = [own, foreignChat, foreignScheduled];
  let seeded = false;
  let restoreRail: (() => Promise<void>) | undefined;
  try {
    const api = await openAgents(page);
    restoreRail = await preserveRailGroups(page);
    expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
    const db = openFixtureDb(manifest.dbPath);
    try {
      expect(db.prepare('SELECT id FROM users WHERE id=?').get(foreignUser.id)).toBeUndefined();
      db.prepare('INSERT INTO users (id,name,email) VALUES (?,?,?)').run(foreignUser.id, foreignUser.name, foreignUser.email);
    } finally { db.close(); }
    seeded = true;
    // A desktop reader outside the traced page (observed a0fe4c64b3: one read of the seeded foreign chat by id,
    // then its /messages?limit=200) is refused by the owner check. Permit exactly that refusal per foreign row.
    for (const row of [foreignChat, foreignScheduled]) {
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${row.id} — AgentSession not found { authUserId: ${manifest.ownerUserId} }`);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${row.id}/messages?limit=200 — AgentSession not found { authUserId: ${manifest.ownerUserId} }`);
    }
    insertSessions(manifest.dbPath, rows, manifest.fixtureRoot);
    expect(localRows(`SELECT id,owner_user_id FROM agent_sessions WHERE name LIKE ? ORDER BY name`, `[smoke] ${tag}%`))
      .toEqual([{ id: foreignChat.id, owner_user_id: foreignUser.id }, { id: foreignScheduled.id, owner_user_id: foreignUser.id }, { id: own.id, owner_user_id: manifest.ownerUserId }]);

    // The paged history the rail uses is owner-scoped in every scope, with and without archived rows.
    const chats = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=chats&includeArchived=true&limit=100&search=${tag}`);
    expect(chats.sessions.map(row => row.id)).toEqual([own.id]);
    const scheduled = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=scheduled&includeArchived=true&limit=100&search=${tag}`);
    expect(scheduled.sessions).toEqual([]);

    await page.reload();
    // Expanded, so a leaked foreign row would actually render in the No-project group.
    await expandRailGroup(page);
    await expect(page.getByTestId(`session-${own.id}`)).toContainText(own.name);
    await expect(page.getByTestId(`session-${foreignChat.id}`)).toHaveCount(0);
    await page.getByTestId('scope-scheduled').click();
    await expect(page.getByTestId('scope-scheduled')).toHaveAttribute('aria-selected', 'true');
    const unassignedScheduled = page.getByTestId('group-project-');
    if (await unassignedScheduled.count()) await expandRailGroup(page);
    await expect(page.getByTestId(`session-${foreignScheduled.id}`)).toHaveCount(0);
    await page.getByTestId('scope-chats').click();
    await expect(page.getByTestId(`session-${own.id}`)).toBeVisible();
  } finally {
    await restoreRail?.();
    await page.goto('rhythm://app/index.html#/tasks');
    if (seeded) deleteSeeded(manifest.dbPath, rows, foreignUser);
    expect(localRows('SELECT id FROM users WHERE id=?', foreignUser.id)).toEqual([]);
  }
});
