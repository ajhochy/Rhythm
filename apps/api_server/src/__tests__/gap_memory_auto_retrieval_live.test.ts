/**
 * Gated source/engine capture for the automatic-memory coverage gap.
 *
 * This suite starts only a synthetic loopback provider. The API server and
 * fork engine must already be running in an isolated sandbox on non-reserved
 * ports. The provider captures the engine request in memory solely for these
 * assertions and never prints it.
 *
 * RHYTHM_LIVE_E2E=1 RHYTHM_LIVE_E2E_ISOLATED=1 \
 * RHYTHM_LIVE_URL=http://127.0.0.1:<isolated-api-port> \
 * RHYTHM_LIVE_ENGINE_URL=http://127.0.0.1:<isolated-engine-port> \
 * RHYTHM_SANDBOX_DIR=/private/tmp/<sandbox> \
 * RHYTHM_LIVE_DB_PATH=/private/tmp/<sandbox>/rhythm.db \
 * DB_PATH=/private/tmp/<sandbox>/rhythm.db \
 * MEMORY_VAULT_PATH=/private/tmp/<sandbox>/memory \
 * RHYTHM_SDMR_PROVIDER_PORT=7481 \
 * npx --no-install vitest run src/__tests__/gap_memory_auto_retrieval_live.test.ts --no-file-parallelism
 */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assertLiveE2EIsolation } from './_live_e2e_guard';

const LIVE = process.env.RHYTHM_LIVE_E2E === '1';
const RETAIN = process.env.RHYTHM_LIVE_RETAIN_FIXTURES === '1';
const BASE = (process.env.RHYTHM_LIVE_URL ?? '').replace(/\/$/, '');
const ENGINE = process.env.RHYTHM_LIVE_ENGINE_URL ?? '';
const SANDBOX = process.env.RHYTHM_SANDBOX_DIR ?? '';
const DB_PATH = process.env.RHYTHM_LIVE_DB_PATH ?? '';
const PROVIDER_PORT = Number(process.env.RHYTHM_SDMR_PROVIDER_PORT ?? '7481');
const PROVIDER = `http://127.0.0.1:${PROVIDER_PORT}`;
const PROVIDER_ID = 'sdmr';
const MODEL_ID = 'scripted';
const AUTH_HEADERS = {
  Authorization: 'Bearer e02-synthetic-session-not-a-secret',
  'content-type': 'application/json',
};
const RESERVED_PORTS = new Set(['4001', '4002', '4096', '4097', '4098']);

interface ProviderRequest {
  systemText: string;
  lastUserText: string;
}

interface CreatedMemory {
  rememberId: string;
  rowId: string;
  path: string;
}

interface ProvenanceResponse {
  recorded: boolean;
  memoryIds: string[];
  notePaths: Array<string | null>;
  items: unknown[];
  semanticStatus?: string;
}

interface ReceiptRow {
  candidates_json: string;
  injected_count: number;
}

const sessions: string[] = [];
const profiles: string[] = [];
const memories: CreatedMemory[] = [];
const ownedMemoryRowIds: string[] = [];
const directories: string[] = [];
let provider: ChildProcess | undefined;
let safeToClean = false;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nonce(): string {
  return `gapmem${randomUUID().replaceAll('-', '')}`;
}

function disposablePath(value: string, label: string): string {
  if (!isAbsolute(value)) throw new Error(`${label} must be an absolute sandbox path`);
  const canonical = realpathSync(value);
  if (
    canonical.includes('/Library/Application Support/') ||
    !['/private/tmp/', '/var/folders/'].some((root) => canonical.startsWith(root))
  ) {
    throw new Error(`${label} must resolve inside an isolated disposable sandbox`);
  }
  return canonical;
}

function assertLoopback(url: string, label: string): void {
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ||
    !parsed.port ||
    RESERVED_PORTS.has(parsed.port) ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error(`${label} must be an isolated, non-reserved loopback URL`);
  }
}

