import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Frame, Page, Request, Response } from '@playwright/test';
import { test as packagedTest, expect, waitForSignedIn, API, ENGINE, PACKAGED_LOG_PATH } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { crossPrivacyRuntimeAttachment } from './helpers/cross-01-privacy';

export { expect } from '@playwright/test';
export { API, ENGINE, GATEWAY, API_PORT, ENGINE_PORT, GATEWAY_PORT } from './packaged-app';
// These precise 404s are the deletion proof, not a service outage. Never allow arbitrary ERROR lines.
const deletedOwnSessions = new Set<string>();
const deletedOwnTasks = new Map<string, number>();
const expiredOwnedApprovalIds = new Set<string>();
const absentPrivateArtifactIds = new Map<string, number>();
const stalePrivateProfileIds = new Set<string>();
const retiredProposalApprovals = new Map<string, number>();
const inconclusiveReviewerCycles = new Map<string, string>();
const failedOwnedScheduledRuns = new Map<string, string>();
const deniedColonyChannels = new Set<string>();
const colonyOwnershipDenials = new Set<string>();
const ownedApiErrorLines = new Map<string, number>();
let ownedEngineRestart = false;
let hermesStartSupersededAtSignOut = false;
type HermesAuditLog = { bytes: Buffer; dev: number; ino: number };
type HermesSignOutSpan = { dev: number; ino: number; start: number; end: number; digest: string; block: Buffer };
const hermesSignOutSpans: HermesSignOutSpan[] = [];
// Electron's own log of a Hermes Desktop boot call cancelled because sign-out disposed its host mid-start.
const HERMES_SIGN_OUT_SUPERSEDED = /^Error occurred in handler for 'hermes:(connection|api)': Error: Hermes backend start was superseded by a newer connection attempt\.$/;
// Exactly what the API logs while an engine it owns restarts and its bridge reattaches.
const ENGINE_RESTART_LINES = [
  /^\[api_server\] \[ERROR\] \[OpencodeClientService\] (getSessionStatuses|subscribeToGlobalEvents|listPermissions) failed: TypeError: fetch failed$/,
  /^\[api_server\] \[ERROR\] \[OpencodeStreamBridge\] ensureGlobalStream: no global stream available$/,
  /^\[api_server\] \[ERROR\] \[OpencodeStreamBridge\] global stream error: (TypeError: terminated|DOMException \[AbortError\]: This operation was aborted)$/,
  /^\[api_server\] \[ERROR\] \[OpencodeStreamBridge\] ENGINE IDENTITY CHANGED \(\d+:[\w-]+ -> \d+:[\w-]+\) — reattaching bridge and rerunning recovery$/,
  /^\[api_server\] \[ERROR\] Handled SDK_ERROR POST \/opencode\/mcp\/rhythm\/ensure — ensureRhythmMcp: native (registration failed|connection unavailable|config reload failed) \{ authUserId: (\d+|null) \}$/,
];
export const expectedRevision = process.env.RHYTHM_FEATURE_EXPECTED_REVISION
  ?? execFileSync('git', ['rev-parse', 'mega/2026-09-29-consolidation'], { encoding: 'utf8' }).trim();
process.env.RHYTHM_FEATURE_EXPECTED_REVISION ??= expectedRevision;
export type Row = Record<string, unknown> & { id: string; name?: string; title?: string };

type ApiEngineHealth = {
  status?: unknown;
  bridgeLive?: unknown;
  message?: unknown;
};

/**
 * Wait for engine readiness. A per-test check may proceed while a live event bridge reconnects;
 * `requireBridge` demands bridgeLive, which at cold start is the only proof that the API's
 * post-ready engine reconciliation finished (before it, engine session calls stall).
 */
export async function waitForApiEngineReadiness(
  origin = API,
  { timeoutMs = 20_000, intervalMs = 250, requireBridge = false }: { timeoutMs?: number; intervalMs?: number; requireBridge?: boolean } = {},
): Promise<void> {
  const endpoint = `${origin}/opencode/health`;
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  do {
    const budget = deadline - Date.now();
    // A request that cannot finish before the deadline would only replace the last real
    // health observation with a deadline abort; report what was actually observed instead.
    if (budget < 50 && last !== 'no response') break;
    try {
      const remaining = Math.max(1, budget);
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(Math.min(5_000, remaining)) });
      const payload = await response.json() as ApiEngineHealth;
      const status = typeof payload.status === 'string' ? payload.status : 'missing';
      const bridgeLive = payload.bridgeLive === true ? 'true' : String(payload.bridgeLive);
      const message = typeof payload.message === 'string' ? ` message=${payload.message}` : '';
      last = `HTTP ${response.status} status=${status} bridgeLive=${bridgeLive}${message}`;
      const engineReadyWhileBridgeReconnects = payload.status === 'unavailable'
        && payload.bridgeLive === false
        && payload.message === 'Opencode engine ready, event bridge unavailable';
      if (response.ok && (
        (payload.status === 'ready' && payload.bridgeLive === true)
        || (!requireBridge && engineReadyWhileBridgeReconnects)
      )) return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const deadlineAbort = Date.now() >= deadline - 5 && last.startsWith('HTTP ');
      if (!deadlineAbort) last = message;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(intervalMs, remaining));
  } while (Date.now() <= deadline);
  throw new Error(`API engine readiness did not report ready within ${timeoutMs}ms at ${endpoint} (last: ${last})`);
}

