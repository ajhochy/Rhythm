/**
 * Gated source/engine contract for consent-scoped shared-agent memory.
 *
 * The default Vitest collection skips this suite before it starts a provider.
 * Operator-only invocation needs an already-running isolated sandbox, its
 * protected synthetic registrar fixture, and a configured `sdmr/scripted`
 * loopback provider on an unreserved port:
 *
 * RHYTHM_MEMORY_CONSENT_LIVE=1 RHYTHM_LIVE_E2E_ISOLATED=1 \
 * RHYTHM_LIVE_URL=http://127.0.0.1:<isolated-api-port> \
 * RHYTHM_LIVE_ENGINE_URL=http://127.0.0.1:<isolated-engine-port> \
 * RHYTHM_SANDBOX_DIR=/private/tmp/<sandbox> \
 * RHYTHM_LIVE_DB_PATH=/private/tmp/<sandbox>/rhythm.db \
 * DB_PATH=/private/tmp/<sandbox>/rhythm.db \
 * MEMORY_VAULT_PATH=/private/tmp/<sandbox>/memory \
 * RHYTHM_APPROVED_FIXTURE_ROOT=/private/tmp/<approved-fixtures> \
 * RHYTHM_SANDBOX_BRIDGE_REGISTRAR_FILE=/private/tmp/<approved-fixtures>/registrar \
 * RHYTHM_SDMR_PROVIDER_PORT=7481 \
 * npx --no-install vitest run src/__tests__/gap_memory_consent_live.test.ts --no-file-parallelism
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { assertLiveE2EIsolation } from './_live_e2e_guard';

const LIVE = process.env.RHYTHM_MEMORY_CONSENT_LIVE === '1';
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
}

interface BridgeResult {
  jobId: string;
  state: string;
  text: string;
  untrusted: boolean;
}

interface MemoryProvenance {
  recorded: boolean;
  memoryIds: string[];
  notePaths: Array<string | null>;
  items: unknown[];
}

const profiles: string[] = [];
const sessions: string[] = [];
const memories: string[] = [];
const directories: string[] = [];
let grantId: string | null = null;
let capability: string | null = null;
let registrar = '';
let provider: ChildProcess | undefined;
let safeToClean = false;

function nonce(): string {
  return `gapconsent${randomUUID().replaceAll('-', '')}`;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function disposablePath(value: string, label: string): string {
  if (!isAbsolute(value)) throw new Error(`${label} must be an absolute sandbox path`);
  const canonical = realpathSync(value);
  if (
    canonical.includes('/Library/Application Support/') ||
    !['/private/tmp/', '/var/folders/'].some((root) => canonical.startsWith(root))
  ) {
    throw new Error(`${label} must resolve inside an isolated disposable path`);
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

function assertBridgeServerOrigin(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.origin !== url) {
    throw new Error('RHYTHM_LIVE_URL must be a bare 127.0.0.1 HTTP origin for the bridge registrar');
  }
}

function readSyntheticRegistrar(): string {
  const fixtureRoot = disposablePath(process.env.RHYTHM_APPROVED_FIXTURE_ROOT ?? '', 'RHYTHM_APPROVED_FIXTURE_ROOT');
  const sandbox = disposablePath(SANDBOX, 'RHYTHM_SANDBOX_DIR');
  if (fixtureRoot === sandbox || fixtureRoot.startsWith(`${sandbox}/`) || sandbox.startsWith(`${fixtureRoot}/`)) {
    throw new Error('approved fixture root must be separate from the disposable sandbox');
  }
  const file = realpathSync(process.env.RHYTHM_SANDBOX_BRIDGE_REGISTRAR_FILE ?? '');
  const info = lstatSync(file);
  if (!file.startsWith(`${fixtureRoot}/`) || !info.isFile() || info.uid !== process.getuid?.() ||
      (info.mode & 0o022) !== 0 || info.size > 128) {
    throw new Error('bridge registrar must be a protected synthetic fixture file');
  }
  const value = readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(value)) {
    throw new Error('bridge registrar fixture must contain a synthetic opaque token');
  }
  return value;
}

function assertIsolatedFixture(): void {
  assertLiveE2EIsolation();
  assertLoopback(BASE, 'RHYTHM_LIVE_URL');
  assertBridgeServerOrigin(BASE);
  assertLoopback(ENGINE, 'RHYTHM_LIVE_ENGINE_URL');
  if (!Number.isInteger(PROVIDER_PORT) || PROVIDER_PORT < 7480 || PROVIDER_PORT > 7489 ||
      RESERVED_PORTS.has(String(PROVIDER_PORT))) {
    throw new Error('RHYTHM_SDMR_PROVIDER_PORT must be an available 7480-7489 loopback port');
  }
  const sandbox = disposablePath(SANDBOX, 'RHYTHM_SANDBOX_DIR');
  const db = disposablePath(DB_PATH, 'RHYTHM_LIVE_DB_PATH');
  const configuredDb = disposablePath(process.env.DB_PATH ?? '', 'DB_PATH');
  const vault = disposablePath(process.env.MEMORY_VAULT_PATH ?? '', 'MEMORY_VAULT_PATH');
  if (db !== configuredDb || !db.startsWith(`${sandbox}/`) || !vault.startsWith(`${sandbox}/`)) {
    throw new Error('database and memory vault must be inside the same disposable sandbox');
  }
  registrar = readSyntheticRegistrar();
}

async function eventually(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // Startup and bridge completion are asynchronous; body-bearing captures stay in memory.
    }
    await pause(200);
  }
  throw new Error(`${label} timed out`);
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(AUTH_HEADERS)) headers.set(name, value);
  return fetch(`${BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000),
    headers,
  });
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await api(path, init);
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path} returned HTTP ${response.status}`);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

async function bridge(
  path: string,
  init: RequestInit = {},
  auth: 'capability' | 'registrar' = 'capability',
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (auth === 'registrar') headers.set('X-Rhythm-Bridge-Registrar', registrar);
  else headers.set('X-Rhythm-Bridge-Capability', capability ?? '');
  return api(`/agent-bridge/v1${path}`, {
    ...init,
    headers,
  });
}

async function providerRequests(marker: string): Promise<ProviderRequest[]> {
  const response = await fetch(`${PROVIDER}/_sdmr/requests`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error('synthetic provider capture is unavailable');
  const all = await response.json() as ProviderRequest[];
  return all.filter((request) => request.lastUserText.includes(marker));
}

async function createProfiles(run: string): Promise<{ managerId: string; targetId: string }> {
  const managerId = `gap-consent-manager-${run}`;
  const targetId = `gap-consent-target-${run}`;
  for (const profile of [
    {
      id: managerId,
      label: `Gap consent manager ${run}`,
      isAgent: true,
      isManager: true,
      enabled: true,
      sessionSelectable: true,
      allowedDelegatesJson: JSON.stringify([targetId]),
      corePermissionsJson: JSON.stringify({ task: 'allow', rhythm_delegate_async: 'allow' }),
      modelProvider: PROVIDER_ID,
      modelId: MODEL_ID,
    },
    {
      id: targetId,
      label: `Gap consent target ${run}`,
      isAgent: true,
      enabled: true,
      sessionSelectable: true,
      ocAgent: targetId,
      corePermissionsJson: JSON.stringify({ '*': 'ask' }),
      modelProvider: PROVIDER_ID,
      modelId: MODEL_ID,
      systemPrompt: 'Synthetic bridge-memory qualification profile. Follow the scripted provider protocol.',
    },
  ]) {
    const created = await apiJson<{ id: string }>('/agent-configs', {
      method: 'POST',
      body: JSON.stringify(profile),
    });
    profiles.push(created.id);
  }
  const refresh = await api('/system/refresh', { method: 'POST' });
  expect(refresh.ok).toBe(true);
  return { managerId, targetId };
}

async function createMemory(content: string, run: string): Promise<CreatedMemory> {
  const remembered = await apiJson<{ id: string }>('/agent-memory', {
    method: 'POST',
    body: JSON.stringify({
      id: `gap-consent-memory-${run}`,
      kind: 'fact',
      content,
      tags: ['smoke', 'gap-memory-consent', run],
    }),
  });
  memories.push(remembered.id);
  let rowId: string | undefined;
  await eventually(async () => {
    const results = await apiJson<Array<{ id: string; content: string }>>(
      `/agent-memory/search?q=${encodeURIComponent(run)}`,
    );
    rowId = results.find((candidate) => candidate.content === content)?.id;
    return rowId !== undefined;
  }, 'owned memory index');
  return { rememberId: remembered.id, rowId: rowId! };
}

async function registerGrant(run: string): Promise<void> {
  const vault = await bridge('/registrar/memory-vault', {}, 'registrar');
  expect(vault.status).toBe(200);
  const vaultBody = await vault.json() as { memoryVaultId: string | null };
  expect(typeof vaultBody.memoryVaultId).toBe('string');
  grantId = randomUUID();
  capability = `gap-consent-capability-${randomUUID()}`;
  const created = await bridge('/registrar/grants', {
    method: 'POST',
    body: JSON.stringify({
      grantId,
      capabilitySha256: createHash('sha256').update(capability).digest('hex'),
      sessionToken: AUTH_HEADERS.Authorization.slice('Bearer '.length),
      hermesProfile: 'default',
      runtimeGeneration: randomUUID(),
      serverOrigin: BASE,
      authGeneration: run,
      scopes: ['catalog.read', 'projection.issue', 'runtime.report', 'delegation.dispatch', 'delegation.execute', 'memory.search'],
      memoryVaultId: vaultBody.memoryVaultId,
    }),
  }, 'registrar');
  expect(created.status).toBe(201);
  const report = await bridge('/runtime/report', {
    method: 'POST',
    body: JSON.stringify({
      hermesVersion: 'gap-memory-consent',
      pluginVersion: '1',
      providers: [{ id: PROVIDER_ID, ready: true }],
      reasoningEfforts: [],
      terminalBackend: 'local',
    }),
  });
  expect(report.status).toBe(204);
}

async function issueProjection(managerId: string, cwd: string, run: string): Promise<{ projectionId: string; sessionKey: string }> {
  const sessionKey = `gap-consent:${run}`;
  const response = await bridge('/projections', {
    method: 'POST',
    body: JSON.stringify({
      agentId: managerId,
      expectedRevision: 0,
      launchKind: 'interactive',
      acceptVersions: [2],
      sessionKey,
      cwd,
    }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { projectionId: string };
  return { projectionId: body.projectionId, sessionKey };
}

async function dispatch(
  parent: { projectionId: string; sessionKey: string },
  targetId: string,
  prompt: string,
): Promise<string> {
  const response = await bridge('/delegations', {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: randomUUID(),
      parent,
      targetAgentId: targetId,
      prompt,
      context: null,
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as { job: { jobId: string } }).job.jobId;
}

async function completedResult(
  parent: { projectionId: string; sessionKey: string },
  jobId: string,
): Promise<BridgeResult> {
  let result: BridgeResult | undefined;
  await eventually(async () => {
    const response = await bridge(`/delegations/${encodeURIComponent(jobId)}/result`, {
      method: 'POST',
      body: JSON.stringify({ parent }),
    });
    if (!response.ok) return false;
    const candidate = await response.json() as BridgeResult;
    if (!['succeeded', 'failed', 'cancelled'].includes(candidate.state)) return false;
    result = candidate;
    return true;
  }, 'delegated engine result');
  return result!;
}

function childSession(jobId: string): string {
  const db = new Database(disposablePath(DB_PATH, 'RHYTHM_LIVE_DB_PATH'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const row = db.prepare('SELECT child_session_id FROM agent_bridge_jobs WHERE id = ?').get(jobId) as {
      child_session_id: string | null;
    } | undefined;
    if (!row?.child_session_id) throw new Error('delegated job did not bind a local child session');
    sessions.push(row.child_session_id);
    return row.child_session_id;
  } finally {
    db.close();
  }
}

async function provenance(sessionId: string): Promise<MemoryProvenance> {
  return apiJson<MemoryProvenance>(`/agent-sessions/${encodeURIComponent(sessionId)}/memory-provenance`);
}

const describeLive = LIVE ? describe : describe.skip;

describeLive('coverage gap: shared-memory consent reaches the real bridge engine turn', () => {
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
    await eventually(async () => (await api('/health')).ok, 'sandbox API readiness', 30_000);
    const auth = await api(`/opencode/auth/${PROVIDER_ID}`, {
      method: 'POST',
      body: JSON.stringify({ apiKey: 'sdmr-synthetic-only' }),
    });
    expect(auth.ok).toBe(true);
    await eventually(async () => {
      const health = await apiJson<{ status: string }>('/opencode/health');
      return health.status === 'ready';
    }, 'sandbox fork-engine readiness', 30_000);
  }, 60_000);

  beforeEach(async () => {
    const response = await fetch(`${PROVIDER}/_sdmr/reset`, { method: 'POST' });
    expect(response.status).toBe(204);
  });

  afterEach(async () => {
    if (!safeToClean) return;
    const errors: string[] = [];
    const ownedSessions = sessions.splice(0).reverse();
    const ownedMemories = memories.splice(0).reverse();
    const ownedProfiles = profiles.splice(0).reverse();
    const ownedGrant = grantId;
    const ownedCapability = capability;
    grantId = null;
    capability = null;

    for (const sessionId of ownedSessions) {
      const response = await api(`/agent-sessions/${encodeURIComponent(sessionId)}/hard`, { method: 'DELETE' })
        .catch(() => undefined);
      if (!response || (response.status !== 204 && response.status !== 404)) errors.push('session-delete');
    }
    if (ownedGrant) {
      const response = await bridge(`/registrar/grants/${encodeURIComponent(ownedGrant)}`, {
        method: 'DELETE',
      }, 'registrar').catch(() => undefined);
      if (!response || (response.status !== 204 && response.status !== 404)) errors.push('grant-delete');
    }
    for (const memoryId of ownedMemories) {
      const response = await api(`/agent-memory/${encodeURIComponent(memoryId)}`, { method: 'DELETE' })
        .catch(() => undefined);
      if (!response || (response.status !== 204 && response.status !== 404)) errors.push('memory-delete');
    }
    for (const profileId of ownedProfiles) {
      const response = await api(`/agent-configs/${encodeURIComponent(profileId)}`, { method: 'DELETE' })
        .catch(() => undefined);
      if (!response || (response.status !== 204 && response.status !== 404)) errors.push('profile-delete');
    }
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
    const refresh = await api('/system/refresh', { method: 'POST' }).catch(() => undefined);
    if (!refresh?.ok) errors.push('refresh');

    await eventually(async () => {
      const sessionAbsent = await Promise.all(ownedSessions.map(async (id) => (await api(`/agent-sessions/${encodeURIComponent(id)}`)).status === 404));
      const memoryAbsent = await Promise.all(ownedMemories.map(async (id) => (await api(`/agent-memory/${encodeURIComponent(id)}`)).status === 404));
      const profileAbsent = await Promise.all(ownedProfiles.map(async (id) => (await api(`/agent-configs/${encodeURIComponent(id)}`)).status === 404));
      const revoked = !ownedCapability || (await api('/agent-bridge/v1/catalog', {
        headers: { 'X-Rhythm-Bridge-Capability': ownedCapability },
      })).status === 401;
      return sessionAbsent.every(Boolean) && memoryAbsent.every(Boolean) && profileAbsent.every(Boolean) && revoked;
    }, 'exact owned bridge fixture cleanup', 30_000).catch(() => errors.push('owned-readback'));
    expect(errors, 'owned profile, grant, memory, and session cleanup must complete').toEqual([]);
  }, 90_000);

  afterAll(async () => {
    if (!provider || provider.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => provider!.once('exit', () => resolve()));
    provider.kill('SIGTERM');
    await Promise.race([
      exited,
      pause(5_000).then(() => { if (provider?.exitCode === null) provider.kill('SIGKILL'); }),
    ]);
  });

  // Bug caught: a revoked memory.search grant could leave automatic memory enabled for the next Hermes bridge job.
  it('GAP-MEM-CONSENT-1 injects a granted fact into one real engine turn and omits it after revoke-scopes', async () => {
    const run = nonce();
    const firstMarker = nonce();
    const secondMarker = nonce();
    const privateFact = `[smoke] ${run}: Dana Quinn's Lakeshore rehearsal starts at 07:15.`;
    const cwd = mkdtempSync('/private/tmp/rhythm-gap-memory-consent-');
    directories.push(cwd);
    const { managerId, targetId } = await createProfiles(run);
    const memory = await createMemory(privateFact, run);
    await registerGrant(run);
    const parent = await issueProjection(managerId, cwd, run);

    const grantedJob = await dispatch(
      parent,
      targetId,
      `SDMR:ECHO:${firstMarker} ${run} When does Dana Quinn say the Lakeshore rehearsal starts?`,
    );
    const grantedResult = await completedResult(parent, grantedJob);
    const grantedOutput = grantedResult.state === 'succeeded' && grantedResult.text.includes(`SDMR_ECHO ${firstMarker}`);
    expect(grantedOutput).toBe(true);
    const grantedRequests = await providerRequests(firstMarker);
    const grantedFactReachedEngine = grantedRequests.some((request) => request.systemText.includes(privateFact));
    expect(grantedFactReachedEngine).toBe(true);
    const grantedSession = childSession(grantedJob);
    const grantedProvenance = await provenance(grantedSession);
    const grantedMemoryWasRecorded = grantedProvenance.recorded && grantedProvenance.memoryIds.includes(memory.rowId);
    expect(grantedMemoryWasRecorded).toBe(true);

    const revoked = await bridge(`/registrar/grants/${encodeURIComponent(grantId!)}/revoke-scopes`, {
      method: 'POST',
      body: JSON.stringify({ scopes: ['memory.search'] }),
    }, 'registrar');
    expect(revoked.status).toBe(200);
    const scopes = await revoked.json() as { scopes: string[] };
    expect(scopes.scopes.includes('memory.search')).toBe(false);

    const revokedJob = await dispatch(
      parent,
      targetId,
      `SDMR:ECHO:${secondMarker} ${run} When does Dana Quinn say the Lakeshore rehearsal starts?`,
    );
    const revokedResult = await completedResult(parent, revokedJob);
    const revokedOutput = revokedResult.state === 'succeeded' && revokedResult.text.includes(`SDMR_ECHO ${secondMarker}`);
    expect(revokedOutput).toBe(true);
    const revokedRequests = await providerRequests(secondMarker);
    const revokedFactReachedEngine = revokedRequests.some((request) => request.systemText.includes(privateFact));
    expect(revokedFactReachedEngine).toBe(false);
    const revokedSession = childSession(revokedJob);
    const revokedProvenance = await provenance(revokedSession);
    const revokedMemoryWasRecorded = revokedProvenance.recorded || revokedProvenance.memoryIds.length > 0;
    expect(revokedMemoryWasRecorded).toBe(false);

    const observableSurfacesAreBodyFree = [
      grantedResult,
      revokedResult,
      grantedProvenance,
      revokedProvenance,
    ].every((surface) => !JSON.stringify(surface).includes(privateFact));
    expect(observableSurfacesAreBodyFree).toBe(true);
  }, 300_000);
});