function assertIsolatedFixture(): void {
  assertLiveE2EIsolation();
  assertLoopback(BASE, 'RHYTHM_LIVE_URL');
  assertLoopback(ENGINE, 'RHYTHM_LIVE_ENGINE_URL');
  if (!Number.isInteger(PROVIDER_PORT) || PROVIDER_PORT < 7480 || PROVIDER_PORT > 7489) {
    throw new Error('RHYTHM_SDMR_PROVIDER_PORT must be between 7480 and 7489');
  }
  if (RESERVED_PORTS.has(String(PROVIDER_PORT))) {
    throw new Error('RHYTHM_SDMR_PROVIDER_PORT must not use a reserved Rhythm port');
  }
  const sandbox = disposablePath(SANDBOX, 'RHYTHM_SANDBOX_DIR');
  const db = disposablePath(DB_PATH, 'RHYTHM_LIVE_DB_PATH');
  const vault = disposablePath(process.env.MEMORY_VAULT_PATH ?? '', 'MEMORY_VAULT_PATH');
  if (db !== disposablePath(process.env.DB_PATH ?? '', 'DB_PATH') || !db.startsWith(`${sandbox}/`)) {
    throw new Error('RHYTHM_LIVE_DB_PATH and DB_PATH must name the same sandbox database');
  }
  if (!vault.startsWith(`${sandbox}/`)) {
    throw new Error('MEMORY_VAULT_PATH must resolve inside RHYTHM_SANDBOX_DIR');
  }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000),
    headers: { ...AUTH_HEADERS, ...(init.headers ?? {}) },
  });
  if (!response.ok) {
    throw new Error(`${init.method ?? 'GET'} ${path} returned HTTP ${response.status}`);
  }
  return response;
}

async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await request(path, init);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

async function eventually(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // Startup and stream replication are asynchronous; do not expose body data in diagnostics.
    }
    await pause(200);
  }
  throw new Error(`${label} timed out`);
}

async function providerRequests(marker: string): Promise<ProviderRequest[]> {
  const response = await fetch(`${PROVIDER}/_sdmr/requests`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('synthetic provider capture is unavailable');
  const all = await response.json() as ProviderRequest[];
  return all.filter((entry) => entry.lastUserText.includes(marker));
}

async function createProfile(run: string): Promise<string> {
  const profile = await json<{ id: string }>('/agent-configs', {
    method: 'POST',
    body: JSON.stringify({
      id: `gap-memory-${run}`,
      label: `Gap memory ${run}`,
      isAgent: true,
      enabled: true,
      sessionSelectable: true,
      ocAgent: `gap-memory-${run}`,
      modelProvider: PROVIDER_ID,
      modelId: MODEL_ID,
      corePermissionsJson: JSON.stringify({ '*': 'ask', bash: { '*': 'ask', pwd: 'allow' } }),
      systemPrompt: 'Synthetic memory qualification profile. Reply using the scripted provider protocol.',
    }),
  });
  profiles.push(profile.id);
  await request('/system/refresh', { method: 'POST' });
  return profile.id;
}

async function createSession(profileId: string, run: string): Promise<string> {
  const cwd = mkdtempSync('/private/tmp/rhythm-gap-memory-');
  directories.push(cwd);
  const session = await json<{ id: string }>('/agent-sessions', {
    method: 'POST',
    body: JSON.stringify({
      agentId: profileId,
      cwd,
      name: `[smoke] memory gap ${run}`,
      permissionMode: 'default',
    }),
  });
  sessions.push(session.id);
  return session.id;
}

async function createMemory(content: string, run: string): Promise<CreatedMemory> {
  const remembered = await json<{ id: string; path: string }>('/agent-memory', {
    method: 'POST',
    body: JSON.stringify({
      id: `gap-memory-${run}-${randomUUID()}`,
      kind: 'fact',
      content,
      tags: ['smoke', 'gap-memory', run],
    }),
  });
  let row: { id: string; sourceId?: string } | undefined;
  await eventually(async () => {
    const found = await json<Array<{ id: string; content: string; sourceId?: string }>>(
      `/agent-memory/search?q=${encodeURIComponent(run)}`,
    );
    row = found.find((candidate) => candidate.content === content && candidate.sourceId === remembered.path);
    return row !== undefined;
  }, 'owned memory index');
  const created = { rememberId: remembered.id, rowId: row!.id, path: remembered.path };
  memories.push(created);
  ownedMemoryRowIds.push(created.rowId);
  return created;
}

async function promptAndWait(sessionId: string, prompt: string, marker: string): Promise<void> {
  const response = await fetch(`${BASE}/agent-sessions/${encodeURIComponent(sessionId)}/prompt`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
    headers: AUTH_HEADERS,
    body: JSON.stringify({ prompt }),
  });
  expect(response.status).toBe(202);
  await eventually(async () => {
    const [messages, session] = await Promise.all([
      json<{ messages: Array<{ role: string; rawText?: string; strippedText?: string }> }>(
        `/agent-sessions/${encodeURIComponent(sessionId)}/messages?limit=100`,
      ),
      json<{ session: { status: string } }>(`/agent-sessions/${encodeURIComponent(sessionId)}`),
    ]);
    return session.session.status === 'idle' && messages.messages.some((message) => (
      message.role === 'output' && (message.rawText ?? message.strippedText ?? '').includes(`SDMR_ECHO ${marker}`)
    ));
  }, 'observable scripted-provider answer');
}