/** Credentials stay in memory; readback follows the UI's actual service, never a guessed local DB. */
export class ObservedApi {
  constructor(readonly origin: string, private readonly headers: Record<string, string>) {}
  static from(response: Response) {
    const headers = response.request().headers();
    return new ObservedApi(new URL(response.url()).origin, Object.fromEntries(
      ['authorization', 'x-rhythm-human-approval'].filter(key => headers[key]).map(key => [key, headers[key]]),
    ));
  }
  fetch(route: string, init: RequestInit = {}) {
    if (!route.startsWith('/') || route.startsWith('//')) throw new Error('Readback requires a relative service path');
    return fetch(`${this.origin}${route}`, { ...init, headers: { ...this.headers, ...init.headers }, signal: AbortSignal.timeout(20_000) });
  }
  async json<T>(route: string): Promise<T> {
    const response = await this.fetch(route);
    expect(response.status, `GET ${route}`).toBe(200);
    return await response.json() as T;
  }
}

export async function navigate(page: Page, key: string) {
  const direct = page.getByTestId(`nav-${key}`);
  if (await direct.isVisible()) await direct.click();
  else {
    await page.getByTestId('nav-more').click();
    await page.getByTestId(`nav-${key}-overflow`).click();
  }
  await expect(page).toHaveURL(new RegExp(`#/${key}(\\?.*)?$`));
}

export function responseFor(page: Page, method: string, pathname: string) {
  const pending = page.waitForResponse(response => response.request().method() === method && new URL(response.url()).pathname === pathname, { timeout: 20_000 });
  // An action can fail before its response is awaited; retain the rejection for the caller without an orphan rejection.
  void pending.catch(() => {});
  return pending;
}

/** Match a catalog request made by the new document, then consume its CDP body before another navigation. */
export async function reloadJsonFor<T>(page: Page, pathname: string): Promise<{ response: Response; body: T }> {
  const currentDocumentRequests = new Set<Request>();
  let committed = false;
  const markDocument = (frame: Frame) => {
    if (frame === page.mainFrame()) committed = true;
  };
  const captureRequest = (request: Request) => {
    if (!committed || request.method() !== 'GET') return;
    const url = new URL(request.url());
    if (url.origin === API && url.pathname === pathname) currentDocumentRequests.add(request);
  };
  page.on('framenavigated', markDocument);
  page.on('request', captureRequest);
  try {
    const pending = page.waitForResponse(response => currentDocumentRequests.has(response.request()), { timeout: 20_000 });
    void pending.catch(() => {});
    await page.reload();
    const response = await pending;
    const body = await response.json() as T;
    return { response, body };
  } finally {
    page.off('framenavigated', markDocument);
    page.off('request', captureRequest);
  }
}

export async function selectSessionProfile(page: Page) {
  // Advanced can open before its catalog arrives. Choose explicitly instead of assuming a default hydrated in time.
  const profileId = process.env.RHYTHM_FEATURE_PROFILE_ID ?? 'coding-agent';
  await page.getByTestId('advanced-profile').selectOption(profileId, { timeout: 10_000 });
  await expect(page.getByTestId('advanced-profile')).toHaveValue(profileId);
}

export async function openTaskDialog(page: Page) {
  const empty = page.getByTestId('tasks-empty-create');
  await (await empty.isVisible() ? empty : page.getByTestId('tasks-header-add-task')).click();
}

export async function assertResponse(response: Response, method: string, pathname: string, status: number) {
  expect(response.request().method()).toBe(method);
  expect(new URL(response.url()).pathname).toBe(pathname);
  expect(response.status(), `${method} ${pathname}`).toBe(status);
}

