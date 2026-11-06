import Database from 'better-sqlite3';
import { env } from '../config/env';
import { AppError } from '../errors/app_error';
import { getDb, getPostgresPool } from '../database/db';
import { runMigrations } from '../database/migrations';
import type { AgentOrgProposalInput, RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import {
  mapAgentConfigRow,
  readPersistedRevision,
  type AgentConfigRow,
  type RevisionedAgentConfig,
} from './agent_configs_repository';
import {
  PROPOSAL_OUTCOME_STATUSES,
  type ProposalOutcomeStatus,
} from '../models/agent_org_experiment';
import { parseStrictJson } from '../services/strict_json';
import { verifyScopeSnapshotForRevert } from '../services/scope_mutation_contract';

/**
 * Dual-engine (proposals-parity fix, #1113 sibling): every method branches on
 * `env.dbClient`. SQLite keeps the original synchronous better-sqlite3 calls
 * (with the constructor's throwaway `:memory:` fallback preserved ONLY for
 * "no global DB initialized" under SQLite, e.g. a unit test that never called
 * initDb()). Postgres queries `getPostgresPool()` directly — there is no
 * in-memory fallback for Postgres: before this fix, `getDb()` unconditionally
 * threw under Postgres (no local `_db`), so every instance silently fell back
 * to a throwaway in-memory SQLite DB and every proposal vanished per-instance,
 * the exact same drift #1113 fixed for agent_capability_gaps. See
 * docs/ai/current-plan.md (proposals-parity) and postgres_bootstrap.ts for the
 * matching `agent_org_proposals` table.
 *
 * This reverses docs/ai/decisions/2026-06-29-org-self-optimizer-cron.md §5's
 * "proposals are local-only, never synced to production" call: that decision
 * predates #1111/#1113, which made the org-optimizer's own seed run under the
 * default 'all' deployment role regardless of DB engine (gated on
 * env.agentExecutionEnabled, not env.dbClient) — so the optimizer, and every
 * proposal it writes, now genuinely runs against Postgres-backed prod. A
 * proposal store that silently discards every row there defeats the review
 * queue entirely, and #1114 (MCP discovery/adoption) depends on proposals
 * actually persisting to be reviewable.
 */

interface AgentOrgProposalRow {
  id: string;
  audit_run_id: string | null;
  kind: string;
  risk: string;
  external: number | null;
  status: string;
  title: string;
  rationale: string | null;
  signal_ref: string | null;
  target_ref: string | null;
  change_json: string | null;
  before_snapshot_json: string | null;
  provenance_json: string | null;
  dedup_key: string | null;
  baseline_score: number | null;
  post_score: number | null;
  measure_reason: string | null;
  reconciliation_reason?: string | null;
  decided_by_user_id: number | null;
  owner_user_id: number | null;
  diagnosis_confidence: number | null;
  diagnosis_confidence_version: string | null;
  outcome_status?: string | null;
  revision: number;
  // created_at/updated_at come back as a plain string from SQLite (TEXT) but
  // as a native Date from the `pg` driver (Postgres columns are TIMESTAMPTZ,
  // matching every other agent_* table in postgres_bootstrap.ts) — rowToModel
  // normalizes both to an ISO string.
  created_at: string | Date;
  updated_at: string | Date;
}

/**
 * The proposal status state machine (#817, extended by #857). Fail-closed:
 * any transition not explicitly listed here is rejected. `proposed ->
 * applied` (skipping `approved`) is the auto-apply lane for low-risk,
 * reversible proposals per the maintainer's full-autonomy-with-rollback
 * policy (2026-07-02) — the repository permits it unconditionally; gating
 * specific proposal `kind`s to human approval is a caller-side policy
 * decision made before calling updateStatusAsync.
 *
 * #857 — `active -> reverted`: a proposal that was already measured and kept
 * (`active`) can still need a human-triggered undo later (e.g. a reviewer
 * notices a bad prune after the fact, as happened on the first live
 * optimizer run — see docs/ai/runs/2026-07-02-mega-buildout-fork-eval-memory.md).
 * Before this, `revertProposal` calling `updateStatusAsync(id, 'reverted')`
 * on an `active` row threw "Illegal status transition 'active' -> 'reverted'",
 * so the only way to undo an already-kept proposal was a manual DB edit.
 *
 * `rejected` and `reverted` are terminal — no outgoing transitions.
 * `active`'s only outgoing transition is the new revert path.
 */
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  proposed: ['approved', 'rejected', 'applied', 'failed', 'sandbox-running'],
  /**
   * Only OrgProposalRevisionRepository may enter this state: it pairs the
   * owner-scoped lifecycle update with a durable revision request in one
   * transaction. It is terminal so the old evaluated candidate cannot later
   * re-enter approval or apply through a generic status write.
   */
  'revision-requested': [],
  /** D1.4 tool-install lifecycle. These states are only entered by the dedicated lifecycle service. */
  'sandbox-running': ['sandbox-vetted', 'rejected', 'pending'],
  'sandbox-vetted': ['approved', 'rejected'],
  /**
   * `approved` is a durable human claim with the target still untouched. It
   * must have an exit that is not the atomic pair: if the target moves between
   * the claim and the pair, the claim is void and the row has to become
   * re-approvable again, or one benign concurrent config edit strands the
   * proposal forever (`approve()` accepts only proposed|failed).
   */
  approved: ['applied', 'failed', 'reconciliation-required'],
  applied: ['measuring', 'reconciliation-required'],
  measuring: ['active', 'reverted', 'rejected', 'reconciliation-required'],
  rejected: [],
  active: ['reverted', 'reconciliation-required'],
  reverted: ['reconciliation-required'],
  /**
   * Durable evidence that proposal/target/projection coherence could not be
   * proved. Terminal for every automatic path on purpose: only a human or the
   * dedicated recovery service may resolve it, and only after proving a
   * recognized pair. Nothing here may be swept back into the normal lifecycle.
   */
  'reconciliation-required': [],
  /**
   * #1056 — publish-skill-to-org's applier marks a prod-down/unreachable
   * publish attempt 'failed' instead of leaving the proposal stuck at
   * 'proposed' with no record an attempt was made. Retryable: a human
   * re-approving a 'failed' proposal (org_proposals_controller.ts's approve()
   * guard accepts 'failed' the same as 'proposed') re-runs the SAME apply
   * step; 'failed' -> 'failed' lets a repeat failure re-mark the same status.
   */
  failed: ['applied', 'failed'],
  /** D1.4 sandbox unavailable/error: durable report exists but no safe decision was made. */
  pending: ['rejected'],
};

const SCOPE_PROPOSAL_KINDS = new Set<string>([
  'tighten-scope',
  'prune-scope',
  'refine-scope',
  'broaden-scope',
]);

