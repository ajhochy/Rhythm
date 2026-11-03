// Actual producer cadence plus bound, clean-unbound and controlled ambiguous receiving history.
// Native Dayflow/device behavior, scheduled receivers and paid models remain unproved.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, lstat, mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test as unverified, type Page, type Request, type WebSocket } from '@playwright/test';
import { expect, expectedRevision, localRows, OwnedRecords, test } from './feature-test';
import { companionFixture, storeHashes } from './helpers/w2-companions-fixture';
import { addDayflowCards, DAYFLOW_SEARCH_ENGINE_TOOL, DayflowToolTransport, fixtureDayflowJournal,
  type DayflowToolStep } from './helpers/w3-companions-dayflow-transport';
import { w2EngineJson, w2Fixture } from './helpers/w2-memory-shared';
import { captureDayflowDatabaseCustody, captureDayflowReceiver, corruptOwnedDayflowManifest,
  readOwnedDayflowExposure, retainDayflowTransport, ensureDayflowReceiverMcp, type DayflowDatabaseCustody,
  type DayflowReceiver, type DayflowExposure, type DayflowObservationJoin } from './helpers/dayflow-automatic-receivers';

const MODE = 'dayflow-automatic';
const SCENARIO = 'two-tick-three-receivers-v2';
const title = '[AI GAP:DAYFLOW-03] two actual automatic ticks preserve one observation ID and enforce bound, unbound and ambiguous receiving history @tier:no-model';
const CADENCE = 15 * 60_000;
const TICK_DEADLINE = 17 * 60_000;
type OwnedNote = { memoryId: string; importedAt: string; state: 'pending_create' | 'imported' | 'pending_delete' };
type Status = { enabled: boolean; automaticImport: boolean; readiness: { state: string }; importedCount: number; pendingCreateCount: number; pendingDeleteCount: number };
type LedgerEntry = { sourceId: string; memoryId: string; importedAt: string; operationId: string; pendingCreateAt?: string;
  pendingDeleteAt?: string; tombstonedAt?: string; canonicalSourceKey?: string;
  qualification?: { canonicalContentHash: string; reference: { canonicalId: string; ownerUserId: number; projectId: string; sourceId: string } } };

function statusValue(page: Page, term: string) {
  return page.getByTestId('dayflow-status').locator('div')
    .filter({ has: page.locator('dt', { hasText: new RegExp(`^${term}$`) }) }).locator('dd');
}

async function openSettings(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=dayflow');
  await page.reload();
  await expect(page.getByTestId('dayflow-settings')).toBeVisible({ timeout: 30_000 });
  await expect(statusValue(page, 'Stored observations')).toHaveText(/^\d+$/, { timeout: 30_000 });
}

// Receiver bodies contain a deliberately hidden fixture canary. Keep only explicit redacted receipts.
// This local test setting does not change the ordinary diagnostic/report classification.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

async function sendDayflowReceiverTurn(page: Page, receiver: DayflowReceiver, step: DayflowToolStep, reply: string) {
  await page.goto(`rhythm://app/index.html#/agents?sessionId=${encodeURIComponent(receiver.id)}`);
  await page.reload();
  await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('composer-input').fill(step.prompt);
  await page.getByTestId('composer-send').click();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let input: string;
  try {
    input = await Promise.race([step.continued, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Scripted Dayflow continuation exceeded 90 seconds')), 90_000);
    })]);
  } finally { clearTimeout(timer); }
  expect(step.offeredTools.includes('mcp_dispatch')).toBe(true);
  expect(step.dispatcherCatalog.includes(`<name>${DAYFLOW_SEARCH_ENGINE_TOOL}</name>`)).toBe(true);
  await expect(page.getByTestId('transcript').getByText(reply, { exact: true })).toHaveCount(1, { timeout: 30_000 });
  return input;
}