/** A per-test ledger; only this nonce's records may ever be deleted. List fallback catches lost acknowledgements. */
export class OwnedRecords {
  readonly prefix: string;
  private ids = new Set<string>();
  private taskOwners = new Map<string, number>();
  private pending = new Set<Promise<void>>();
  private listener: (response: Response) => void;
  private onRequest: (request: import('@playwright/test').Request) => void;
  api?: ObservedApi;
  directory?: string;
  constructor(readonly page: Page, readonly kind: 'tasks' | 'sessions', feature: string = kind) {
    this.prefix = `[smoke] ${feature} ${randomUUID().slice(0, 8)}`;
    this.onRequest = request => {
      const match = new URL(request.url()).pathname.match(/^\/agent-sessions\/([^/]+)\/hard$/);
      if (request.method() === 'DELETE' && match && this.ids.has(match[1])) deletedOwnSessions.add(match[1]);
    };
    page.on('request', this.onRequest);
    const collection = kind === 'tasks' ? '/tasks' : '/agent-sessions';
    this.listener = response => {
      const url = new URL(response.url());
      if (kind === 'tasks' && url.origin === API && response.request().method() === 'DELETE' && response.status() === 204) {
        const match = url.pathname.match(/^\/tasks\/([^/]+)$/);
        const owner = match && this.ids.has(match[1]) ? this.taskOwners.get(match[1]) : undefined;
        if (match && owner !== undefined) deletedOwnTasks.set(match[1], owner);
      }
      if (url.pathname !== collection) return;
      this.api = ObservedApi.from(response);
      if (response.request().method() !== 'POST' || !response.ok()) return;
      const input = response.request().postDataJSON() as Row | null;
      if (!this.owns(input?.title ?? input?.name)) return;
      const pending = response.json().then((row: Row) => { if (row.id) this.ids.add(String(row.id)); }).catch(() => { /* Cleanup's exact-nonce list recovers lost acknowledgements. */ });
      this.pending.add(pending);
      void pending.finally(() => this.pending.delete(pending));
    };
    page.on('response', this.listener);
  }
  owns(name: unknown) { return typeof name === 'string' && (name === this.prefix || name.startsWith(`${this.prefix} `)); }
  remember(row: Row) {
    expect(this.owns(row.title ?? row.name), 'refuse to adopt a foreign record').toBe(true);
    this.ids.add(String(row.id));
    if (this.kind === 'tasks') {
      expect(Number.isSafeInteger(row.ownerId), 'owned task must have an exact actor').toBe(true);
      this.taskOwners.set(String(row.id), Number(row.ownerId));
    }
  }
  async list(): Promise<Row[]> {
    expect(this.api, 'the real UI collection request must establish the API and auth').toBeDefined();
    if (this.kind === 'tasks') return this.api!.json<Row[]>('/tasks?status=all');
    // Search narrows readback, while includeArchived keeps cleanup independent of view filters.
    const body = await this.api!.json<{ sessions: Row[] }>('/agent-sessions?scope=chats&includeArchived=true&limit=100&search=' + encodeURIComponent(this.prefix));
    return body.sessions;
  }
  async read(id: string): Promise<Row> {
    const body = await this.api!.json<Row | { session: Row }>(`${this.kind === 'tasks' ? '/tasks' : '/agent-sessions'}/${encodeURIComponent(id)}`);
    return ('session' in body ? body.session : body) as Row;
  }
  async open() {
    const collection = this.kind === 'tasks' ? '/tasks' : '/agent-sessions';
    const pending = responseFor(this.page, 'GET', collection);
    await this.page.goto(`rhythm://app/index.html#/${this.kind === 'tasks' ? 'tasks' : 'agents'}`);
    // The rail persists group collapse per user, and an absent entry is collapsed. Start every sessions test
    // with the No-project group open, as a user would leave it, so a new row is clickable whatever an earlier
    // test left behind. Tests about collapse itself set and restore their own state.
    if (this.kind === 'sessions') await this.page.evaluate(() => {
      const key = 'rhythm-agents-projects-open';
      let states: Record<string, boolean> = {};
      try { states = JSON.parse(localStorage.getItem(key) ?? '{}') ?? {}; } catch { /* malformed state is replaced */ }
      localStorage.setItem(key, JSON.stringify({ ...states, '': true }));
    });
    // Chromium may treat an unchanged hash route as same-document navigation, with no collection request.
    await this.page.reload();
    await waitForSignedIn(this.page);
    const response = await pending;
    await assertResponse(response, 'GET', collection, 200);
    this.api = ObservedApi.from(response);
    return response;
  }
  async prepare(suffix = '') {
    const name = this.prefix + suffix;
    if (this.kind === 'tasks') {
      await openTaskDialog(this.page);
      await this.page.getByTestId('task-create-title').fill(name);
    } else {
      this.directory ??= await mkdtemp(path.join('/private/tmp', `${this.prefix} `));
      await this.page.getByTestId('new-session-advanced').click();
      await selectSessionProfile(this.page);
      await this.page.getByTestId('advanced-name').fill(name);
      // Filling the same cwd twice may emit no change event and retain the previous session's branch.
      await this.page.getByTestId('advanced-cwd').fill('');
      await this.page.getByTestId('advanced-cwd').fill(this.directory);
      await this.page.getByTestId('advanced-isolate-worktree').uncheck();
      await expect(this.page.getByTestId('advanced-branch')).toHaveValue('');
    }
  }
  async create(suffix = ''): Promise<Row> {
    const name = this.prefix + suffix;
    await this.prepare(suffix);
    const collection = this.kind === 'tasks' ? '/tasks' : '/agent-sessions';
    await expect(this.page.getByTestId(this.kind === 'tasks' ? 'task-create-submit' : 'advanced-create')).toBeEnabled();
    const pending = responseFor(this.page, 'POST', collection);
    await this.page.getByTestId(this.kind === 'tasks' ? 'task-create-submit' : 'advanced-create').click();
    const response = await pending;
    if (this.kind === 'sessions') {
      expect(response.request().postDataJSON()).toMatchObject({ cwd: this.directory, isolateWorktree: false });
      expect(response.request().postDataJSON().stash).toBeUndefined();
    }
    const row = await response.json() as Row;
    if (row.id && this.owns(row.title ?? row.name)) this.remember(row);
    await assertResponse(response, 'POST', collection, 201);
    expect(row).toMatchObject(this.kind === 'tasks' ? { title: name } : { name, cwd: this.directory });
    if (this.kind === 'sessions') {
      // Regression caught: a visible 201 must identify the exact durable local row, not a response disconnected from persistence.
      expect(typeof row.id, 'POST /agent-sessions must return a durable local id').toBe('string');
      expect(await this.read(row.id)).toMatchObject({ id: row.id, name, cwd: this.directory });
    }
    return row;
  }
  async cleanup(options: { keepDirectory?: boolean } = {}) {
    this.page.off('response', this.listener);
    this.page.off('request', this.onRequest);
    await Promise.all(this.pending);
    if (!this.api) { expect(this.ids.size, 'no API available for owned-record cleanup').toBe(0); return; }
    const collection = this.kind === 'tasks' ? '/tasks' : '/agent-sessions';
    for (const row of await this.list()) if (this.owns(row.title ?? row.name)) this.remember(row);
    const rows = new Map<string, Row>();
    for (const id of this.ids) {
      const detail = await this.api.fetch(`${collection}/${encodeURIComponent(id)}`);
      if (detail.status === 404) continue;
      expect(detail.status, 'cleanup must read ownership before deleting').toBe(200);
      const value = await detail.json() as Row | { session: Row };
      const row = ('session' in value ? value.session : value) as Row;
      expect(this.owns(row.title ?? row.name), 'refusing to delete a record without this test nonce').toBe(true);
      rows.set(id, row);
    }
    // Deepest owned child first: a session hard delete also removes its local descendants,
    // so deleting a parent first would turn the children's next readback into a stray 404.
    const depth = (id: string) => {
      let hops = 0;
      for (let row = rows.get(id); typeof row?.parentSessionId === 'string' && rows.has(row.parentSessionId) && hops < 64; row = rows.get(row.parentSessionId)) hops += 1;
      return hops;
    };
    for (const id of [...rows.keys()].sort((left, right) => depth(right) - depth(left))) {
      const row = rows.get(id)!;
      if (this.kind === 'sessions') deletedOwnSessions.add(id);
      if (this.kind === 'tasks') {
        expect(Number.isSafeInteger(row.ownerId), 'task cleanup owner must be exact').toBe(true);
        expect(this.taskOwners.get(id), 'task owner changed before cleanup').toBe(Number(row.ownerId));
      }
      const removed = await this.api.fetch(`${collection}/${encodeURIComponent(id)}${this.kind === 'sessions' ? '/hard' : ''}`, { method: 'DELETE' });
      expect(removed.status, 'owned-record deletion must succeed').toBe(204);
      if (this.kind === 'tasks') deletedOwnTasks.set(id, Number(row.ownerId));
      expect((await this.api.fetch(`${collection}/${encodeURIComponent(id)}`)).status, 'deleted record still readable').toBe(404);
    }
    expect((await this.list()).filter(row => this.owns(row.title ?? row.name)), 'nonce-owned records leaked').toEqual([]);
    if (this.directory && !options.keepDirectory) await rm(this.directory, { recursive: true });
  }
}

