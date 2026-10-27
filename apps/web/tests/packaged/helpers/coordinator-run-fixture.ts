/**
 * Nonce-owned Coordinator coding runs on the disposable fixture's primary root.
 *
 * Why raw SQLite for the run rows: a delegation can only be dispatched by a
 * signed in-turn `rhythm_start_coordinator_goal` call, i.e. a real model turn,
 * and the async child is then prompted. The no-model tier may make neither.
 * So the GOAL is captured through the real API (POST /coordinator-conversations/goals)
 * and only the dispatch receipt is written here, with the exact shapes the
 * product writes:
 *   - child `agent_sessions` (like AgentDelegationService's child row),
 *   - `agent_async_delegations` (AgentAsyncDelegationsRepository.create/mark*),
 *   - the manager `coordinator_conversation_commands` row and replay JSON
 *     (CoordinatorConversationsRepository.reserve/settleGoalDelegation +
 *     writeJournalCommand, intent hash = goalDelegationIntentHash).
 * Statuses are only dispatched/notified/failed/cancelled. NEVER 'completed' or
 * 'waking': the root's next idle would claim those and wake it (a model call).
 * Every read the test asserts goes through the real packaged API and UI.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { expect, ENGINE, ObservedApi, expectedRevision, localRows } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

export type SeedStatus = 'running' | 'finished' | 'failed' | 'cancelled';
export type CoordinatorRun = { goalId: string; objective: string; repoPath: string | null;
  delegationId: string | null; childSessionId: string | null; worktreePath: string | null;
  branch: string | null; status: string; reported: boolean; terminalAt: string | null;
  usage: { totalTokens: number } };
export type SeededRun = { status: SeedStatus; goalId: string; goalCommandKey: string; delegateCommandKey: string;
  objective: string; delegationId: string; childSessionId: string; specialistId: string | null;
  branch: string; totalTokens: number };
type Root = { id: string; project_id?: unknown };
type Db = { prepare(sql: string): { run(...args: unknown[]): { changes: number };
  get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Array<Record<string, unknown>> };
  transaction<T>(fn: () => T): () => T; close(): void };

const requireApi = createRequire(new URL('../../../../api_server/package.json', import.meta.url));
const DELEGATION_STATUS: Record<SeedStatus, string> = { running: 'dispatched', finished: 'notified', failed: 'failed', cancelled: 'cancelled' };
const tokens = (total: number) => JSON.stringify({ input: total - 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 }, total });

export class CoordinatorRunFixture {
  readonly nonce = randomUUID().slice(0, 8);
  readonly marker = `[smoke] coordinator runs ${this.nonce}`;
  readonly runs: SeededRun[] = [];
  readonly decoys: Array<{ delegationId: string; childSessionId: string }> = [];
  private readonly dbPath: string;
  private readonly ownerUserId: number;
  private readonly projectId: string;
  private boundSdkSessionId: string | null = null;
  private holdBefore: unknown = undefined;
  private cwd = '';

  constructor(readonly root: Root, readonly api: ObservedApi) {
    const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
    expect(manifestPath, 'UNVERIFIED: run seeding requires the disposable qualification fixture').toBeTruthy();
    const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
    expect(manifest.syntheticActor, 'run seeding requires the synthetic actor').toBeDefined();
    const dbPath = realpathSync(manifest.dbPath);
    expect(dbPath.startsWith(`${realpathSync(manifest.fixtureRoot)}/`), 'only the fixture-owned database may be written').toBe(true);
    this.dbPath = dbPath;
    this.ownerUserId = manifest.ownerUserId;
    expect(typeof root.project_id).toBe('string');
    this.projectId = String(root.project_id);
  }

  private db<T>(work: (db: Db) => T): T {
    const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => Db;
    const db = new Database(this.dbPath, { fileMustExist: true });
    try { return db.transaction(() => work(db))(); } finally { db.close(); }
  }

  private body() { return { sessionId: this.root.id, projectId: this.projectId }; }

  /** The authoritative run list: the same POST the Runs card makes. */
  async list(): Promise<CoordinatorRun[]> {
    const response = await this.api.fetch('/coordinator-conversations/runs', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(this.body()) });
    expect(response.status, 'POST /coordinator-conversations/runs').toBe(200);
    const result = await response.json() as { kind: string; runs: CoordinatorRun[] };
    expect(result.kind).toBe('runs');
    return result.runs;
  }

  rootMessageIds(): number[] {
    return localRows('SELECT id FROM agent_session_messages WHERE session_id=? ORDER BY id', this.root.id).map(row => Number(row.id));
  }

  delegation(id: string) {
    return localRows('SELECT status,notified_at,error_text,completed_at FROM agent_async_delegations WHERE id=?', id)[0];
  }

  async seed(specs: Array<{ status: SeedStatus; totalTokens?: number; specialistTokens?: number }>, { decoy = false } = {}) {
    const rootRow = this.db(db => db.prepare(`SELECT owner_user_id,project_id,profile_id,sdk_session_id,cwd,
      coordinator_command_storage AS storage,coordinator_command_hold AS hold FROM agent_sessions WHERE id=?`).get(this.root.id));
    expect(rootRow, 'primary root must exist').toBeDefined();
    expect(rootRow).toMatchObject({ owner_user_id: this.ownerUserId, project_id: this.projectId, storage: 'rows_v1', hold: null });
    expect(rootRow!.profile_id, 'runs are listed only for a profiled primary root').toEqual(expect.any(String));
    this.holdBefore = rootRow!.hold;
    this.cwd = String(rootRow!.cwd);
    let parentSdkSessionId = rootRow!.sdk_session_id as string | null;
    if (!parentSdkSessionId) {
      // A run's parent SDK identity must equal the root's binding. A real empty
      // engine session (no prompt, no model) is bound only for this test.
      const created = await fetch(`${ENGINE}/session?directory=${encodeURIComponent(this.cwd)}`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: this.marker }), signal: AbortSignal.timeout(20_000) });
      expect(created.status, 'engine session create').toBe(200);
      const id = (await created.json() as { id: string }).id;
      expect(id).toMatch(/^ses_/);
      this.boundSdkSessionId = id;
      expect(this.db(db => db.prepare('UPDATE agent_sessions SET sdk_session_id=? WHERE id=? AND owner_user_id=? AND sdk_session_id IS NULL')
        .run(id, this.root.id, this.ownerUserId).changes), 'bind only an unbound root').toBe(1);
      parentSdkSessionId = id;
    }

    for (const [index, spec] of specs.entries()) {
      const objective = `${this.marker} run ${index + 1} ${spec.status}`;
      const goalCommandKey = `smoke-runs-${this.nonce}-${index + 1}`;
      const conversation = JSON.parse(String(localRows('SELECT coordinator_conversation_json AS c FROM agent_sessions WHERE id=?', this.root.id)[0].c)) as { controlRevision: number };
      const response = await this.api.fetch('/coordinator-conversations/goals', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...this.body(), expectedControlRevision: conversation.controlRevision, commandKey: goalCommandKey, objective }) });
      expect(response.status, 'POST /coordinator-conversations/goals').toBe(201);
      const created = await response.json() as { kind: string; goal: { id: string; revision: number; state: string } };
      expect(created).toMatchObject({ kind: 'created', goal: { objective, state: 'captured', revision: 1 } });
      const run: SeededRun = { status: spec.status, goalId: created.goal.id, goalCommandKey,
        delegateCommandKey: `${goalCommandKey}-delegate`, objective, delegationId: randomUUID(),
        childSessionId: randomUUID(), specialistId: spec.specialistTokens === undefined ? null : randomUUID(),
        branch: `smoke/coordinator-runs-${this.nonce}-${index + 1}`,
        totalTokens: (spec.totalTokens ?? 0) + (spec.specialistTokens ?? 0) };
      this.runs.push(run);
      const now = new Date().toISOString();
      const terminal = spec.status === 'running' ? null : now;
      const command = { key: run.delegateCommandKey,
        intentHash: createHash('sha256').update(JSON.stringify({ kind: 'delegate_goal', goalId: run.goalId,
          parentSdkSessionId, targetAgentConfigId: 'workflow-orchestrator' })).digest('hex'),
        kind: 'delegate_goal', goalId: run.goalId, parentSdkSessionId, targetAgentConfigId: 'workflow-orchestrator',
        state: 'dispatched', delegationId: run.delegationId, childSessionId: run.childSessionId };
      this.db(db => {
        const session = db.prepare(`INSERT INTO agent_sessions (id,agent_kind,status,cwd,name,owner_user_id,project_id,
          parent_session_id,worktree_branch,is_system,category,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,0,'chat',?,?,?)`);
        session.run(run.childSessionId, 'workflow-orchestrator', 'idle', this.cwd, `${objective} child`, this.ownerUserId,
          this.projectId, this.root.id, run.branch, now, now, now);
        const usage = db.prepare(`INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,tokens_json,cost)
          VALUES (?,'output',?,?,?,0)`);
        if (spec.totalTokens) usage.run(run.childSessionId, `${objective} usage`, `${objective} usage`, tokens(spec.totalTokens));
        if (run.specialistId) {
          session.run(run.specialistId, 'verification-gate', 'idle', this.cwd, `${objective} specialist`, this.ownerUserId,
            this.projectId, run.childSessionId, run.branch, now, now, now);
          usage.run(run.specialistId, `${objective} specialist usage`, `${objective} specialist usage`, tokens(spec.specialistTokens!));
        }
        db.prepare(`INSERT INTO agent_async_delegations (id,parent_session_id,child_session_id,target_agent_config_id,status,
          completion_text,error_text,completed_at,notified_at,created_at,updated_at) VALUES (?,?,?,'workflow-orchestrator',?,?,?,?,?,?,?)`)
          .run(run.delegationId, this.root.id, run.childSessionId, DELEGATION_STATUS[spec.status],
            spec.status === 'finished' ? `${objective} result` : null, spec.status === 'failed' ? `${objective} error` : null,
            spec.status === 'running' || spec.status === 'cancelled' ? null : terminal,
            spec.status === 'finished' ? terminal : null, now, now);
        const ordinal = Number(db.prepare(`SELECT COALESCE(MAX(journal_ordinal),0)+1 AS n
          FROM coordinator_conversation_commands WHERE root_session_id=?`).get(this.root.id)!.n);
        db.prepare(`INSERT INTO coordinator_conversation_commands
          (root_session_id,command_key,owner_user_id,project_id,kind,intent_hash,replay_json,created_at,updated_at,
            goal_id,goal_revision,role,attempt_ordinal,target_agent_config_id,child_session_id,delegation_id,journal_ordinal)
          VALUES (?,?,?,?,'delegate_goal',?,?,?,?,?,1,'manager',1,'workflow-orchestrator',?,?,?)`)
          .run(this.root.id, command.key, this.ownerUserId, this.projectId, command.intentHash, JSON.stringify(command),
            now, now, run.goalId, run.childSessionId, run.delegationId, ordinal);
      });
    }
    if (decoy) {
      // An ordinary async delegation of the root with no Coordinator goal command.
      const decoyRun = { delegationId: randomUUID(), childSessionId: randomUUID() };
      this.decoys.push(decoyRun);
      const now = new Date().toISOString();
      this.db(db => {
        db.prepare(`INSERT INTO agent_sessions (id,agent_kind,status,cwd,name,owner_user_id,project_id,parent_session_id,
          is_system,category,last_activity_at,created_at,updated_at) VALUES (?,'workflow-orchestrator','idle',?,?,?,?,?,0,'chat',?,?,?)`)
          .run(decoyRun.childSessionId, this.cwd, `${this.marker} decoy child`, this.ownerUserId, this.projectId, this.root.id, now, now, now);
        db.prepare(`INSERT INTO agent_async_delegations (id,parent_session_id,child_session_id,target_agent_config_id,status,
          created_at,updated_at) VALUES (?,?,?,'workflow-orchestrator','dispatched',?,?)`)
          .run(decoyRun.delegationId, this.root.id, decoyRun.childSessionId, now, now);
      });
    }
    // The journal must still validate (a malformed seed would put the root on hold).
    const listed = await this.list();
    for (const run of this.runs) expect(listed.map(item => item.goalId)).toContain(run.goalId);
    return this.runs;
  }

  /** The product's own dispatch-failure write (markDispatchFailed): terminal, never a wake. */
  markDispatchFailed(run: SeededRun) {
    expect(this.db(db => db.prepare(`UPDATE agent_async_delegations SET status='failed', error_text=?, updated_at=?
      WHERE child_session_id=? AND id=? AND status='dispatched'`).run(`${run.objective} dispatch failed`, new Date().toISOString(),
      run.childSessionId, run.delegationId).changes)).toBe(1);
  }

  async cleanup() {
    const goalIds = new Set(this.runs.map(run => run.goalId));
    if (this.runs.length || this.decoys.length || this.boundSdkSessionId) this.db(db => {
      for (const run of this.runs) {
        expect(db.prepare(`DELETE FROM coordinator_conversation_commands WHERE root_session_id=? AND command_key=?
          AND kind='delegate_goal' AND role='manager' AND goal_id=? AND delegation_id=? AND child_session_id=?`)
          .run(this.root.id, run.delegateCommandKey, run.goalId, run.delegationId, run.childSessionId).changes).toBeLessThanOrEqual(1);
        expect(db.prepare(`DELETE FROM coordinator_conversation_commands WHERE root_session_id=? AND command_key=?
          AND kind='add_goal' AND goal_id=? AND owner_user_id=?`).run(this.root.id, run.goalCommandKey, run.goalId, this.ownerUserId).changes)
          .toBe(1);
      }
      const children = [...this.runs.flatMap(run => [run.specialistId, run.childSessionId]), ...this.decoys.map(item => item.childSessionId)]
        .filter((id): id is string => Boolean(id));
      for (const id of children) {
        const row = db.prepare('SELECT name,owner_user_id FROM agent_sessions WHERE id=?').get(id);
        if (!row) continue;
        expect(String(row.name).startsWith(`${this.marker} `) && row.owner_user_id === this.ownerUserId, 'refuse foreign session cleanup').toBe(true);
        db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(id);
        db.prepare('DELETE FROM agent_async_delegations WHERE child_session_id=? AND parent_session_id=?').run(id, this.root.id);
        expect(db.prepare('DELETE FROM agent_sessions WHERE id=? AND name LIKE ? AND owner_user_id=?')
          .run(id, `${this.marker} %`, this.ownerUserId).changes).toBe(1);
      }
      const current = db.prepare('SELECT coordinator_conversation_json AS c,coordinator_command_hold AS hold FROM agent_sessions WHERE id=?').get(this.root.id)!;
      const conversation = JSON.parse(String(current.c)) as { goals: Array<{ id: string; objective: string }> };
      for (const goal of conversation.goals.filter(item => goalIds.has(item.id))) expect(goal.objective.startsWith(this.marker)).toBe(true);
      // Remove only this nonce's goals; controlRevision stays monotonic.
      const kept = { ...conversation, goals: conversation.goals.filter(goal => !goalIds.has(goal.id)) };
      expect(db.prepare('UPDATE agent_sessions SET coordinator_conversation_json=? WHERE id=? AND coordinator_conversation_json IS ?')
        .run(JSON.stringify(kept), this.root.id, current.c).changes).toBe(1);
      // A seed this helper got wrong would have held the root; restore only that marker.
      if (this.holdBefore === null && current.hold === 'journal_integrity_conflict')
        db.prepare('UPDATE agent_sessions SET coordinator_command_hold=NULL WHERE id=?').run(this.root.id);
      if (this.boundSdkSessionId) expect(db.prepare('UPDATE agent_sessions SET sdk_session_id=NULL WHERE id=? AND sdk_session_id=?')
        .run(this.root.id, this.boundSdkSessionId).changes).toBe(1);
    });
    if (this.boundSdkSessionId) {
      const removed = await fetch(`${ENGINE}/session/${encodeURIComponent(this.boundSdkSessionId)}?directory=${encodeURIComponent(this.cwd)}`,
        { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
      expect(removed.status, 'bound engine session removal').toBe(200);
    }
    const left = localRows(`SELECT id FROM agent_sessions WHERE name LIKE ?`, `${this.marker}%`);
    expect(left, 'nonce-owned run sessions leaked').toEqual([]);
    expect(localRows('SELECT coordinator_command_hold AS hold FROM agent_sessions WHERE id=?', this.root.id)).toEqual([{ hold: this.holdBefore ?? null }]);
    if (this.runs.length) expect((await this.list()).filter(run => run.objective.startsWith(this.marker)), 'nonce-owned runs leaked').toEqual([]);
  }
}