async function readDayflowToolProof(receiver: DayflowReceiver, step: DayflowToolStep, query: string,
  canary: string, exposed: boolean) {
  type Message = { info: { id: string; role: string; parentID?: string; sessionID?: string };
    parts: Array<{ id: string; sessionID: string; messageID: string; type: string; tool?: string; callID?: string;
      state?: { status: string; input?: unknown; output?: unknown } }> };
  const messages = await w2EngineJson<Message[]>(`/session/${encodeURIComponent(receiver.sdkSessionId)}/message?directory=${encodeURIComponent(receiver.cwd)}`);
  const calls = messages.flatMap(message => message.parts.filter(part => part.type === 'tool' && part.callID === step.callId)
    .map(part => ({ message, part })));
  expect(calls.length).toBe(1);
  const { message, part } = calls[0];
  expect(message.info.role).toBe('assistant');
  expect(part.sessionID).toBe(receiver.sdkSessionId);
  expect(part.messageID).toBe(message.info.id);
  expect(part.tool).toBe('mcp_dispatch');
  expect(part.state?.status).toBe('completed');
  expect(part.state?.input).toEqual({ action: 'execute', family: 'mcp', name: DAYFLOW_SEARCH_ENGINE_TOOL, arguments: { q: query, limit: 5 } });
  expect(typeof part.state?.output).toBe('string');
  const output = String(part.state?.output);
  expect(output.includes(canary)).toBe(exposed);
  if (!exposed) expect(output === 'Dayflow activity is unavailable.').toBe(true);
  expect(typeof message.info.parentID).toBe('string');
  return { messageId: message.info.id, userMessageId: message.info.parentID, partId: part.id, callId: step.callId,
    outputSha256: createHash('sha256').update(output).digest('hex'), containsCanary: exposed };
}