const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
type ReadonlyDb = { prepare(sql: string): { get(...args: unknown[]): Row | undefined; all(...args: unknown[]): Row[] }; close(): void };
export function localRows(sql: string, ...args: unknown[]) {
  const Database = requireApi('better-sqlite3') as new (file: string, options: { readonly: true; fileMustExist: true }) => ReadonlyDb;
  const fixtureManifest = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (process.env.RHYTHM_QUALIFICATION_SANDBOX === '1' && !fixtureManifest)
    throw new Error('Sandbox database reads require explicit fixture authority');
  const dbPath = fixtureManifest ? readQualificationFixture(fixtureManifest, expectedRevision).manifest.dbPath
    : path.join(homedir(), 'Library/Application Support/Rhythm Electron/rhythm.db');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

/** Declare only the exact stale-card denial exercised by a private negative test. */
export function expectExpiredOwnedApprovalDenial(id: string, action: string, decisionNonce: string) {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'negative approval setup requires a disposable actor').toBeTruthy();
  expect(readQualificationFixture(manifestPath!, expectedRevision).manifest.syntheticActor).toBeDefined();
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  expect(decisionNonce.length).toBeGreaterThan(0);
  const rows = localRows('SELECT id,status,session_id,expires_at FROM agent_approvals WHERE id=? AND action=? AND decision_nonce=?', id, action, decisionNonce);
  expect(rows).toHaveLength(1);
  if (rows[0].session_id === null) expect(action).toMatch(/^\[smoke\] .+/);
  else {
    // Security-bound cards carry a server-authored label; ownership comes from the nonce-named session.
    expect(action).toMatch(/^Authorize [a-z.-]+$/);
    expect(localRows('SELECT name FROM agent_sessions WHERE id=?', rows[0].session_id))
      .toEqual([{ name: expect.stringMatching(/^\[smoke\] /) }]);
  }
  expect(rows[0]).toMatchObject({ id, status: 'pending' });
  expect(Date.parse(String(rows[0].expires_at))).toBeLessThan(Date.now());
  expiredOwnedApprovalIds.add(id);
}