function receiptRows(sessionId: string): ReceiptRow[] {
  const db = new Database(disposablePath(DB_PATH, 'RHYTHM_LIVE_DB_PATH'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return db.prepare(`SELECT candidates_json, injected_count
      FROM agent_memory_turn_receipts WHERE session_id = ? ORDER BY id`).all(sessionId) as ReceiptRow[];
  } finally {
    db.close();
  }
}

function ownedRowsRemain(): number {
  if (ownedMemoryRowIds.length === 0) return 0;
  const db = new Database(disposablePath(DB_PATH, 'RHYTHM_LIVE_DB_PATH'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const placeholders = ownedMemoryRowIds.map(() => '?').join(',');
    return (db.prepare(`SELECT COUNT(*) AS count FROM agent_memory WHERE id IN (${placeholders})`)
      .get(...ownedMemoryRowIds) as { count: number }).count;
  } finally {
    db.close();
  }
}

async function deleteMemory(memory: CreatedMemory): Promise<void> {
  const response = await fetch(`${BASE}/agent-memory/${encodeURIComponent(memory.rememberId)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(30_000),
    headers: AUTH_HEADERS,
  });
  expect(response.status).toBe(204);
  const index = memories.indexOf(memory);
  if (index >= 0) memories.splice(index, 1);
}

const describeLive = LIVE ? describe : describe.skip;

describeLive('coverage gap: automatic memory reaches the real engine request', () => {
  beforeAll(async () => {
    assertIsolatedFixture();
    safeToClean = true;
    provider = spawn(process.execPath, [join(__dirname, 'fixtures/scripted_openai_provider_sdmr.mjs')], {
      env: { ...process.env, RHYTHM_SDMR_PROVIDER_PORT: String(PROVIDER_PORT) },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    await eventually(async () => {
      if (provider?.exitCode !== null) throw new Error('synthetic provider exited');
      return fetch(`${PROVIDER}/health`, { signal: AbortSignal.timeout(2_000) })
        .then((response) => response.ok)
        .catch(() => false);
    }, 'synthetic provider readiness', 10_000);
    await eventually(async () => (await fetch(`${BASE}/health`)).ok, 'sandbox API readiness', 30_000);
    await request(`/opencode/auth/${PROVIDER_ID}`, {
      method: 'POST',
      body: JSON.stringify({ apiKey: 'sdmr-synthetic-only' }),
    });
    await eventually(async () => {
      const health = await json<{ status: string }>('/opencode/health');
      return health.status === 'ready';
    }, 'sandbox fork-engine readiness', 30_000);
  }, 60_000);

  beforeEach(async () => {
    const response = await fetch(`${PROVIDER}/_sdmr/reset`, { method: 'POST' });
    expect(response.status).toBe(204);
  });

  afterEach(async () => {
    if (!safeToClean || RETAIN) return;
    const cleanupErrors: string[] = [];
    for (const sessionId of sessions.splice(0).reverse()) {
      const response = await fetch(`${BASE}/agent-sessions/${encodeURIComponent(sessionId)}/hard`, {
        method: 'DELETE', headers: AUTH_HEADERS,
      }).catch(() => undefined);
      if (response && response.status !== 204 && response.status !== 404) cleanupErrors.push('session');
      if (!response) cleanupErrors.push('session-unreachable');
    }
    for (const memory of memories.splice(0).reverse()) {
      const response = await fetch(`${BASE}/agent-memory/${encodeURIComponent(memory.rememberId)}`, {
        method: 'DELETE', headers: AUTH_HEADERS,
      }).catch(() => undefined);
      if (response && response.status !== 204 && response.status !== 404) cleanupErrors.push('memory');
      if (!response) cleanupErrors.push('memory-unreachable');
    }
    for (const profileId of profiles.splice(0).reverse()) {
      const response = await fetch(`${BASE}/agent-configs/${encodeURIComponent(profileId)}`, {
        method: 'DELETE', headers: AUTH_HEADERS,
      }).catch(() => undefined);
      if (response && response.status !== 204 && response.status !== 404) cleanupErrors.push('profile');
      if (!response) cleanupErrors.push('profile-unreachable');
    }
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
    await eventually(async () => ownedRowsRemain() === 0, 'exact owned-memory cleanup', 10_000)
      .catch(() => cleanupErrors.push('memory-readback'));
    ownedMemoryRowIds.splice(0);
    await request('/system/refresh', { method: 'POST' }).catch(() => cleanupErrors.push('refresh'));
    expect(cleanupErrors, 'owned sandbox cleanup must complete').toEqual([]);
  }, 60_000);

  afterAll(async () => {
    if (!provider || provider.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => provider!.once('exit', () => resolve()));
    provider.kill('SIGTERM');
    await Promise.race([
      exited,
      pause(5_000).then(() => { if (provider?.exitCode === null) provider.kill('SIGKILL'); }),
    ]);
  });

  // Bug caught: keyword overlap could inject a decoy lacking the named subject, or retain a deleted fact on a later turn.
  it('GAP-MEM-AUTO-1 sends only the named-subject fact to the engine and retains body-free evidence', async () => {
    const run = nonce();
    const firstMarker = nonce();
    const secondMarker = nonce();
    const relevantFact = `[smoke] ${run}: Celia Rook's Northgate pantry volunteer check-in opens at 06:40.`;
    const keywordDecoy = `[smoke] ${run}: Northgate pantry volunteer check-in opens at noon; archival checklist has no named coordinator.`;
    const profileId = await createProfile(run);
    const relevant = await createMemory(relevantFact, run);
    const decoy = await createMemory(keywordDecoy, run);
    const firstSession = await createSession(profileId, run);
    const firstPrompt = `SDMR:ECHO:${firstMarker} ${run} When does Celia Rook say the Northgate pantry volunteer check-in opens?`;

    await promptAndWait(firstSession, firstPrompt, firstMarker);
    const firstRequests = await providerRequests(firstMarker);
    expect(firstRequests.length).toBeGreaterThan(0);
    expect(firstRequests.some((entry) => entry.systemText.includes(relevantFact))).toBe(true);
    expect(firstRequests.every((entry) => !entry.systemText.includes(keywordDecoy))).toBe(true);

    const firstProvenance = await json<ProvenanceResponse>(
      `/agent-sessions/${encodeURIComponent(firstSession)}/memory-provenance`,
    );
    expect(firstProvenance).toMatchObject({ recorded: true });
    expect(firstProvenance.memoryIds).toContain(relevant.rowId);
    expect(firstProvenance.memoryIds).not.toContain(decoy.rowId);
    expect(firstProvenance.notePaths).toContain(relevant.path);
    expect(typeof firstProvenance.semanticStatus).toBe('string');
    expect(JSON.stringify(firstProvenance).includes(relevantFact)).toBe(false);
    expect(JSON.stringify(firstProvenance).includes(keywordDecoy)).toBe(false);

    const firstReceipts = receiptRows(firstSession);
    expect(firstReceipts).toHaveLength(1);
    expect(firstReceipts[0].injected_count).toBeGreaterThanOrEqual(1);
    const firstCandidates = JSON.parse(firstReceipts[0].candidates_json) as Array<{
      memoryId: string;
      admitted: boolean;
      reason: string;
    }>;
    expect(firstCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ memoryId: relevant.rowId, admitted: true }),
      expect.objectContaining({ memoryId: decoy.rowId, admitted: false, reason: 'insufficient_overlap' }),
    ]));
    expect(JSON.stringify(firstReceipts).includes(relevantFact)).toBe(false);
    expect(JSON.stringify(firstReceipts).includes(keywordDecoy)).toBe(false);

    await deleteMemory(relevant);
    const secondSession = await createSession(profileId, run);
    const secondPrompt = `SDMR:ECHO:${secondMarker} ${run} When does Celia Rook say the Northgate pantry volunteer check-in opens?`;
    await promptAndWait(secondSession, secondPrompt, secondMarker);
    const secondRequests = await providerRequests(secondMarker);
    expect(secondRequests.length).toBeGreaterThan(0);
    expect(secondRequests.every((entry) => !entry.systemText.includes(relevantFact))).toBe(true);
    expect(secondRequests.every((entry) => !entry.systemText.includes(keywordDecoy))).toBe(true);

    const secondProvenance = await json<ProvenanceResponse>(
      `/agent-sessions/${encodeURIComponent(secondSession)}/memory-provenance`,
    );
    expect(secondProvenance.memoryIds).not.toContain(relevant.rowId);
    expect(secondProvenance.memoryIds).not.toContain(decoy.rowId);
    expect(JSON.stringify(secondProvenance).includes(relevantFact)).toBe(false);
    expect(JSON.stringify(secondProvenance).includes(keywordDecoy)).toBe(false);
  }, 240_000);
});