if (process.env.RHYTHM_QUALIFICATION_WINDOW_PHASE !== MODE) {
  unverified(title, () => {
    throw new Error('UNVERIFIED: actual Dayflow automatic import needs the dedicated dayflow-automatic sandbox window '
      + 'with a fresh v2 fixture, scripted receivers and two real 15-minute ticks; the ordinary tier does not run or claim this case.');
  });
} else {
  test(title, async function testAutomaticDayflowReceivers({ page }, info) {
    // Regression caught: opt-in imports immediately/manual-only, missing consent writes a canonical note,
    // scheduled retry never completes the held row, retry creates a different/duplicate ID, or source bytes change.
    // Also catches scoped receiving leaks and reuse of genuinely exposed but subsequently corrupt retained history.
    test.setTimeout(38 * 60_000);
    expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
    expect(process.env.RHYTHM_FEATURE_MODEL).not.toBe('1');
    const fixture = companionFixture('Dayflow automatic two-tick import');
    const manifest = JSON.parse(readFileSync(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!, 'utf8'));
    expect(manifest.dayflowAutomaticImport, 'UNVERIFIED: dedicated creator-owned fixture marker is required')
      .toEqual({ schemaVersion: 2, scenario: SCENARIO, sourceRevision: expectedRevision });
    const records = new OwnedRecords(page, 'sessions', 'dayflow-automatic');
    const nonce = randomUUID();
    const queryMarker = `Dayflow automatic ${nonce}`;
    const cardTitle = `[smoke] ${queryMarker}`;
    const canary = `dayflow-private-${randomUUID()}`;
    // A nonempty Dayflow summary is canonical; title is only the empty-summary fallback.
    // Include the exact smoke title in that summary so both title/content checks are intentional.
    const cardSummary = `${cardTitle} ${canary}`;
    const projectName = records.prefix;
    let projectDir: string | undefined;
    let controlDir: string | undefined;
    let projectId: string | undefined;
    let sessionId: string | undefined;
    let journal: string | undefined;

    let cardId: number | undefined;
    let memoryId: string | undefined;
    let pending: LedgerEntry | undefined;
    let enabled = false;
    let consentAttempted = false;
    let completed = false;
    let primary: unknown;
    let custody: DayflowDatabaseCustody | undefined;
    let transport: DayflowToolTransport | undefined;
    let transportStarted = false;
    let ownedTransport: ReturnType<typeof retainDayflowTransport> | undefined;
    const receivers: Partial<Record<'B' | 'U' | 'A', DayflowReceiver>> = {};
    const exposed: Partial<Record<'B' | 'A', DayflowExposure>> = {};
    const proofs: Record<string, unknown> = {};
    let observationProof: DayflowObservationJoin | undefined;
    let journalHashProof: Awaited<ReturnType<typeof storeHashes>> | undefined;
    let fault: { malformedSha256: string; changedRows: number } | undefined;
    let ambiguousHeld = false;
    const inputCounts: Record<string, number> = {};
    let historyHoldFrames = 0; // Saturates at two; no received payload is retained.
    type FrameObserver = (frame: { payload: string | Buffer }) => void;
    const sockets = new Map<WebSocket, { sent: FrameObserver; received: FrameObserver }>();
    const observeSocket = (socket: WebSocket) => {
      const sent = (frame: { payload: string | Buffer }) => {
        try {
          const event = JSON.parse(String(frame.payload));
          if (event.type === 'session.input') inputCounts[String(event.id)] = (inputCounts[String(event.id)] ?? 0) + 1;
        } catch { /* Frames outside this protocol are not recorded. */ }
      };
      const received: FrameObserver = (frame) => {
        if (!fault || !receivers.A || frame.payload.length > 1024) return;
        try {
          const event = JSON.parse(String(frame.payload));
          if (event.v === 1 && event.type === 'error' && event.id === receivers.A.id
            && event.message === 'SDK history is withheld because Dayflow dependencies changed.') {
            historyHoldFrames = Math.min(2, historyHoldFrames + 1);
          }
        } catch { /* Only the exact bounded A-owned history-hold frame is counted. */ }
      };
      sockets.set(socket, { sent, received });
      socket.on('framesent', sent); socket.on('framereceived', received);
    };
    page.on('websocket', observeSocket);
    const cleanupErrors: unknown[] = [];
    const manualRequests: string[] = [];
    const samples: Array<{ stage: string; elapsedMs: number; imported: number; pending: number; ids: string[] }> = [];
    const observe = (request: Request) => {
      const pathname = new URL(request.url()).pathname;
      if (request.method() === 'POST' && /^\/dayflow-integration\/(preview|commit)$/.test(pathname)) manualRequests.push(pathname);
    };
    page.on('request', observe);
    const assertOwnedFile = async (file: string) => {
      expect(path.resolve(file).startsWith(`${fixture.fixtureRoot}/`)).toBe(true);
      expect(await realpath(file)).toBe(file);
      const stat = await lstat(file);
      expect(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()).toBe(true);
      return stat;
    };
    const statePath = path.join(fixture.fixtureRoot, 'dayflow-integration');
    const ledger = async () => {
      const file = path.join(statePath, 'ownership-ledger.json');
      await assertOwnedFile(file);
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { version: number; namespace: string; entries: Record<string, LedgerEntry> };
      expect(parsed.version).toBe(1);
      expect(typeof parsed.namespace).toBe('string');
      return parsed;
    };
    const canonicalPath = (id: string) => {
      expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      return path.join(fixture.fixtureRoot, 'memory', 'context', `import-${id.toLowerCase()}.md`);
    };
    const canonicalRows = () => localRows('SELECT id,source,source_id,owner_user_id,content FROM agent_memory WHERE content LIKE ?', `%${nonce}%`)
      .map(({ content, ...row }) => ({ ...row, hasCanary: String(content).includes(canary) }));
    const dispatchRows = (receiver: DayflowReceiver) => localRows(`SELECT id,outcome,route_authed,sdk_session_id,
      dayflow_context_schema_version FROM agent_turn_dispatches WHERE session_id=? ORDER BY id`, receiver.id);
    const assertNeverPrompted = () => {
      for (const receiver of Object.values(receivers)) {
        expect(localRows('SELECT id FROM agent_session_messages WHERE session_id=?', receiver!.id)).toEqual([]);
        expect(dispatchRows(receiver!)).toEqual([]);
      }
      expect(inputCounts).toEqual({});
    };
    const readState = async () => ({
      status: await records.api!.json<Status>('/dayflow-integration/status'),
      owned: await records.api!.json<{ items: OwnedNote[]; total: number; nextCursor: string | null }>('/dayflow-integration/owned-notes?limit=100'),
    });
    const waitForTick = async (stage: 'pending_create' | 'imported', started: number) => {
      for (;;) {
        const state = await readState();
        const elapsedMs = performance.now() - started;
        samples.push({ stage, elapsedMs, imported: state.status.importedCount, pending: state.status.pendingCreateCount,
          ids: state.owned.items.map(row => row.memoryId) });
        expect(manualRequests, 'neither tick may be caused by a public manual preview/commit').toEqual([]);
        expect(state.status).toMatchObject({ enabled: true, automaticImport: true, readiness: { state: 'ready' }, pendingDeleteCount: 0 });
        expect(state.owned.nextCursor).toBeNull();
        expect(state.owned.total).toBe(state.owned.items.length);
        expect(state.owned.items.length, 'fresh fixture must never acquire a second observation').toBeLessThanOrEqual(1);
        if (stage === 'pending_create') {
          expect(state.status.importedCount, 'no canonical import without consent').toBe(0);
          expect(canonicalRows(), 'no nonce canonical projection before authenticated consent').toEqual([]);
        } else {
          expect(state.owned.items.map(row => row.memoryId), 'the held ID must survive until completion').toEqual([memoryId]);
        }
        const row = state.owned.items[0];
        if (row?.state === stage) {
          // Request start precedes timer installation. A one-second tolerance covers timestamp/timer granularity,
          // not a shortened interval; no sleep/clock override or event-loop fast-forward is used.
          expect(elapsedMs, 'the real configured 15-minute cadence must elapse').toBeGreaterThanOrEqual(CADENCE - 1_000);
          expect(state.status).toMatchObject(stage === 'pending_create'
            ? { importedCount: 0, pendingCreateCount: 1 } : { importedCount: 1, pendingCreateCount: 0 });
          return row;
        }
        if (row) {
          expect(row.state).toBe('pending_create');
          expect(state.status).toMatchObject({ importedCount: 0, pendingCreateCount: 1 });
        }
        expect(elapsedMs, `actual automatic ${stage} tick exceeded 17 minutes`).toBeLessThan(TICK_DEADLINE);
        await page.waitForTimeout(10_000);
      }
    };
    try {
      await records.open();
      await openSettings(page);
      expect((await readState()).status).toMatchObject({ enabled: false, automaticImport: false, importedCount: 0, pendingCreateCount: 0, pendingDeleteCount: 0 });
      expect((await readState()).owned).toEqual({ items: [], total: 0, nextCursor: null });
      expect((await ledger()).entries, 'dedicated fixture must have no prior ledger/tombstone history').toEqual({});
      const configFile = path.join(statePath, 'config.json');
      await assertOwnedFile(configFile);
      expect(JSON.parse(await readFile(configFile, 'utf8')).sourceConsent, 'first tick must have no prior grant').toBeNull();

      projectDir = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-automatic-project-'));
      await chmod(projectDir, 0o700);
      controlDir = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-automatic-unbound-'));
      await chmod(controlDir, 0o700);
      for (const directory of [projectDir, controlDir]) {
        expect(await realpath(directory)).toBe(directory);
        const stat = await lstat(directory);
        expect(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700).toBe(true);
      }
      const created = await records.api!.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: projectName, cwd: projectDir }) });
      const project = await created.json() as { id: string; name: string; cwd: string };
      if (project.id && project.name === projectName && project.cwd === projectDir) projectId = project.id;
      expect(created.status).toBe(201);
      expect(project).toMatchObject({ id: projectId, name: projectName, cwd: projectDir });
      // Provider registration/reload completes before either cadence starts. All three chats use this script only.
      transport = new DayflowToolTransport(records.api!);
      transportStarted = true;
      await transport.start(records.prefix);
      ownedTransport = retainDayflowTransport(transport);
      await transport.allowDayflowSearch();
      const { token: actorToken } = w2Fixture(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!);
      await ensureDayflowReceiverMcp(page, actorToken);
      await expect.poll(async () => (await w2EngineJson<string[]>('/mcp/tools')).includes(DAYFLOW_SEARCH_ENGINE_TOOL),
        { timeout: 60_000 }).toBe(true);
      custody = captureDayflowDatabaseCustody();
      for (const label of ['B', 'U', 'A'] as const) {
        const cwd = label === 'U' ? controlDir : projectDir;
        const assigned = label === 'U' ? null : projectId!;
        const name = `${records.prefix} ${label}`;
        const response = await records.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileId: transport.profileId, cwd, projectId: assigned, name, modelMode: 'fixed', permissionMode: 'default' }) });
        expect(response.status).toBe(201);
        const row = await response.json() as { id: string; name: string; projectId: string | null };
        records.remember(row);
        expect(row.name).toBe(name); expect(row.projectId).toBe(assigned);
        const pinned = await records.api!.fetch(`/agent-sessions/${encodeURIComponent(row.id)}`, { method: 'PATCH',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) });
        expect(pinned.status).toBe(200);
        receivers[label] = captureDayflowReceiver(custody, { id: row.id, name, ownerUserId: fixture.ownerUserId,
          projectId: assigned, cwd, profileId: transport.profileId });
      }
      sessionId = receivers.B!.id;
      assertNeverPrompted();

      journal = await fixtureDayflowJournal(fixture.fixtureRoot);
      await assertOwnedFile(journal);
      const db = new DatabaseSync(journal);
      try { expect(db.prepare('SELECT id FROM timeline_cards').all(), 'fresh dedicated journal').toEqual([]); } finally { db.close(); }
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      [cardId] = addDayflowCards(journal, [{ start: Date.parse(`${yesterday}T12:00:00Z`) / 1000, title: cardTitle, summary: cardSummary }]);
      const sourceHashes = await storeHashes([journal]);
      journalHashProof = sourceHashes;
      await openSettings(page);
      const notice = page.getByTestId('dayflow-settings').getByRole('alert');
      await page.getByTestId('dayflow-bundle-path').fill(journal);
      await page.getByTestId('dayflow-check-source').click();
      await expect(notice).toHaveText('Journal verified. Save configuration before enabling.');
      await page.getByTestId('dayflow-timezone').fill('UTC');
      await page.getByTestId('dayflow-save').click();
      await expect(notice).toHaveText('Dayflow configuration saved and source status refreshed.');
      enabled = true; // acquire cleanup responsibility before the request can succeed with a lost acknowledgement
      await page.getByTestId('dayflow-enable').click();
      await expect(notice).toHaveText('Manual Dayflow integration enabled.');
      await page.getByTestId('dayflow-automatic-import').check();
      const firstStarted = performance.now();
      await page.getByTestId('dayflow-save').click();
      await expect(notice).toHaveText('Dayflow configuration saved and source status refreshed.');
      await expect(statusValue(page, 'Automatic import')).toHaveText('On');

      const held = await waitForTick('pending_create', firstStarted);
      memoryId = held.memoryId;
      const firstLedger = await ledger();
      expect(Object.values(firstLedger.entries)).toHaveLength(1);
      [pending] = Object.values(firstLedger.entries);
      expect(pending).toMatchObject({ memoryId, sourceId: JSON.stringify([firstLedger.namespace, String(cardId)]) });
      expect(pending.pendingCreateAt).toEqual(expect.any(String));
      expect(pending.operationId).toEqual(expect.any(String));
      expect(pending.qualification).toBeUndefined();
      await expect(lstat(canonicalPath(memoryId))).rejects.toMatchObject({ code: 'ENOENT' });
      await openSettings(page);
      await expect(statusValue(page, 'Stored observations')).toHaveText('0');
      const heldButton = page.getByTestId(`dayflow-forget-${memoryId}`);
      await expect(heldButton).toBeDisabled();
      await expect(page.locator('.settings-row', { has: heldButton })).toContainText('pending_create');
      expect(await storeHashes([journal])).toEqual(sourceHashes);

      consentAttempted = true;
      const secondStarted = performance.now();
      const granted = await records.api!.fetch('/dayflow-agent/source-consent', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ schemaVersion: 1, action: 'grant', sessionId, projectId }) });
      expect(granted.status).toBe(202);
      expect(await granted.json()).toEqual({ schemaVersion: 1, status: 'accepted' });
      const imported = await waitForTick('imported', secondStarted);
      expect(imported.memoryId).toBe(memoryId);
      const finished = await ledger();
      expect(Object.values(finished.entries)).toHaveLength(1);
      const current = finished.entries[pending.sourceId];
      expect(current).toMatchObject({ memoryId, operationId: pending.operationId, sourceId: pending.sourceId, importedAt: pending.importedAt });
      expect(current.pendingCreateAt).toBeUndefined();
      // The qualified reference intentionally exposes an opaque card key; the ledger keeps the raw source ID.
      const qualifiedSourceId = `card:${createHash('sha256').update(JSON.stringify(pending.sourceId)).digest('hex')}`;
      expect(current.qualification?.reference).toMatchObject({ canonicalId: memoryId, ownerUserId: fixture.ownerUserId,
        projectId, sourceId: qualifiedSourceId });
      const canonical = canonicalPath(memoryId);
      await assertOwnedFile(canonical);
      const bytes = await readFile(canonical);
      expect(bytes.toString('utf8').includes(cardTitle)).toBe(true);
      expect(bytes.toString('utf8').includes(cardSummary)).toBe(true);
      expect(bytes.toString('utf8').includes(canary)).toBe(true);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(current.qualification?.canonicalContentHash);
      expect(current.canonicalSourceKey).toBe(`context/import-${memoryId.toLowerCase()}.md`);
      const indexed = canonicalRows();
      expect(indexed).toHaveLength(1);
      expect(indexed[0]).toMatchObject({ source: 'obsidian-memory', source_id: current.canonicalSourceKey, owner_user_id: fixture.ownerUserId });
      expect(indexed[0].hasCanary).toBe(true);
      await openSettings(page);
      await expect(statusValue(page, 'Stored observations')).toHaveText('1');
      await expect(page.getByTestId(`dayflow-forget-${memoryId}`)).toBeEnabled();
      await expect(page.locator('.settings-row', { has: page.getByTestId(`dayflow-forget-${memoryId}`) })).toContainText('imported');
      expect((await readState()).owned.items).toEqual([imported]);
      expect(await storeHashes([journal]), 'both automatic scans leave journal and sidecars unchanged').toEqual(sourceHashes);
      assertNeverPrompted(); // Import itself must never prompt any receiver.
      expect(manualRequests).toEqual([]);
      const observation = observationProof = { canonicalId: memoryId, canonicalContentHash: current.qualification!.canonicalContentHash,
        canonicalSourceKey: current.canonicalSourceKey!, sourceId: qualifiedSourceId,
        ownerUserId: fixture.ownerUserId, projectId: projectId! };
      for (const label of ['B', 'U', 'A'] as const) {
        const receiver = receivers[label]!;
        const reply = `${label}_AUTOMATIC_OK`;
        const step = transport.searchStep(`${records.prefix} ${label} READ`, queryMarker, reply);
        const input = await sendDayflowReceiverTurn(page, receiver, step, reply);
        expect(input.includes(canary), `${label}: actual provider continuation scope`).toBe(label !== 'U');
        const proof = await readDayflowToolProof(receiver, step, queryMarker, canary, label !== 'U');
        proofs[label] = proof;
        expect(dispatchRows(receiver).map(row => ({ outcome: row.outcome, sdk: row.sdk_session_id, authed: row.route_authed })))
          .toEqual([{ outcome: 'accepted', sdk: receiver.sdkSessionId, authed: 1 }]);
        if (label === 'U') {
          expect(localRows(`SELECT dayflow_context_schema_version,dayflow_context_owner_user_id,dayflow_context_project_id,
            dayflow_context_sdk_session_id,dayflow_context_sdk_turn_id,dayflow_context_manifest_json,
            dayflow_context_manifest_revision,dayflow_context_recorded_at FROM agent_turn_dispatches WHERE session_id=?`, receiver.id))
            .toEqual([{ dayflow_context_schema_version: null, dayflow_context_owner_user_id: null, dayflow_context_project_id: null,
              dayflow_context_sdk_session_id: null, dayflow_context_sdk_turn_id: null, dayflow_context_manifest_json: null,
              dayflow_context_manifest_revision: null, dayflow_context_recorded_at: null }]);
          expect(localRows('SELECT project_id,dayflow_context_nonreuse_code,dayflow_context_nonreuse_at FROM agent_sessions WHERE id=?', receiver.id))
            .toEqual([{ project_id: null, dayflow_context_nonreuse_code: null, dayflow_context_nonreuse_at: null }]);
        } else {
          exposed[label] = readOwnedDayflowExposure(custody, receiver, observation);
          expect(exposed[label]!.sdkTurnId).toBe(proof.messageId);
          expect(exposed[label]!.sdkUserMessageId).toBe(proof.userMessageId);
        }
      }
      expect(transport.turnLog.length).toBe(6); // Three initial requests and their three tool continuations.
      expect(transport.unexpected.length).toBe(0); expect(transport.unauthorized).toBe(0);
      expect(ownedTransport.requests()).toBe(transport.turnLog.length + transport.auxiliaryRequests);
      const beforeHoldRequests = ownedTransport.requests();
      const beforeHoldAuxiliary = transport.auxiliaryRequests;
      const beforeHoldDispatchRows = dispatchRows(receivers.A!);
      expect(beforeHoldDispatchRows.map(row => row.id)).toEqual([exposed.A!.dispatchId]);
      fault = corruptOwnedDayflowManifest(custody, receivers.A!, exposed.A!);
      // A is already attached after its actual exposure. Do not reload and accidentally test attach instead of prompt.
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      await page.getByTestId('composer-input').fill(`${records.prefix} A HOLD`);
      await page.getByTestId('composer-send').click();
      // The gateway revalidates retained history before promptAsync can allocate a new dispatch.
      await expect(page.getByRole('alert').filter({ hasText: /^SDK history is withheld because Dayflow dependencies changed\.$/ })).toBeVisible({ timeout: 30_000 });
      expect(dispatchRows(receivers.A!)).toEqual(beforeHoldDispatchRows);
      expect(localRows('SELECT dayflow_context_nonreuse_code,dayflow_context_nonreuse_at FROM agent_sessions WHERE id=?', receivers.A!.id))
        .toEqual([{ dayflow_context_nonreuse_code: 'dayflow_dependency_revalidation_failed', dayflow_context_nonreuse_at: expect.any(String) }]);
      const retained = localRows('SELECT dayflow_context_manifest_json,dayflow_context_manifest_revision FROM agent_turn_dispatches WHERE id=?', exposed.A!.dispatchId);
      expect(retained.length).toBe(1);
      expect(createHash('sha256').update(String(retained[0].dayflow_context_manifest_json)).digest('hex')).toBe(fault.malformedSha256);
      expect(retained[0].dayflow_context_manifest_revision).toBe(exposed.A!.revision);
      await page.waitForTimeout(5_000); // Bounded silence assertion, never a timer/import shortcut.
      expect(ownedTransport.requests()).toBe(beforeHoldRequests);
      expect(transport.auxiliaryRequests).toBe(beforeHoldAuxiliary);
      expect(transport.turnLog.length).toBe(6);
      expect(transport.unexpected.length).toBe(0); expect(transport.unauthorized).toBe(0);
      expect(dispatchRows(receivers.A!)).toEqual(beforeHoldDispatchRows);
      expect(inputCounts).toEqual({ [receivers.B!.id]: 1, [receivers.U!.id]: 1, [receivers.A!.id]: 2 });
      expect(dispatchRows(receivers.B!).map(row => row.outcome)).toEqual(['accepted']);
      expect(dispatchRows(receivers.U!).map(row => row.outcome)).toEqual(['accepted']);
      const stillBound = readOwnedDayflowExposure(custody, receivers.B!, observation);
      expect(stillBound.manifestSha256).toBe(exposed.B!.manifestSha256);
      expect((await readState()).owned.items).toEqual([imported]);
      expect(Object.values((await ledger()).entries)).toEqual([current]);
      expect(createHash('sha256').update(await readFile(canonical)).digest('hex')).toBe(observation.canonicalContentHash);
      expect(canonicalRows().length).toBe(1);
      expect(captureDayflowReceiver(custody, receivers.U!)).toEqual(receivers.U);
      expect(await storeHashes([journal])).toEqual(sourceHashes);
      expect(manualRequests).toEqual([]);
      ambiguousHeld = true;
      completed = true;
    } catch (error) { primary = error; }
    finally {
      const attempt = async (operation: () => Promise<void>) => { try { await operation(); } catch (error) { cleanupErrors.push(error); } };
      let stopped = !enabled;
      let revoked = !consentAttempted;
      if (enabled && records.api) await attempt(async () => {
        const response = await records.api!.fetch('/dayflow-integration/disable', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ enabled: false, automaticImport: false });
        stopped = true;
      });
      if (consentAttempted && records.api && sessionId && projectId) await attempt(async () => {
        const response = await records.api!.fetch('/dayflow-agent/source-consent', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ schemaVersion: 1, action: 'revoke', sessionId, projectId }) });
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ schemaVersion: 1, status: 'accepted' });
        revoked = true;
      });
      // Always retain all rows/files, including A's real exposure and its exact fault input. Never repair the row,
      // delete its ledger, call Forget, delete its profile, or use ordinary destructive transport cleanup.
      let transportClosed = !transportStarted;
      if (transportStarted && transport) await attempt(async () => {
        // start() can fail after acquiring its exact Server. Retain and close that object on partial setup too.
        ownedTransport ??= retainDayflowTransport(transport!);
        await ownedTransport.close(); transportClosed = true;
      });
      page.off('websocket', observeSocket);
      for (const [socket, observers] of sockets) {
        socket.off('framesent', observers.sent); socket.off('framereceived', observers.received);
      }
      page.off('request', observe);
      await attempt(async () => info.attach('dayflow-automatic-receivers', { contentType: 'application/json', body: JSON.stringify({
        schemaVersion: 2, sourceRevision: expectedRevision, scenario: SCENARIO, completed, stopped,
        consentRevoked: !consentAttempted || revoked, transportClosed, fixtureRetained: true,
        memoryId, cardId, projectId, receivers: Object.fromEntries(Object.entries(receivers).map(([label, receiver]) =>
          [label, { sessionId: receiver!.id, sdkSessionId: receiver!.sdkSessionId, projectId: receiver!.projectId }])),
        exposure: Object.fromEntries(Object.entries(exposed).map(([label, row]) => [label, {
          dispatchId: row!.dispatchId, sdkTurnId: row!.sdkTurnId, sdkUserMessageId: row!.sdkUserMessageId,
          manifestSha256: row!.manifestSha256, revision: row!.revision }])),
        observation: observationProof, journalHashes: journalHashProof, proofs, fault, ambiguousHeld, inputCounts,
        historyHoldFrames, scriptedRequests: transport?.turnLog.length,
        auxiliaryRequests: transport?.auxiliaryRequests, observedRequests: ownedTransport?.requests(),
        unauthorizedRequests: transport?.unauthorized, unexpectedRequests: transport?.unexpected.length,
        manualRequests, samples,
      }, null, 2) }));
    }
    if (cleanupErrors.length) throw new AggregateError([...(primary === undefined ? [] : [primary]), ...cleanupErrors], 'Dayflow automatic case retained uncertain fixture state');
    if (primary !== undefined) throw primary;
  });
}