/** Declare an exact nonexistent UUID before exercising the private artifact's unavailable state. */
export function expectAbsentPrivateArtifact(id: string) {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'negative artifact check requires a disposable actor').toBeTruthy();
  const manifest = readQualificationFixture(manifestPath!, expectedRevision).manifest;
  expect(manifest.syntheticActor).toBeDefined();
  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(localRows('SELECT id FROM live_artifacts WHERE id=?', id)).toEqual([]);
  absentPrivateArtifactIds.set(id, manifest.ownerUserId);
}

/** Permit only the observed CAS rejection of a nonce-created private profile. */
export function expectStalePrivateProfileConflict(id: string, winnerLabel: string, revision: number) {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'negative profile check requires a disposable actor').toBeTruthy();
  expect(readQualificationFixture(manifestPath!, expectedRevision).manifest.syntheticActor).toBeDefined();
  expect(id).toMatch(/^smoke-[a-z0-9-]+$/);
  expect(winnerLabel).toMatch(/^\[smoke\] profile revision [a-f0-9-]+ API winner$/);
  expect(revision).toBe(1);
  expect(localRows('SELECT id,label,revision FROM agent_configs WHERE id=?', id))
    .toEqual([{ id, label: winnerLabel, revision }]);
  stalePrivateProfileIds.add(id);
}

/** Permit only the exact 409 from approving a nonce-created proposal already retired by a revision request. */
export function expectRetiredProposalApprovalConflict(proposalId: string, ownerUserId: number) {
  // The nonce-created ids of its two callers: org-evaluation-revise and w5-review-evaluated-proofs ('good' variant).
  expect(proposalId).toMatch(/^smoke-(revision-proposal|w5proof-good)-[a-f0-9]{12}$/);
  expect(localRows('SELECT status FROM agent_org_proposals WHERE id=?', proposalId)).toEqual([{ status: 'revision-requested' }]);
  retiredProposalApprovals.set(proposalId, ownerUserId);
}

/** Permit only the scheduler's exact error line for a nonce-named Reviewer cycle that ended inconclusive. */
export function expectInconclusiveReviewerCycle(taskName: string, cycle: { status: string; failureReason: string | null }) {
  expect(taskName).toMatch(/^\[smoke\] Actual Org Reviewer [a-f0-9]+$/);
  expect(cycle.status).toBe('inconclusive');
  expect(cycle.failureReason).toEqual(expect.any(String));
  inconclusiveReviewerCycles.set(taskName, cycle.failureReason!);
}

/**
 * Permit only the scheduler's exact failure line for a nonce-named w5 schedule whose run this test deliberately failed
 * (its scripted provider returned an error). `error` is the run's stored error, read back from GET /agent-schedules/:id/runs.
 */
