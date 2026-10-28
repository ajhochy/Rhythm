// The packaged API's own build-bound router qualification fixture (POST /qualification-fixtures, mode
// router-exhaustion): one owner-A Auto session whose Grid turn runs the PRODUCTION router (routeGridTurn,
// applyGridAccount, setRouterDecision, attempts ledger, decision log) against invented inventory —
// two OpenAI accounts (A 90% / B 60% remaining), one candidate openai/gpt-6.1-sol·xhigh, classifier
// disabled (rules fallback) — and then stops before the SDK. No provider or model call is ever made.
// ponytail: the server returns only the fixture id; the session is found by the cwd the server assigns.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { API, ENGINE, ObservedApi, expect, expectedRevision, expectOwnedApiErrorLine, localRows, type Row } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

export const PRE_SDK_STOP = 'Qualification router observation complete; intentional pre-SDK stop.';
export const ROUTING_UNAVAILABLE = 'Routing state is unavailable. This request was not sent.';
export const FIXTURE_MODEL = 'openai/gpt-6.1-sol';

export type GridAttempt = {
  classification: { tier: number; category: string; source: string; reason: string };
  result: { kind: string; applied: boolean; model: string | null; provider: string | null; accountId: string | null;
    accountSource: string; effortRequested: string | null; effortApplied: string | null; reason: string;
    trace: Array<{ action: string; accountId?: string; model?: string; reason?: string }> };
};

export function gridAttempts(sessionId: string): GridAttempt[] {
  return localRows('SELECT classification_json,result_json FROM agent_router_grid_attempts WHERE session_id=? ORDER BY id', sessionId)
    .map(row => ({ classification: JSON.parse(String(row.classification_json)), result: JSON.parse(String(row.result_json)) }));
}

export function routerFixtureManifest() {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'the router qualification fixture requires the disposable fixture manifest').toBeTruthy();
  expect(process.env.RHYTHM_FEATURE_MODEL, 'router fixture cases are no-model').not.toBe('1');
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'only the disposable synthetic actor may create router fixtures').toBeDefined();
  return manifest;
}

/** One server-created router fixture session; every delete is checked against the cwd the server bound to it. */
export class RouterFixtureSession {
  readonly manifest = routerFixtureManifest();
  readonly api = new ObservedApi(API, { authorization: `Bearer ${readFileSync(this.manifest.syntheticActor.tokenPath, 'utf8')}` });
  fixtureId = '';
  session!: Row & { sdkSessionId: string; projectId: string; cwd: string };
  private readonly children: string[] = [];

  /** Directory holding the fixture's invented OpenAI inventory (router/<fixtureId>/openai.json). */
  get inventoryPath() { return path.join(this.manifest.fixtureRoot, 'router', this.fixtureId, 'openai.json'); }