/**
 * One prior attempt in the `workflow-fix:*` re-diagnosis family (#971-5):
 * the parsed attempt number `N` plus the full proposal row it came from.
 */
export interface OrgProposalAttempt {
  attempt: number;
  proposal: RevisionedAgentOrgProposal;
}

export interface AtomicScopeTransitionInput {
  proposalId: string;
  expectedProposalStatus: 'approved' | 'applied' | 'active' | 'measuring' | 'reverted';
  nextProposalStatus: 'approved' | 'applied' | 'active' | 'measuring' | 'reverted';
  expectedProposalRevision: number;
  expectedKind: string;
  expectedChangeJson: string;
  expectedBeforeSnapshotJson: string;
  targetId: string;
  field: 'allowedMcpsJson' | 'allowedSkillsJson' | 'corePermissionsJson';
  expectedTargetValue: string | null;
  nextTargetValue: string | null;
  expectedTargetRevision: number;
  /** In-process assertion only; cannot replace the lifecycle authority token. */
  assertSourceContext?: () => void;
  nextBaselineScore: number | null;
  nextPostScore: number | null;
  nextMeasureReason: string | null;
}

/** @deprecated Package-C compatibility only; new callers must bind revisions. */
type LegacyAtomicScopeTransitionInput = Omit<
  AtomicScopeTransitionInput,
  'expectedProposalRevision' | 'expectedTargetRevision'
> & {
  expectedProposalRevision?: number;
  expectedTargetRevision?: number;
};

export interface AtomicScopeTransitionResult {
  proposal: RevisionedAgentOrgProposal;
  target: RevisionedAgentConfig;
}

export type ScopeProposalKind =
  | 'tighten-scope'
  | 'prune-scope'
  | 'refine-scope'
  | 'broaden-scope';

export interface ScopeClaimValidationMaterial {
  expectedKind: ScopeProposalKind;
  expectedChangeJson: string;
  beforeSnapshotJson: string;
}

export interface ScopeApprovedClaimInput extends ScopeClaimValidationMaterial {
  id: string;
  decidedByUserId: number;
  expectedRevision: number;
  /**
   * Package C supplies the canonical v2 verifier here. Keeping validation as
   * a callback preserves repository layering while making verification a
   * mandatory runtime step before the conditional SQL primitive can run.
   */
  validateSnapshot: (material: ScopeClaimValidationMaterial) => boolean;
}

class AtomicScopeConflict extends Error {}

function isSafeRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function assertAtomicScopeSemantics(
  input: AtomicScopeTransitionInput | LegacyAtomicScopeTransitionInput,
): void {
  if (!SCOPE_PROPOSAL_KINDS.has(input.expectedKind)) {
    throw new Error('Atomic scope transition requires an exact scope kind');
  }
  if (
    typeof input.expectedChangeJson !== 'string' || input.expectedChangeJson.length === 0 ||
    typeof input.expectedBeforeSnapshotJson !== 'string' ||
    input.expectedBeforeSnapshotJson.length === 0
  ) {
    throw new Error('Atomic scope transition requires exact non-null change and snapshot material');
  }

  let snapshot: unknown;
  try {
    snapshot = parseStrictJson(
      input.expectedBeforeSnapshotJson,
      'atomic scope before_snapshot_json',
    );
  } catch (error) {
    throw new Error(`Atomic scope transition snapshot is invalid: ${String(error)}`);
  }
  const verified = verifyScopeSnapshotForRevert(
    snapshot,
    input.expectedKind,
    input.expectedChangeJson,
  );
  if (!verified) throw new Error('Atomic scope transition snapshot is not semantically bound');
  if (
    verified.prepared.agentConfigId !== input.targetId ||
    verified.prepared.field !== input.field
  ) {
    throw new Error('Atomic scope transition target is not bound to the verified snapshot');
  }

  const writesApplied =
    (input.expectedProposalStatus === 'approved' && input.nextProposalStatus === 'applied') ||
    (input.expectedProposalStatus === 'reverted' &&
      (input.nextProposalStatus === 'active' || input.nextProposalStatus === 'measuring'));
  const expectedTargetValue = writesApplied
    ? verified.prepared.priorValue
    : verified.prepared.expectedAppliedValue;
  const nextTargetValue = writesApplied
    ? verified.prepared.expectedAppliedValue
    : verified.prepared.priorValue;
  if (
    input.expectedTargetValue !== expectedTargetValue ||
    input.nextTargetValue !== nextTargetValue ||
    input.expectedTargetValue === input.nextTargetValue
  ) {
    throw new Error('Atomic scope transition target bytes do not match the verified semantic mutation');
  }
}