export function expectOwnedScheduledRunFailure(taskName: string, error: string) {
  expect(taskName).toMatch(/^\[smoke\] w5[a-z]+[a-f0-9]{8} [ -~]+$/);
  expect(error).toMatch(/^\[[a-z_]+\] \S[^\n]*$/);
  failedOwnedScheduledRuns.set(taskName, error);
}

/** Permit only Electron's own log of a Bot Crossing IPC call this test deliberately sent from a revoked document. */
export function expectColonyIpcDenial(channel: 'colony:action:run') {
  deniedColonyChannels.add(channel);
}

/**
 * Declare that this test signs out (an in-app account switch) while an embedded Hermes child it opened may still be
 * starting its backend. Sign-out closes that child's renderer first (hermes-view.mjs closeOwnedView), then disposes its
 * host, which aborts the unready backend; the dead renderer's in-flight 'hermes:connection'/'hermes:api' invokes reject
 * with "superseded" and Electron logs every rejected ipcMain.handle. Nobody receives those rejections, and serving them
 * from the next identity's backend would be a cross-identity leak, so permits only that exact line. The test must
 * still assert the old child closed, its backend exited, and the next identity's Hermes is usable.
 */
export function expectHermesStartSupersededAtSignOut() {
  hermesStartSupersededAtSignOut = true;
}

/** Read one file descriptor so replacement cannot mix the identity and bytes of different logs. */
function readHermesAuditLog(): HermesAuditLog {
  const fd = openSync(PACKAGED_LOG_PATH, 'r');
  try {
    const before = fstatSync(fd);
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    const current = statSync(PACKAGED_LOG_PATH);
    if (!before.isFile() || before.dev !== after.dev || before.ino !== after.ino || after.size < bytes.length
      || current.dev !== after.dev || current.ino !== after.ino)
      throw new Error('Hermes sign-out log identity changed during read');
    return { bytes, dev: after.dev, ino: after.ino };
  } finally { closeSync(fd); }
}

/** Seal only the intentional sign-out interval, after these exact old Pages close and before reconnect/sign-in. */
export function beginHermesSignOutAudit(appPath: string, shell: Page, guests: readonly Page[]): () => void {
  const captured = [...guests];
  if (shell.isClosed() || captured.some(guest => guest.isClosed()))
    throw new Error('Hermes sign-out requires the live old shell and captured guests');
  const start = readHermesAuditLog();
  const prefix = createHash('sha256').update(start.bytes).digest('hex');
  let sealed = false;
  return () => {
    if (sealed || !shell.isClosed() || captured.some(guest => !guest.isClosed()))
      throw new Error('Hermes sign-out requires confirmed old shell and Hermes guest closure');
    const end = readHermesAuditLog();
    if (start.dev !== end.dev || start.ino !== end.ino || end.bytes.length < start.bytes.length
      || createHash('sha256').update(end.bytes.subarray(0, start.bytes.length)).digest('hex') !== prefix)
      throw new Error('Hermes sign-out log identity or prefix changed');
    sealed = true;
    // With no captured guest there is no evidence that this error belongs to an old Hermes host.
    if (!captured.length) return;
    const host = pathToFileURL(path.join(appPath, 'Contents/Resources/hermes-desktop/electron/embedded-host.mjs')).href;
    // Exact stack from pinned Hermes 2ad39a4cd. The identically worded connect2 throw is NOT a cancellation.
    const block = Buffer.from(`Error occurred in handler for 'hermes:api': Error: Embedded Hermes host is disposed.\n`
      + `    at prepareNativeOwnedAttempt (${host}:29145:11)\n`
      + `    at Object.prepare (${host}:29651:27)\n`
      + `    at ${host}:25637:86\n`);
    hermesSignOutSpans.push({ dev: end.dev, ino: end.ino, start: start.bytes.length, end: end.bytes.length,
      digest: createHash('sha256').update(end.bytes).digest('hex'), block });
  };
}

function hermesSignOutErrorOffsets(log: HermesAuditLog): Set<number> {
  const accepted = new Set<number>();
  for (const span of hermesSignOutSpans) {
    if (span.dev !== log.dev || span.ino !== log.ino || log.bytes.length < span.end
      || createHash('sha256').update(log.bytes.subarray(0, span.end)).digest('hex') !== span.digest)
      throw new Error('Hermes sign-out log identity or prefix changed after closure proof');
    let at = log.bytes.indexOf(span.block, span.start);
    while (at >= 0 && at + span.block.length <= span.end) {
      if (at === 0 || log.bytes[at - 1] === 10) accepted.add(at);
      at = log.bytes.indexOf(span.block, at + span.block.length);
    }
  }
  return accepted;
}