  async create() {
    const response = await this.api.fetch('/qualification-fixtures', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerId: this.manifest.ownerId, fixtureRoot: this.manifest.fixtureRoot, mode: 'router-exhaustion', requestId: `w5-router-${randomUUID()}` }),
    });
    const body = await response.json() as { id?: string; refusal?: string };
    expect(response.status, `router fixture creation: ${JSON.stringify(body)}`).toBe(201);
    expect(body.id).toMatch(/^[a-f0-9-]{36}$/);
    this.fixtureId = body.id!;
    const cwd = path.join(this.manifest.fixtureRoot, 'workspaces', this.fixtureId);
    const rows = localRows('SELECT id,sdk_session_id,project_id,cwd,owner_user_id,model_mode,router_decided_at,openai_account_id,openai_account_source FROM agent_sessions WHERE cwd=?', cwd);
    expect(rows, 'the fixture binds exactly one session to its own workspace').toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner_user_id: this.manifest.ownerUserId, model_mode: 'auto', router_decided_at: null, openai_account_id: null, openai_account_source: null });
    this.session = { ...rows[0], id: String(rows[0].id), sdkSessionId: String(rows[0].sdk_session_id), projectId: String(rows[0].project_id), cwd };
    expect(existsSync(this.inventoryPath), 'the fixture inventory lives inside the disposable fixture root').toBe(true);
    return this.session;
  }

  /** The real HTTP prompt route; under this fixture every turn ends in a gateway error frame (502). */
  async prompt(text: string): Promise<string> {
    const response = await this.api.fetch(`/agent-sessions/${this.session.id}/prompt`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: text }),
    });
    const body = await response.json() as { error?: { code?: string; message?: string } };
    expect(response.status, `prompt route: ${JSON.stringify(body)}`).toBe(502);
    expect(body.error?.code).toBe('PROMPT_DISPATCH_FAILED');
    const message = String(body.error?.message);
    // The prompt route logs its own handled 502; permit exactly this one line per turn.
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled PROMPT_DISPATCH_FAILED POST /agent-sessions/${this.session.id}/prompt — ${message} { authUserId: ${this.manifest.ownerUserId} }`);
    return message;
  }

  /** A real engine child of the fixture session (the same session.created{parentID} a task tool emits). */
  async engineChild(title: string): Promise<Row> {
    const response = await fetch(`${ENGINE}/session?directory=${encodeURIComponent(this.session.cwd)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parentID: this.session.sdkSessionId, title }), signal: AbortSignal.timeout(20_000),
    });
    expect(response.status, 'real engine child creation').toBe(200);
    const child = await response.json() as { id: string; parentID: string };
    expect(child.parentID).toBe(this.session.sdkSessionId);
    await expect.poll(() => localRows('SELECT id FROM agent_sessions WHERE sdk_session_id=?', child.id).length,
      { timeout: 20_000, message: 'the engine session.created event must reconcile a durable child row' }).toBe(1);
    const row = localRows('SELECT * FROM agent_sessions WHERE sdk_session_id=?', child.id)[0];
    this.children.push(String(row.id));
    return row;
  }

  /** Children first; each delete is ownership-checked, then proven in API, SQLite and engine. */
  async cleanup() {
    if (!this.fixtureId || !this.session) return;
    const errors: unknown[] = [];
    for (const id of [...this.children, this.session.id]) {
      try {
        const rows = localRows('SELECT owner_user_id,cwd,sdk_session_id,parent_session_id FROM agent_sessions WHERE id=?', id);
        if (!rows.length) continue;
        expect(rows[0].owner_user_id, 'refusing to delete a foreign session').toBe(this.manifest.ownerUserId);
        expect(id === this.session.id ? rows[0].cwd : rows[0].parent_session_id, 'refusing to delete outside this fixture')
          .toBe(id === this.session.id ? this.session.cwd : this.session.id);
        const removed = await this.api.fetch(`/agent-sessions/${id}/hard`, { method: 'DELETE' });
        expect(removed.status, 'fixture session hard delete').toBe(204);
        expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${id} — AgentSession not found { authUserId: ${this.manifest.ownerUserId} }`);
        expect((await this.api.fetch(`/agent-sessions/${id}`)).status).toBe(404);
        expect(localRows('SELECT id FROM agent_sessions WHERE id=?', id)).toEqual([]);
        const engine = await fetch(`${ENGINE}/session/${encodeURIComponent(String(rows[0].sdk_session_id))}?directory=${encodeURIComponent(this.session.cwd)}`, { signal: AbortSignal.timeout(20_000) });
        expect(engine.status, 'engine identity survived permanent delete').toBe(404);
      } catch (error) { errors.push(error); }
    }
    try {
      const project = localRows('SELECT id,cwd,coordinator_owner_user_id FROM projects WHERE id=?', this.session.projectId);
      if (project.length) {
        expect(project[0]).toMatchObject({ cwd: this.session.cwd, coordinator_owner_user_id: this.manifest.ownerUserId });
        expect((await this.api.fetch(`/projects/${this.session.projectId}`, { method: 'DELETE' })).status).toBe(204);
        expect(localRows('SELECT id FROM projects WHERE id=?', this.session.projectId)).toEqual([]);
      }
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'router fixture cleanup failed');
  }
}

/**
 * A transient global OpenAI store holding only an inert copy of the fixture's account id, so the real
 * PATCH /agent-sessions/:id pin route (which validates the global inventory) accepts it. needs_relogin and no
 * ChatGPT workspace id keep it network-inert; it must not pre-exist (a model loan would own this file).
 */
export class TransientGlobalOpenAiAccount {
  readonly file: string;
  constructor(fixtureRoot: string, readonly id: string) { this.file = path.join(fixtureRoot, 'openai-accounts.json'); }
  seed() {
    expect(existsSync(this.file), 'refusing to replace an existing global OpenAI account store').toBe(false);
    const account = { id: this.id, label: `[smoke] w5 pin ${this.id}`, access: `smoke-synthetic-${randomUUID()}`, refresh: `smoke-synthetic-${randomUUID()}`, expires: Date.UTC(2099, 0, 1), status: 'needs_relogin' };
    writeFileSync(this.file, JSON.stringify({ version: 1, accounts: [account], defaultAccountId: this.id, routing: {}, pinned: {} }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    expect(statSync(this.file).mode & 0o777).toBe(0o600);
  }
  cleanup() {
    if (!existsSync(this.file)) return;
    const stored = JSON.parse(readFileSync(this.file, 'utf8')) as { accounts: Array<{ id: string; label: string }> };
    expect(stored.accounts.map(a => [a.id, a.label]), 'only the seeded account may be removed').toEqual([[this.id, `[smoke] w5 pin ${this.id}`]]);
    unlinkSync(this.file);
  }
}