/** Escape SQLite LIKE wildcards so a literal key fragment matches literally. */
function escapeLikePattern(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function toIso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function rowToModel(row: AgentOrgProposalRow): RevisionedAgentOrgProposal {
  return {
    id: row.id,
    auditRunId: row.audit_run_id ?? null,
    kind: row.kind,
    risk: row.risk,
    external: row.external ?? 0,
    status: row.status,
    title: row.title,
    rationale: row.rationale ?? null,
    signalRef: row.signal_ref ?? null,
    targetRef: row.target_ref ?? null,
    changeJson: row.change_json ?? null,
    beforeSnapshotJson: row.before_snapshot_json ?? null,
    provenanceJson: row.provenance_json ?? null,
    dedupKey: row.dedup_key ?? null,
    baselineScore: row.baseline_score ?? null,
    postScore: row.post_score ?? null,
    measureReason: row.measure_reason ?? null,
    reconciliationReason: row.reconciliation_reason ?? null,
    decidedByUserId: row.decided_by_user_id ?? null,
    ownerUserId: row.owner_user_id ?? null,
    diagnosisConfidence: row.diagnosis_confidence ?? null,
    diagnosisConfidenceVersion: row.diagnosis_confidence_version ?? null,
    outcomeStatus: (row.outcome_status as ProposalOutcomeStatus | null) ?? 'unproven',
    revision: readPersistedRevision(
      row.revision,
      `agent_org_proposals '${row.id}' revision`,
    ),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function makeInMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

export class AgentOrgProposalsRepository {
  /** SQLite-only handle. Never populated (and never used) under Postgres. */
  private db: Database.Database | null;

  constructor(db?: Database.Database) {
    if (env.dbClient === 'postgres') {
      this.db = null;
      return;
    }
    if (db) {
      this.db = db;
    } else {
      try {
        this.db = getDb();
      } catch {
        // No global DB initialized (e.g. a unit test that never called
        // initDb()) — create a throwaway in-memory instance. SQLite-only:
        // Postgres never falls back here (see constructor guard above).
        this.db = makeInMemoryDb();
      }
    }
  }

  /** Local preparation only: no target mutation, approval or generic state transition. */
  prepareGeneratedSkillReviewAtRevision(input: {
    expected: RevisionedAgentOrgProposal;
    ownerUserId: number;
    build: (current: RevisionedAgentOrgProposal) => { title: string; changeJson: string; provenanceJson: string; assertCurrent: () => void };
  }): RevisionedAgentOrgProposal | null {
    if (env.dbClient !== 'sqlite' || !this.db) throw new Error('Generated skill preparation requires local SQLite');
    const db = this.db;
    if (db !== getDb() || !Number.isSafeInteger(input.ownerUserId) || input.ownerUserId <= 0 ||
        input.expected.ownerUserId !== input.ownerUserId || input.expected.status !== 'proposed' ||
        !Number.isSafeInteger(input.expected.revision) || input.expected.revision < 0) return null;
    return db.transaction(() => {
      const read = () => db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(input.expected.id) as AgentOrgProposalRow | undefined;
      const raw = read(); if (!raw) return null;
      const current = rowToModel(raw);
      if (JSON.stringify(current) !== JSON.stringify(input.expected) || current.kind !== 'refine-skill' ||
          current.beforeSnapshotJson !== null || current.decidedByUserId !== null) return null;
      const patch = input.build(current);
      if (env.dbClient !== 'sqlite' || getDb() !== db || JSON.stringify(read()) !== JSON.stringify(raw)) throw AppError.conflict('Generated review preparation context changed');
      const updatedAt = new Date().toISOString();
      const expectedPostimage = { ...raw, kind: 'workflow-prompt-fix', title: patch.title, change_json: patch.changeJson,
        provenance_json: patch.provenanceJson, dedup_key: null, revision: current.revision + 1, updated_at: updatedAt };
      const updated = db.prepare(`UPDATE agent_org_proposals SET kind='workflow-prompt-fix',title=?,change_json=?,provenance_json=?,
        dedup_key=NULL,revision=revision+1,updated_at=? WHERE id=? AND owner_user_id=? AND status='proposed' AND revision=?`)
        .run(patch.title, patch.changeJson, patch.provenanceJson, updatedAt, current.id, input.ownerUserId, current.revision);
      if (updated.changes !== 1) throw AppError.conflict('Generated review preparation claim changed');
      patch.assertCurrent();
      if (env.dbClient !== 'sqlite' || getDb() !== db) throw AppError.conflict('Generated review preparation context changed');
      const committed = read();
      if (!committed || JSON.stringify(committed) !== JSON.stringify(expectedPostimage)) {
        throw AppError.conflict('Generated review preparation postimage changed');
      }
      return rowToModel(committed);
    }).immediate();
  }

  private async findByIdPg(id: string): Promise<RevisionedAgentOrgProposal | null> {
    const r = await getPostgresPool().query(`SELECT * FROM agent_org_proposals WHERE id = $1`, [id]);
    return r.rows.length > 0 ? rowToModel(r.rows[0]) : null;
  }

  async findByIdAsync(id: string): Promise<RevisionedAgentOrgProposal | null> {
    if (env.dbClient === 'postgres') return this.findByIdPg(id);
    const row = this.db!
      .prepare(`SELECT * FROM agent_org_proposals WHERE id = ?`)
      .get(id) as AgentOrgProposalRow | undefined;
    return row ? rowToModel(row) : null;
  }

  /** Exact owner boundary for proposal actions that must conceal foreign rows. */
  async findByIdForOwnerAsync(id: string, ownerUserId: number | null): Promise<RevisionedAgentOrgProposal | null> {
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `SELECT * FROM agent_org_proposals
          WHERE id = $1 AND owner_user_id IS NOT DISTINCT FROM $2`,
        [id, ownerUserId],
      );
      return result.rows.length ? rowToModel(result.rows[0]) : null;
    }
    const row = this.db!
      .prepare(`SELECT * FROM agent_org_proposals WHERE id = ? AND owner_user_id IS ?`)
      .get(id, ownerUserId) as AgentOrgProposalRow | undefined;
    return row ? rowToModel(row) : null;
  }

  async listByStatusAsync(status: string): Promise<RevisionedAgentOrgProposal[]> {
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `SELECT * FROM agent_org_proposals WHERE status = $1 ORDER BY created_at DESC`,
        [status],
      );
      return r.rows.map(rowToModel);
    }
    const rows = this.db!
      .prepare(`SELECT * FROM agent_org_proposals WHERE status = ? ORDER BY created_at DESC`)
      .all(status) as AgentOrgProposalRow[];
    return rows.map(rowToModel);
  }

  /**
   * Startup-only crash recovery for generic human-approval claims. Scope and
   * tool-install proposals have dedicated recovery lifecycles, so this never
   * touches their approved windows. A pre-apply generic claim has no durable
   * proof that its target stayed untouched before the process died; quarantine
   * it for reconciliation instead of silently making it retryable.
   */
  async reconcileStaleNonScopeApprovedClaimsAsync(): Promise<RevisionedAgentOrgProposal[]> {
    const approved = await this.listByStatusAsync('approved');
    const reconciled: RevisionedAgentOrgProposal[] = [];
    const reason =
      'startup recovered a non-scope pre-apply claim whose target mutation may be incomplete';

    for (const candidate of approved) {
      if (SCOPE_PROPOSAL_KINDS.has(candidate.kind) || candidate.kind === 'tool-install') continue;
      let current: RevisionedAgentOrgProposal | null = candidate;
      for (let attempt = 0; attempt < 3 && current?.status === 'approved'; attempt += 1) {
        try {
          const marked = await this.markReconciliationRequiredAsync({
            proposalId: current.id,
            expectedStatus: current.status,
            expectedRevision: current.revision,
            reason,
          });
          if (marked) {
            reconciled.push(marked);
            break;
          }
        } catch {
          // Reload after a concurrent evidence write changed only the revision.
        }
        current = await this.findByIdAsync(candidate.id);
      }
    }
    return reconciled;
  }

  /** Convenience wrapper — the review queue's primary read. */
  async listProposedAsync(): Promise<RevisionedAgentOrgProposal[]> {
    return this.listByStatusAsync('proposed');
  }

  async existsByDedupKeyAsync(key: string): Promise<boolean> {
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `SELECT 1 FROM agent_org_proposals WHERE dedup_key = $1 LIMIT 1`,
        [key],
      );
      return r.rows.length > 0;
    }
    const row = this.db!
      .prepare(`SELECT 1 FROM agent_org_proposals WHERE dedup_key = ? LIMIT 1`)
      .get(key);
    return row !== undefined;
  }

  /**
   * List all prior attempts for a `workflow-fix:*` base key (rows whose
   * `dedup_key` is `<baseKey>:a<N>`), parsed and ordered by attempt number
   * ascending. Backs the #971-5 attempt-aware re-diagnosis decision: the
   * caller inspects each row's `status` (all-`reverted` permits the next
   * attempt; any other status still blocks) and `measureReason` (fed back to
   * the LLM as "what was already tried and why it reverted"). Returns [] when
   * no attempt has ever been recorded for this base.
   */
  async listAttemptsForBaseAsync(baseKey: string): Promise<OrgProposalAttempt[]> {
    const pattern = `${escapeLikePattern(baseKey)}:a%`;
    let rows: AgentOrgProposalRow[];
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `SELECT * FROM agent_org_proposals WHERE dedup_key LIKE $1 ESCAPE '\\'`,
        [pattern],
      );
      rows = r.rows;
    } else {
      rows = this.db!
        .prepare(`SELECT * FROM agent_org_proposals WHERE dedup_key LIKE ? ESCAPE '\\'`)
        .all(pattern) as AgentOrgProposalRow[];
    }
    const attempts: OrgProposalAttempt[] = [];
    for (const row of rows) {
      const m = /:a(\d+)$/.exec(row.dedup_key ?? '');
      if (m) attempts.push({ attempt: Number(m[1]), proposal: rowToModel(row) });
    }
    return attempts.sort((a, b) => a.attempt - b.attempt);
  }

  private findByDedupKeySync(key: string): RevisionedAgentOrgProposal | null {
    const row = this.db!
      .prepare(`SELECT * FROM agent_org_proposals WHERE dedup_key = ? LIMIT 1`)
      .get(key) as AgentOrgProposalRow | undefined;
    return row ? rowToModel(row) : null;
  }

  private async findByDedupKeyPg(key: string): Promise<RevisionedAgentOrgProposal | null> {
    const r = await getPostgresPool().query(
      `SELECT * FROM agent_org_proposals WHERE dedup_key = $1 LIMIT 1`,
      [key],
    );
    return r.rows.length > 0 ? rowToModel(r.rows[0]) : null;
  }

  private async findByDedupKeyAny(key: string): Promise<RevisionedAgentOrgProposal | null> {
    return env.dbClient === 'postgres' ? this.findByDedupKeyPg(key) : this.findByDedupKeySync(key);
  }

  /**
   * Public lookup by exact dedup_key. Backs crash/restart resume for callers
   * that mint a per-attempt idempotency key (e.g. auto_repair_service.ts's
   * `post-apply-repair:<proposalId>:attempt:<n>`) — a resumed caller checks
   * this FIRST, before repeating any diagnosis/mutation, so a process that
   * crashed after creating (or applying) an attempt's proposal never mints a
   * second one for the same attempt.
   */
  async findByDedupKeyAsync(key: string): Promise<RevisionedAgentOrgProposal | null> {
    return this.findByDedupKeyAny(key);
  }

  /** SQLite-only diagnostic writer: no async dedup gap, no target application.
   * The code-owned sweep lease and exact source owners are checked around
   * actual SQL so trigger/context retirement rolls back this one insertion.
   * Generic createAsync and all other proposal lifecycles remain unchanged. */
  createHarvesterQualityDiagnostic(input: {
    ownerUserId: number; sourceSessionIds: string[]; rationale: string; signalRef: string; dedupKey: string;
  }, assertContext: () => void): RevisionedAgentOrgProposal {
    const db = this.db, owner = input.ownerUserId, sources = [...new Set(input.sourceSessionIds)];
    if (env.dbClient !== 'sqlite' || !db || !Number.isSafeInteger(owner) || owner <= 0 || !sources.length || sources.length > 10 ||
        sources.some(id => typeof id !== 'string' || !id) || !input.dedupKey.startsWith(`harvester-quality:${owner}:`))
      throw new Error('Exact owned SQLite harvester diagnostic is required');
    const check = () => {
      if (env.dbClient !== 'sqlite' || getDb() !== db) throw new Error('Harvester diagnostic database retired');
      assertContext();
      for (const id of sources) {
        const source = db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(id) as { owner_user_id: number | null } | undefined;
        if (source?.owner_user_id !== owner) throw new Error('Harvester diagnostic source owner retired');
      }
    };
    return db.transaction(() => {
      check();
      const existing = this.findByDedupKeySync(input.dedupKey);
      check();
      if (existing) {
        if (existing.kind !== 'harvester-quality' || existing.ownerUserId !== owner) throw new Error('Harvester diagnostic dedup identity differs');
        return existing;
      }
      const id = crypto.randomUUID(), now = new Date().toISOString();
      const title = 'Skill harvester producing repeated low-quality drafts';
      const target = 'services/skill_extractor.ts';
      const provenance = JSON.stringify({ source: 'harvester-quality-review-evidence', humanReviewRequired: true });
      db.prepare(`INSERT INTO agent_org_proposals
        (id,kind,risk,external,status,title,rationale,signal_ref,target_ref,provenance_json,dedup_key,owner_user_id,created_at,updated_at)
        VALUES (?, 'harvester-quality', 'high', 0, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, title, input.rationale, input.signalRef, target, provenance, input.dedupKey, owner, now, now);
      check();
      const row = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(id) as AgentOrgProposalRow | undefined;
      if (!row || row.kind !== 'harvester-quality' || row.risk !== 'high' || row.status !== 'proposed' || row.external !== 0 ||
          row.owner_user_id !== owner || row.title !== title || row.rationale !== input.rationale || row.signal_ref !== input.signalRef ||
          row.target_ref !== target || row.provenance_json !== provenance || row.dedup_key !== input.dedupKey || row.revision !== 0 ||
          row.change_json !== null || row.before_snapshot_json !== null || row.decided_by_user_id !== null ||
          row.baseline_score !== null || row.post_score !== null || row.measure_reason !== null ||
          row.created_at !== now || row.updated_at !== now)
        throw new Error('Harvester diagnostic postimage changed during insert');
      return rowToModel(row);
    }).immediate();
  }

  /**
   * Create a proposal. Idempotent on `dedupKey`: if a row with the same
   * dedup_key already exists, that EXISTING row is returned unchanged — no
   * duplicate insert, no throw, and the existing row's content (e.g. title)
   * is never overwritten by the new call. This is proactive (checked before
   * inserting) so callers never have to catch a UNIQUE constraint error; the
   * `idx_org_proposals_dedup` UNIQUE index is defense-in-depth for any
   * concurrent-writer race.
   */
  async createAsync(input: AgentOrgProposalInput): Promise<RevisionedAgentOrgProposal> {
    if (input.dedupKey) {
      const existing = await this.findByDedupKeyAny(input.dedupKey);
      if (existing) return existing;
    }

    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();

    if (env.dbClient === 'postgres') {
      try {
        const inserted = await getPostgresPool().query(
          `INSERT INTO agent_org_proposals
             (id, audit_run_id, kind, risk, external, status, title, rationale,
              signal_ref, target_ref, change_json, before_snapshot_json,
              provenance_json, dedup_key, baseline_score, post_score,
              measure_reason, decided_by_user_id, owner_user_id,
              diagnosis_confidence, diagnosis_confidence_version, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $22)
           ON CONFLICT (dedup_key) DO NOTHING
           RETURNING *`,
          [
            id,
            input.auditRunId ?? null,
            input.kind,
            input.risk,
            input.external ?? 0,
            input.status ?? 'proposed',
            input.title,
            input.rationale ?? null,
            input.signalRef ?? null,
            input.targetRef ?? null,
            input.changeJson ?? null,
            input.beforeSnapshotJson ?? null,
            input.provenanceJson ?? null,
            input.dedupKey ?? null,
            input.baselineScore ?? null,
            input.postScore ?? null,
            input.measureReason ?? null,
            input.decidedByUserId ?? null,
            input.ownerUserId ?? null,
            input.diagnosisConfidence ?? null,
            input.diagnosisConfidenceVersion ?? null,
            now,
          ],
        );
        if (inserted.rows.length > 0) return rowToModel(inserted.rows[0]);
        // Conflict — a row with this dedup_key already existed. Re-select it.
        if (input.dedupKey) {
          const existing = await this.findByDedupKeyPg(input.dedupKey);
          if (existing) return existing;
        }
        throw new Error(
          `agent_org_proposals: insert for id '${id}' reported no row and dedup_key did not resolve on re-select`,
        );
      } catch (err) {
        // Defense-in-depth: a concurrent writer raced us between the
        // findByDedupKeyAny check and this insert.
        if (input.dedupKey) {
          const existing = await this.findByDedupKeyPg(input.dedupKey);
          if (existing) return existing;
        }
        throw err;
      }
    }

    try {
      this.db!
        .prepare(
          `INSERT INTO agent_org_proposals
            (id, audit_run_id, kind, risk, external, status, title, rationale,
             signal_ref, target_ref, change_json, before_snapshot_json,
             provenance_json, dedup_key, baseline_score, post_score,
             measure_reason, decided_by_user_id, owner_user_id,
             diagnosis_confidence, diagnosis_confidence_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.auditRunId ?? null,
          input.kind,
          input.risk,
          input.external ?? 0,
          input.status ?? 'proposed',
          input.title,
          input.rationale ?? null,
          input.signalRef ?? null,
          input.targetRef ?? null,
          input.changeJson ?? null,
          input.beforeSnapshotJson ?? null,
          input.provenanceJson ?? null,
          input.dedupKey ?? null,
          input.baselineScore ?? null,
          input.postScore ?? null,
          input.measureReason ?? null,
          input.decidedByUserId ?? null,
          input.ownerUserId ?? null,
          input.diagnosisConfidence ?? null,
          input.diagnosisConfidenceVersion ?? null,
          now,
          now,
        );
    } catch (err) {
      // Defense-in-depth: a concurrent writer raced us between the
      // findByDedupKey check and this insert. Treat it the same as the
      // proactive check — return the now-existing row, don't crash.
      if (input.dedupKey) {
        const existing = this.findByDedupKeySync(input.dedupKey);
        if (existing) return existing;
      }
      throw err;
    }

    return (await this.findByIdAsync(id))!;
  }

  /**
   * Advance a proposal's status, enforcing the {@link ALLOWED_TRANSITIONS}
   * state machine. Throws on an illegal transition (fail-closed — unknown
   * current status is also rejected). Returns null if `id` does not exist.
   * `patch` fields (e.g. baselineScore, postScore, measureReason,
   * beforeSnapshotJson) are applied in the same update as the status change.
   */
  async updateStatusAsync(
    id: string,
    status: string,
    patch?: Partial<AgentOrgProposalInput>,
    expectedRevision?: number,
  ): Promise<RevisionedAgentOrgProposal | null> {
    if (expectedRevision !== undefined &&
        (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
      throw new Error('Proposal status CAS requires a non-negative integer revision');
    }
    const existing = await this.findByIdAsync(id);
    if (!existing) return null;
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
      throw new Error(
        `Concurrent agent_org_proposals status conflict: expected revision ${expectedRevision} ` +
        `but found revision ${existing.revision} (proposal ${id})`,
      );
    }
    const sourceRevision = expectedRevision ?? existing.revision;

    // ANY arrival at `applied` on a scope kind must go through the atomic
    // target-pair primitive, not just approved->applied: ALLOWED_TRANSITIONS
    // also permits proposed->applied and failed->applied, and gating only the
    // approved edge let a scope proposal reach applied/measuring/active with
    // the agent_configs target never written.
    if (SCOPE_PROPOSAL_KINDS.has(existing.kind) && status === 'applied') {
      throw new Error('Scope transition to applied requires the atomic target pair primitive');
    }

    const allowedNext = ALLOWED_TRANSITIONS[existing.status];
    if (!allowedNext || !allowedNext.includes(status)) {
      throw new Error(
        `Illegal agent_org_proposals status transition: '${existing.status}' -> '${status}' (proposal ${id})`,
      );
    }

    const fields: string[] = ['status = ?'];
    const values: unknown[] = [status];

    if (patch) {
      if (patch.auditRunId !== undefined) {
        fields.push('audit_run_id = ?');
        values.push(patch.auditRunId ?? null);
      }
      if (patch.rationale !== undefined) {
        fields.push('rationale = ?');
        values.push(patch.rationale ?? null);
      }
      if (patch.signalRef !== undefined) {
        fields.push('signal_ref = ?');
        values.push(patch.signalRef ?? null);
      }
      if (patch.targetRef !== undefined) {
        fields.push('target_ref = ?');
        values.push(patch.targetRef ?? null);
      }
      if (patch.changeJson !== undefined) {
        fields.push('change_json = ?');
        values.push(patch.changeJson ?? null);
      }
      if (patch.beforeSnapshotJson !== undefined) {
        fields.push('before_snapshot_json = ?');
        values.push(patch.beforeSnapshotJson ?? null);
      }
      if (patch.provenanceJson !== undefined) {
        fields.push('provenance_json = ?');
        values.push(patch.provenanceJson ?? null);
      }
      if (patch.baselineScore !== undefined) {
        fields.push('baseline_score = ?');
        values.push(patch.baselineScore ?? null);
      }
      if (patch.postScore !== undefined) {
        fields.push('post_score = ?');
        values.push(patch.postScore ?? null);
      }
      if (patch.measureReason !== undefined) {
        fields.push('measure_reason = ?');
        values.push(patch.measureReason ?? null);
      }
      if (patch.reconciliationReason !== undefined) {
        fields.push('reconciliation_reason = ?');
        values.push(patch.reconciliationReason ?? null);
      }
      if (patch.decidedByUserId !== undefined) {
        fields.push('decided_by_user_id = ?');
        values.push(patch.decidedByUserId ?? null);
      }
    }

    fields.push('revision = revision + 1');
    fields.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(id);
    values.push(existing.status);
    values.push(sourceRevision);

    if (env.dbClient === 'postgres') {
      // Same fields/values built above (shared between engines) — only the
      // placeholder syntax differs. `values` has exactly fields.length + 1
      // entries (the trailing id/source status/source revision are for WHERE).
      let pgValueIndex = 0;
      const pgSetClause = fields
        .map((field) => field.includes('?')
          ? field.replace('?', `$${++pgValueIndex}`)
          : field)
        .join(', ');
      const idParam = `$${pgValueIndex + 1}`;
      const sourceStatusParam = `$${pgValueIndex + 2}`;
      const sourceRevisionParam = `$${pgValueIndex + 3}`;
      const result = await getPostgresPool().query(
        `UPDATE agent_org_proposals
            SET ${pgSetClause}
          WHERE id = ${idParam}
            AND status = ${sourceStatusParam}
            AND revision = ${sourceRevisionParam}
          RETURNING *`,
        values,
      );
      if (result.rows.length === 1) return rowToModel(result.rows[0]);
      const current = await this.findByIdAsync(id);
      if (!current) return null;
      throw new Error(
        `Concurrent agent_org_proposals status conflict: expected '${existing.status}' ` +
        `at revision ${sourceRevision}, but found '${current.status}' ` +
        `at revision ${current.revision} (proposal ${id})`,
      );
    }

    const row = this.db!
      .prepare(
        `UPDATE agent_org_proposals
            SET ${fields.join(', ')}
          WHERE id = ? AND status = ? AND revision = ?
          RETURNING *`,
      )
      .get(...values) as AgentOrgProposalRow | undefined;
    if (row) return rowToModel(row);
    const current = await this.findByIdAsync(id);
    if (!current) return null;
    throw new Error(
      `Concurrent agent_org_proposals status conflict: expected '${existing.status}' ` +
      `at revision ${sourceRevision}, but found '${current.status}' ` +
      `at revision ${current.revision} (proposal ${id})`,
    );
  }

  /** Explicit revision-bound status primitive for package-C lifecycle callers. */
  async updateStatusAtRevisionAsync(
    id: string,
    expectedRevision: number,
    status: string,
    patch?: Partial<AgentOrgProposalInput>,
  ): Promise<RevisionedAgentOrgProposal | null> {
    return this.updateStatusAsync(id, status, patch, expectedRevision);
  }

  /** O9 retry claim. Deliberately does not widen generic ALLOWED_TRANSITIONS.
   * The central authority gate calls this before a failed non-scope retry can
   * touch its target. Startup recovery already quarantines orphaned approved
   * non-scope claims; a crashed retry cannot silently execute again. */
  async claimFailedHumanApprovalAtRevisionAsync(
    id: string, expectedRevision: number, decidedByUserId: number,
  ): Promise<RevisionedAgentOrgProposal | null> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        !Number.isSafeInteger(decidedByUserId) || decidedByUserId < 0)
      throw new Error('Failed human approval claim requires exact revision and actor');
    const current = await this.findByIdAsync(id);
    if (!current || current.status !== 'failed' || current.revision !== expectedRevision ||
        SCOPE_PROPOSAL_KINDS.has(current.kind) || current.kind === 'tool-install') return null;
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `UPDATE agent_org_proposals
            SET status = 'approved', decided_by_user_id = $1, updated_at = $2, revision = revision + 1
          WHERE id = $3 AND status = 'failed' AND revision = $4 AND kind = $5
          RETURNING *`,
        [decidedByUserId, now, id, expectedRevision, current.kind],
      );
      return result.rows.length ? rowToModel(result.rows[0]) : null;
    }
    const row = this.db!.prepare(
      `UPDATE agent_org_proposals
          SET status = 'approved', decided_by_user_id = ?, updated_at = ?, revision = revision + 1
        WHERE id = ? AND status = 'failed' AND revision = ? AND kind = ?
        RETURNING *`,
    ).get(decidedByUserId, now, id, expectedRevision, current.kind) as AgentOrgProposalRow | undefined;
    return row ? rowToModel(row) : null;
  }

  /**
   * Atomically transitions one fixed agent-config scope column and the bound
   * proposal row on the same SQLite transaction. PostgreSQL is refused before
   * either write because the current scope target store is SQLite-only.
   */
  async transitionScopeAtomicallyAsync(
    input: AtomicScopeTransitionInput | LegacyAtomicScopeTransitionInput,
  ): Promise<AtomicScopeTransitionResult | null> {
    if (env.dbClient === 'postgres' || !this.db) {
      throw new Error('Atomic scope transition is unavailable for PostgreSQL split-store runtime');
    }
    if (input.expectedProposalRevision !== undefined &&
        (!Number.isSafeInteger(input.expectedProposalRevision) || input.expectedProposalRevision < 0)) {
      throw new Error('Atomic scope transition requires a non-negative proposal revision');
    }
    if (input.expectedTargetRevision !== undefined &&
        (!Number.isSafeInteger(input.expectedTargetRevision) || input.expectedTargetRevision < 0)) {
      throw new Error('Atomic scope transition requires a non-negative target revision');
    }
    const forward =
      (input.expectedProposalStatus === 'active' || input.expectedProposalStatus === 'measuring') &&
      input.nextProposalStatus === 'reverted';
    const inverse =
      input.expectedProposalStatus === 'reverted' &&
      (input.nextProposalStatus === 'active' || input.nextProposalStatus === 'measuring');
    const apply =
      input.expectedProposalStatus === 'approved' && input.nextProposalStatus === 'applied';
    const compensate =
      input.expectedProposalStatus === 'applied' && input.nextProposalStatus === 'approved';
    if (!forward && !inverse && !apply && !compensate) {
      throw new Error('Unsupported atomic scope proposal transition');
    }
    assertAtomicScopeSemantics(input);

    const columnByField = {
      allowedMcpsJson: 'allowed_mcps_json',
      allowedSkillsJson: 'allowed_skills_json',
      corePermissionsJson: 'core_permissions_json',
    } as const;
    const column = columnByField[input.field];
    if (!column) throw new Error(`Unsupported atomic scope field: ${String(input.field)}`);

    const assertSource = () => {
      if (input.assertSourceContext === undefined) return;
      if (typeof input.assertSourceContext !== 'function' || (input.assertSourceContext as () => unknown)() !== undefined)
        throw new Error('Atomic scope source assertion must complete synchronously');
    };
    const execute = this.db.transaction((): AtomicScopeTransitionResult => {
      assertSource();
      const expectedProposalRevision = input.expectedProposalRevision ?? (
        this.db!.prepare(`SELECT revision FROM agent_org_proposals WHERE id = ?`)
          .get(input.proposalId) as { revision: number } | undefined
      )?.revision;
      const expectedTargetRevision = input.expectedTargetRevision ?? (
        this.db!.prepare(`SELECT revision FROM agent_configs WHERE id = ?`)
          .get(input.targetId) as { revision: number } | undefined
      )?.revision;
      if (expectedProposalRevision === undefined || expectedTargetRevision === undefined) {
        throw new AtomicScopeConflict('scope revision source missing');
      }
      if (!isSafeRevision(expectedProposalRevision) || !isSafeRevision(expectedTargetRevision)) {
        throw new Error('Atomic scope transition found an unsafe stored revision');
      }
      const target = this.db!
        .prepare(
          `UPDATE agent_configs
              SET ${column} = ?,
                  revision = revision + 1,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?
              AND ${column} IS ?
              AND revision = ?
            RETURNING *`,
        )
        .get(
          input.nextTargetValue,
          input.targetId,
          input.expectedTargetValue,
          expectedTargetRevision,
        ) as
        | AgentConfigRow
        | undefined;
      if (!target) throw new AtomicScopeConflict('scope target CAS conflict');
      assertSource();

      const proposal = this.db!
        .prepare(
          `UPDATE agent_org_proposals
              SET status = ?,
                  baseline_score = ?,
                  post_score = ?,
                  measure_reason = ?,
                  revision = revision + 1,
                  updated_at = ?
            WHERE id = ?
              AND status = ?
              AND kind = ?
              AND change_json IS ?
              AND before_snapshot_json IS ?
              AND revision = ?
            RETURNING *`,
        )
        .get(
          input.nextProposalStatus,
          input.nextBaselineScore,
          input.nextPostScore,
          input.nextMeasureReason,
          new Date().toISOString(),
          input.proposalId,
          input.expectedProposalStatus,
          input.expectedKind,
          input.expectedChangeJson,
          input.expectedBeforeSnapshotJson,
          expectedProposalRevision,
        ) as AgentOrgProposalRow | undefined;
      if (!proposal) throw new AtomicScopeConflict('scope proposal CAS conflict');
      assertSource();
      if (input.assertSourceContext) {
        const settledTarget = this.db!.prepare('SELECT * FROM agent_configs WHERE id=?').get(input.targetId) as AgentConfigRow | undefined;
        if (!settledTarget || settledTarget[column] !== input.nextTargetValue || settledTarget.revision !== expectedTargetRevision + 1)
          throw new AtomicScopeConflict('scope target postimage changed during transaction');
      }
      return { proposal: rowToModel(proposal), target: mapAgentConfigRow(target) };
    });

    try {
      return execute();
    } catch (error) {
      if (error instanceof AtomicScopeConflict) return null;
      throw error;
    }
  }

  /** Strongly typed revision-bound seam for package-C lifecycle callers. */
  async transitionScopeAtomicallyAtRevisionsAsync(
    input: AtomicScopeTransitionInput,
  ): Promise<AtomicScopeTransitionResult | null> {
    if (!isSafeRevision(input.expectedProposalRevision) ||
        !isSafeRevision(input.expectedTargetRevision)) {
      throw new Error('Revision-bound atomic scope transition requires both safe revisions');
    }
    return this.transitionScopeAtomicallyAsync(input);
  }

  /**
   * Durably records that a proposal's coherence could not be proved, fenced on
   * the exact status and revision the caller observed. Callers must treat a
   * `null` return (or a throw) as "the reconciliation record is NOT durable"
   * and say so — an unresolved operation that was never written down is worse
   * than one that was.
   */
  async markReconciliationRequiredAsync(input: {
    proposalId: string;
    expectedStatus: string;
    expectedRevision: number;
    reason: string;
  }): Promise<RevisionedAgentOrgProposal | null> {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error('Reconciliation marking requires a non-negative integer revision');
    }
    const current = await this.findByIdAsync(input.proposalId);
    if (!current) return null;
    if (current.status !== input.expectedStatus || current.revision !== input.expectedRevision) {
      return null;
    }
    return await this.updateStatusAsync(
      input.proposalId,
      'reconciliation-required',
      { reconciliationReason: input.reason },
      input.expectedRevision,
    );
  }

  /**
   * W6-c8 / W6-c11 — the ONLY writer of `outcome_status`.
   *
   * Deliberately modelled on markReconciliationRequiredAsync: it reads the
   * current revision first and fences the write on it. An outcome IS a domain
   * fact about the proposal, so advancing the CAS token is correct — but it
   * must advance deliberately and observably. A raw UPDATE would be silently
   * auto-bumped by installRevisionInvariants' AFTER UPDATE trigger, invalidating
   * tokens held in flight by approve/apply/revert/measure without anyone
   * noticing. This write does `revision = revision + 1` itself, so the trigger's
   * equality guard leaves it alone rather than double-counting.
   *
   * `status` is NOT touched here: deployment state and outcome state are
   * distinct fields, and ALLOWED_TRANSITIONS is not consulted or extended.
   * Returns null when the row moved under the caller.
   */
  async setOutcomeStatusAtRevisionAsync(input: {
    proposalId: string;
    expectedRevision: number;
    outcomeStatus: ProposalOutcomeStatus;
  }): Promise<RevisionedAgentOrgProposal | null> {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error('Outcome status CAS requires a non-negative integer revision');
    }
    if (!PROPOSAL_OUTCOME_STATUSES.includes(input.outcomeStatus)) {
      throw new Error(
        `agent_org_proposals.outcome_status must be one of ${PROPOSAL_OUTCOME_STATUSES.join(' | ')}, ` +
        `got '${String(input.outcomeStatus)}'`,
      );
    }
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `UPDATE agent_org_proposals
            SET outcome_status = $1, revision = revision + 1, updated_at = $2
          WHERE id = $3 AND revision = $4
          RETURNING *`,
        [input.outcomeStatus, now, input.proposalId, input.expectedRevision],
      );
      return result.rows.length === 1 ? rowToModel(result.rows[0]) : null;
    }
    const row = this.db!
      .prepare(
        `UPDATE agent_org_proposals
            SET outcome_status = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND revision = ?
          RETURNING *`,
      )
      .get(input.outcomeStatus, now, input.proposalId, input.expectedRevision) as
      | AgentOrgProposalRow
      | undefined;
    return row ? rowToModel(row) : null;
  }

  /**
   * Claims one exact scope proposal for a human actor without exposing it as
   * applied. Package C must follow this with the revision-bound atomic target
   * + approved-to-applied transition.
   */
  async claimScopeApprovedWithSnapshotAsync(
    input: ScopeApprovedClaimInput,
  ): Promise<RevisionedAgentOrgProposal | null> {
    if (!Number.isSafeInteger(input.decidedByUserId) || input.decidedByUserId < 0) {
      throw new Error('Scope proposal claim requires a non-negative integer audit actor');
    }
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      throw new Error('Scope proposal claim requires a non-negative integer revision');
    }
    if (!SCOPE_PROPOSAL_KINDS.has(input.expectedKind)) {
      throw new Error('Scope proposal claim requires an exact scope kind');
    }
    if (typeof input.expectedChangeJson !== 'string' || input.expectedChangeJson.length === 0) {
      throw new Error('Scope proposal claim requires exact non-null change bytes');
    }
    if (typeof input.beforeSnapshotJson !== 'string' || input.beforeSnapshotJson.length === 0) {
      throw new Error('Scope proposal claim requires exact non-null snapshot bytes');
    }
    const validation = typeof input.validateSnapshot === 'function'
      ? input.validateSnapshot({
        expectedKind: input.expectedKind,
        expectedChangeJson: input.expectedChangeJson,
        beforeSnapshotJson: input.beforeSnapshotJson,
      })
      : false;
    if (validation !== true) {
      throw new Error('Scope proposal claim snapshot validation failed');
    }

    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `UPDATE agent_org_proposals
            SET status = 'approved',
                decided_by_user_id = $1,
                before_snapshot_json = $2,
                revision = revision + 1,
                updated_at = $3
          WHERE id = $4
            AND status IN ('proposed', 'failed')
            AND revision = $5
            AND kind = $6
            AND change_json = $7
          RETURNING *`,
        [
          input.decidedByUserId,
          input.beforeSnapshotJson,
          now,
          input.id,
          input.expectedRevision,
          input.expectedKind,
          input.expectedChangeJson,
        ],
      );
      return result.rows.length === 1 ? rowToModel(result.rows[0]) : null;
    }

    const row = this.db!
      .prepare(
        `UPDATE agent_org_proposals
            SET status = 'approved',
                decided_by_user_id = ?,
                before_snapshot_json = ?,
                revision = revision + 1,
                updated_at = ?
          WHERE id = ?
            AND status IN ('proposed', 'failed')
            AND revision = ?
            AND kind = ?
            AND change_json = ?
          RETURNING *`,
      )
      .get(
        input.decidedByUserId,
        input.beforeSnapshotJson,
        now,
        input.id,
        input.expectedRevision,
        input.expectedKind,
        input.expectedChangeJson,
      ) as AgentOrgProposalRow | undefined;
    return row ? rowToModel(row) : null;
  }

  /**
   * Atomically wins a human approval and stores its rollback snapshot in the
   * same conditional UPDATE. This compatibility path pre-reads the source
   * revision/kind; scope rows additionally bind exact stored change bytes.
   * Package C should use claimScopeApprovedWithSnapshotAsync instead.
   */
  async claimAppliedWithSnapshotAsync(
    id: string,
    decidedByUserId: number,
    beforeSnapshotJson: string | null,
    changeJson?: string | null,
  ): Promise<RevisionedAgentOrgProposal | null> {
    if (!Number.isSafeInteger(decidedByUserId) || decidedByUserId < 0) {
      throw new Error('Scope proposal claim requires a non-negative integer audit actor');
    }
    const existing = await this.findByIdAsync(id);
    if (!existing) return null;
    const isScope = SCOPE_PROPOSAL_KINDS.has(existing.kind);
    if (isScope) {
      throw new Error(
        'Legacy scope claim is disabled; use approved claim plus the atomic target pair primitive',
      );
    }
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const values: unknown[] = [decidedByUserId, beforeSnapshotJson];
      const writesChange = !isScope && changeJson !== undefined;
      const changeSet = writesChange ? ', change_json = $3' : '';
      if (writesChange) values.push(changeJson);
      values.push(now, id, existing.revision, existing.kind);
      const updatedAtParam = `$${writesChange ? 4 : 3}`;
      const idParam = `$${writesChange ? 5 : 4}`;
      const revisionParam = `$${writesChange ? 6 : 5}`;
      const kindParam = `$${writesChange ? 7 : 6}`;
      let scopeChangeCondition = '';
      if (isScope) {
        values.push(existing.changeJson);
        scopeChangeCondition = `\n            AND change_json IS NOT DISTINCT FROM $7`;
      }
      const result = await getPostgresPool().query(
        `UPDATE agent_org_proposals
            SET status = 'applied',
                decided_by_user_id = $1,
                before_snapshot_json = $2${changeSet},
                revision = revision + 1,
                updated_at = ${updatedAtParam}
          WHERE id = ${idParam}
            AND status IN ('proposed', 'failed')
            AND revision = ${revisionParam}
            AND kind = ${kindParam}${scopeChangeCondition}
          RETURNING *`,
        values,
      );
      return result.rows.length === 1 ? rowToModel(result.rows[0]) : null;
    }

    const statement = !isScope && changeJson === undefined
      ? this.db!.prepare(
          `UPDATE agent_org_proposals
              SET status = 'applied',
                  decided_by_user_id = ?,
                  before_snapshot_json = ?,
                  revision = revision + 1,
                  updated_at = ?
            WHERE id = ?
              AND status IN ('proposed', 'failed')
              AND revision = ?
              AND kind = ?
            RETURNING *`,
        )
      : !isScope
        ? this.db!.prepare(
          `UPDATE agent_org_proposals
              SET status = 'applied',
                  decided_by_user_id = ?,
                  before_snapshot_json = ?,
                  change_json = ?,
                  revision = revision + 1,
                  updated_at = ?
            WHERE id = ?
              AND status IN ('proposed', 'failed')
              AND revision = ?
              AND kind = ?
            RETURNING *`,
        )
        : this.db!.prepare(
          `UPDATE agent_org_proposals
              SET status = 'applied',
                  decided_by_user_id = ?,
                  before_snapshot_json = ?,
                  revision = revision + 1,
                  updated_at = ?
            WHERE id = ?
              AND status IN ('proposed', 'failed')
              AND revision = ?
              AND kind = ?
              AND change_json IS ?
            RETURNING *`,
        );
    const row = (isScope
      ? statement.get(
          decidedByUserId,
          beforeSnapshotJson,
          now,
          id,
          existing.revision,
          existing.kind,
          existing.changeJson,
        )
      : changeJson === undefined
        ? statement.get(
            decidedByUserId,
            beforeSnapshotJson,
            now,
            id,
            existing.revision,
            existing.kind,
          )
        : statement.get(
            decidedByUserId,
            beforeSnapshotJson,
            changeJson,
            now,
            id,
            existing.revision,
            existing.kind,
          )) as
      | AgentOrgProposalRow
      | undefined;
    return row ? rowToModel(row) : null;
  }
}