/** Permit one exact handled-API error line a nonce-owned negative case deliberately triggers (consumed once). */
export function expectOwnedApiErrorLine(line: string) {
  expect(line).toMatch(/^\[api_server\] \[ERROR\] Handled [A-Za-z_]+ (GET|POST|PATCH|PUT|DELETE) \/\S+ — [^{}]+ \{ authUserId: (\d+|null) \}$/);
  ownedApiErrorLines.set(line, (ownedApiErrorLines.get(line) ?? 0) + 1);
}

/**
 * Declare that this test deliberately restarts the owned engine (a provider/config rewrite or packaged.restart()).
 * Permits only the API's transient bridge-reattach lines; the test must still assert recovery itself.
 */
export function expectOwnedEngineRestart() {
  ownedEngineRestart = true;
}

/** Allow only main's ownership readback NOT_FOUND for a disposable foreign or deleted Colony row. */
export function expectColonyOwnershipDenial(sessionId: string) {
  expect(sessionId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  colonyOwnershipDenials.add(sessionId);
  // The stale row is hard-deleted; OwnedRecords cleanup then reads it and gets a 404.
  deletedOwnSessions.add(sessionId);
}

export const test = packagedTest.extend<{ tasks: OwnedRecords; sessions: OwnedRecords; audit: void }, { engineColdStart: void }>({
  // Once per launched app: the first post-ready engine reconciliation took 16-58s+ in packaged
  // runs, longer than any per-test budget. Spend it here, under the worker's own timeout.
  engineColdStart: [async ({ packaged }, use) => {
    void packaged;
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
    if (process.env.RHYTHM_QUALIFICATION_SANDBOX === '1' && process.env.RHYTHM_FEATURE_MODEL === '1' && manifestPath) {
      const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
      const actor = manifest.syntheticActor;
      const loan = actor?.modelLoan;
      if (actor && loan) {
        const provider = loan.provider ?? 'openai';
        expect(['openai', 'anthropic']).toContain(provider);
        expect(loan.stopAt, 'The fixture loan must still be active').toBeGreaterThan(Date.now());
        const api = new ObservedApi(API, { authorization: `Bearer ${readFileSync(actor.tokenPath, 'utf8')}` });
        // Runtime health can precede the first authorized provider catalog.
        // Warm the read before the case audit without changing visibility or model policy.
        await expect.poll(async () => {
          const rows = await api.json<Array<{ provider: string; authorized: boolean; available?: boolean | 'unknown' }>>('/agents/models/catalog/full');
          return rows.some(row => row.provider === provider && row.authorized === true && row.available !== false);
        }, { timeout: 15_000, intervals: [250, 500, 1_000], message: 'The exact loaned provider must be authorized before the case starts' }).toBe(true);
      }
    }
    await use();
  }, { scope: 'worker', auto: true, timeout: 180_000 }],
  tasks: async ({ page }, use) => { const records = new OwnedRecords(page, 'tasks'); try { await use(records); } finally { await records.cleanup(); } },
  sessions: async ({ page }, use) => { const records = new OwnedRecords(page, 'sessions'); try { await use(records); } finally { await records.cleanup(); } },
  audit: [async ({ page, packaged }, use, info) => {
    const identity = JSON.parse(readFileSync(path.join(packaged.appPath, 'Contents/Resources/api_server/build-identity.json'), 'utf8'));
    expect(identity, 'UNVERIFIED: packaged API is not built from the mega source head').toMatchObject({ schemaVersion: 1, sourceRevision: expectedRevision });
    const health = await fetch(`${ENGINE}/global/health`, { signal: AbortSignal.timeout(20_000) });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ healthy: true, version: `0.0.0-rhythm-${expectedRevision}` });
    await waitForApiEngineReadiness();
    await waitForSignedIn(page);
    const log = PACKAGED_LOG_PATH;
    const offset = statSync(log).size;
    packaged.pageErrors.length = 0;
    deletedOwnSessions.clear();
    deletedOwnTasks.clear();
    expiredOwnedApprovalIds.clear();
    absentPrivateArtifactIds.clear();
    stalePrivateProfileIds.clear();
    retiredProposalApprovals.clear();
    inconclusiveReviewerCycles.clear();
    failedOwnedScheduledRuns.clear();
    deniedColonyChannels.clear();
    colonyOwnershipDenials.clear();
    ownedApiErrorLines.clear();
    ownedEngineRestart = false;
    hermesStartSupersededAtSignOut = false;
    hermesSignOutSpans.length = 0;
    try { await use(); } finally {
      // After packaged.restart() the test-scoped page is closed; unroute the live one.
      await packaged.page.unrouteAll({ behavior: 'wait' });
      // Private per-case evidence survives the next worker truncating the shared app log.
      // A relaunch truncates the log; then every line in it belongs to this test.
      const capturedLog = readHermesAuditLog();
      const bytes = capturedLog.bytes;
      const freshStart = bytes.length < offset ? 0 : offset;
      const fresh = bytes.subarray(freshStart).toString('utf8');
      // CROSS-01 keeps the same error predicates below; only its persisted diagnostic copy is counts/hash-only.
      await info.attach('runtime-output', crossPrivacyRuntimeAttachment(info, bytes.subarray(freshStart))
        ?? { body: fresh, contentType: 'text/plain' });
      expect(packaged.pageErrors, 'uncaught renderer errors during this test').toEqual([]);
      const signOutErrors = hermesSignOutErrorOffsets(capturedLog);
      let lineOffset = freshStart;
      const unexpected = fresh.split('\n').filter(line => {
        const at = lineOffset;
        lineOffset += Buffer.byteLength(line, 'utf8') + 1;
        return /\[ERROR\]|^Error occurred in handler for /.test(line) && !signOutErrors.has(at);
      }).filter(line => ![...deletedOwnSessions].some(id =>
        line.includes(`Handled NOT_FOUND GET /agent-sessions/${id} — AgentSession not found`)
        || line.includes(`Handled NOT_FOUND GET /agent-sessions/${id}?transcriptLimit=50 — AgentSession not found`)
        || line.includes(`Handled NOT_FOUND GET /agent-sessions/${id}/pending-permissions — AgentSession not found`)
        || line.includes(`Handled NOT_FOUND GET /agent-sessions/${id}/messages?limit=200 — AgentSession not found`)
        || line.includes(`Handled NOT_FOUND GET /agent-sessions/${id}/model-provenance — AgentSession not found`)));
      const unplanned = unexpected.filter(line => ![...expiredOwnedApprovalIds].some(id =>
        line.includes(`Handled FORBIDDEN PATCH /agent-approvals/${id} — This approval expired; ask for a new proposal`)));
      // FORCE_COLOR under Playwright adds SGR around numbers/null. Normalize
      // only those presentation bytes, retaining exact route, actor and text.
      const taskNotFoundCounts = new Map<string, number>();
      const errors = unplanned.filter(raw => {
        const line = raw.replace(/\u001b\[[0-9;]*m/g, '');
        const taskError = line.match(/^\[api_server\] \[ERROR\] Handled NOT_FOUND GET \/tasks\/([^/?]+) — Task not found \{ authUserId: (\d+) \}$/);
        if (taskError && deletedOwnTasks.get(taskError[1]) === Number(taskError[2])) {
          const count = (taskNotFoundCounts.get(taskError[1]) ?? 0) + 1;
          taskNotFoundCounts.set(taskError[1], count);
          if (count <= 2) return false;
        }
        if (ownedEngineRestart && ENGINE_RESTART_LINES.some(pattern => pattern.test(line))) return false;
        if (hermesStartSupersededAtSignOut && HERMES_SIGN_OUT_SUPERSEDED.test(line)) return false;
        const owned = ownedApiErrorLines.get(line) ?? 0;
        if (owned > 0) { ownedApiErrorLines.set(line, owned - 1); return false; }
        return ![...absentPrivateArtifactIds].some(([id, owner]) =>
          line === `[api_server] [ERROR] Handled NOT_FOUND GET /live-artifacts/${id} — Live artifact not found { authUserId: ${owner} }`)
          && ![...stalePrivateProfileIds].some(id =>
            line === `[api_server] [ERROR] Handled CONFLICT PATCH /agent-configs/${id} — Agent config changed; reload before saving { authUserId: null }`)
          && ![...retiredProposalApprovals].some(([id, owner]) =>
            line === `[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${id}/approve — A revision was requested for this evaluated proposal; the original cannot be approved { authUserId: ${owner} }`)
          && ![...inconclusiveReviewerCycles].some(([name, reason]) =>
            line === `[api_server] [ERROR] [AgentScheduler] Task "${name}" failed: [infra_config] ${reason}`)
          && ![...failedOwnedScheduledRuns].some(([name, error]) =>
            line === `[api_server] [ERROR] [AgentScheduler] Task "${name}" failed: ${error}`)
          && ![...deniedColonyChannels].some(channel =>
            line === `Error occurred in handler for '${channel}': Error: Bot Crossing IPC denied`)
          && ![...colonyOwnershipDenials].some(id =>
            line.includes(`Handled NOT_FOUND GET /agent-sessions/${id}/ownership — AgentSession not found`));
      });
      expect(errors, 'unexpected app errors in this test window').toEqual([]);
    }
  }, { auto: true }],
});
