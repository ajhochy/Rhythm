import Database from 'better-sqlite3';

import { env } from '../config/env';
import { getDb, getPostgresPool } from '../database/db';
import { runMigrations } from '../database/migrations';
import type { AgentOrgProposalInput, RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import { AgentOrgProposalsRepository } from './agent_org_proposals_repository';

export const MAX_ORG_PROPOSAL_REVISION_NOTE_BYTES = 4_000;
/** A stopped reviewer can be reclaimed, while a live bounded review keeps its lease. */
export const ORG_PROPOSAL_REVISION_LEASE_MS = 15 * 60 * 1000;

export type OrgProposalRevisionDispatchState = 'pending' | 'leased' | 'completed';

export interface OrgProposalRevisionRequest {
  id: string;
  proposalId: string;
  evaluationId: string;
  ownerUserId: number | null;
  targetRef: string;
  reviewerNote: string;
  dispatchState: OrgProposalRevisionDispatchState;
  /** Opaque compare-and-swap token for the currently running reviewer. */
  leaseId: string | null;
  leaseExpiresAt: string | null;
  /** The qualified review-cycle root that produced the durable replacement. */
  cycleId: string | null;
  replacementProposalId: string | null;
  completedAt: string | null;
  dispatchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RequestOrgProposalRevisionInput {
  proposalId: string;
  ownerUserId: number | null;
  reviewerNote: string;
}

export interface CompleteOrgProposalRevisionLeaseInput {
  requestId: string;
  leaseId: string;
  cycleId: string;
  replacementProposalId: string;
}

export interface RecoverOrgProposalRevisionLeaseInput {
  requestId: string;
  leaseId: string;
}

export interface CreateOrgProposalForRevisionLeaseInput extends RecoverOrgProposalRevisionLeaseInput {
  proposal: AgentOrgProposalInput;
}

export type RevisionRequestResult =
  | {
    status: 'created';
    proposal: RevisionedAgentOrgProposal;
    revisionRequest: OrgProposalRevisionRequest;
  }
  | { status: 'not-found-or-not-owned' }
  | { status: 'not-revisable' }
  | { status: 'not-evaluated' };

interface OrgProposalRevisionRequestRow {
  id: string;
  proposal_id: string;
  evaluation_id: string;
  owner_user_id: number | null;
  target_ref: string;
  reviewer_note: string;
  dispatch_state: string;
  lease_token: string | null;
  lease_expires_at: string | Date | null;
  cycle_id: string | null;
  replacement_proposal_id: string | null;
  completed_at: string | Date | null;
  dispatched_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

interface RevisionSourceRow {
  id: string;
  target_ref: string;
}

function toIso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

function requestFromRow(row: OrgProposalRevisionRequestRow): OrgProposalRevisionRequest {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    evaluationId: row.evaluation_id,
    ownerUserId: row.owner_user_id === null ? null : Number(row.owner_user_id),
    targetRef: row.target_ref,
    reviewerNote: row.reviewer_note,
    dispatchState: row.dispatch_state as OrgProposalRevisionDispatchState,
    leaseId: row.lease_token,
    leaseExpiresAt: row.lease_expires_at === null ? null : toIso(row.lease_expires_at),
    cycleId: row.cycle_id,
    replacementProposalId: row.replacement_proposal_id,
    completedAt: row.completed_at === null ? null : toIso(row.completed_at),
    dispatchedAt: row.dispatched_at === null ? null : toIso(row.dispatched_at),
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

function assertRequestInput(input: RequestOrgProposalRevisionInput): string {
  if (typeof input.proposalId !== 'string' || input.proposalId.length === 0) {
    throw new Error('Revision request requires a proposal id');
  }
  if (input.ownerUserId !== null && (!Number.isInteger(input.ownerUserId) || input.ownerUserId < 0)) {
    throw new Error('Revision request owner must be a non-negative integer or null');
  }
  if (typeof input.reviewerNote !== 'string') {
    throw new Error('Revision request requires a reviewer note');
  }
  const reviewerNote = input.reviewerNote.trim();
  if (!reviewerNote) throw new Error('Revision request requires a non-blank reviewer note');
  if (Buffer.byteLength(reviewerNote, 'utf8') > MAX_ORG_PROPOSAL_REVISION_NOTE_BYTES) {
    throw new Error(`Revision request reviewer note exceeds ${MAX_ORG_PROPOSAL_REVISION_NOTE_BYTES} bytes`);
  }
  return reviewerNote;
}

/**
 * Durable handoff for an evaluated queue row that needs a constrained retry.
 * The lifecycle mutation and request insert deliberately share one database
 * transaction: a `revision-requested` proposal without a runnable request
 * would otherwise be permanently stranded.
 */
export class OrgProposalRevisionRepository {
  private readonly db: Database.Database | null;
  private readonly postgres: boolean;

  constructor(db?: Database.Database) {
    this.postgres = !db && env.dbClient === 'postgres';
    if (this.postgres) {
      this.db = null;
      return;
    }
    if (db) {
      this.db = db;
      return;
    }
    try {
      this.db = getDb();
    } catch {
      this.db = makeInMemoryDb();
    }
  }

  async findByProposalIdAsync(proposalId: string): Promise<OrgProposalRevisionRequest | null> {
    if (this.postgres) {
      const result = await getPostgresPool().query(
        `SELECT * FROM org_proposal_revision_requests WHERE proposal_id = $1`,
        [proposalId],
      );
      return result.rows.length ? requestFromRow(result.rows[0] as OrgProposalRevisionRequestRow) : null;
    }
    const row = this.db!.prepare(
      `SELECT * FROM org_proposal_revision_requests WHERE proposal_id = ?`,
    ).get(proposalId) as OrgProposalRevisionRequestRow | undefined;
    return row ? requestFromRow(row) : null;
  }

  /** Reads a revision handoff only inside the caller's owner scope. */
  async findByProposalIdForOwnerAsync(proposalId: string,
    ownerUserId: number | null): Promise<OrgProposalRevisionRequest | null> {
    if (this.postgres) {
      const result = await getPostgresPool().query(
        `SELECT * FROM org_proposal_revision_requests
          WHERE proposal_id = $1 AND owner_user_id IS NOT DISTINCT FROM $2`,
        [proposalId, ownerUserId],
      );
      return result.rows.length ? requestFromRow(result.rows[0] as OrgProposalRevisionRequestRow) : null;
    }
    const row = this.db!.prepare(
      `SELECT * FROM org_proposal_revision_requests WHERE proposal_id = ? AND owner_user_id IS ?`,
    ).get(proposalId, ownerUserId) as OrgProposalRevisionRequestRow | undefined;
    return row ? requestFromRow(row) : null;
  }

  async listPendingAsync(ownerUserId: number | null): Promise<OrgProposalRevisionRequest[]> {
    if (ownerUserId === null) return [];
    if (this.postgres) {
      const result = await getPostgresPool().query(
        `SELECT * FROM org_proposal_revision_requests
          WHERE owner_user_id IS NOT DISTINCT FROM $1 AND dispatch_state = 'pending'
          ORDER BY created_at ASC, id ASC`,
        [ownerUserId],
      );
      return result.rows.map((row) => requestFromRow(row as OrgProposalRevisionRequestRow));
    }
    const rows = this.db!.prepare(
      `SELECT * FROM org_proposal_revision_requests
        WHERE owner_user_id IS ? AND dispatch_state = 'pending'
        ORDER BY created_at ASC, id ASC`,
    ).all(ownerUserId) as OrgProposalRevisionRequestRow[];
    return rows.map(requestFromRow);
  }

  /**
   * Atomically retire one owner-scoped evaluated proposal and make exactly
   * one durable request available to the reviewer runner. The evaluation is
   * bound by `qualified_proposal_id`, owner, and exact target so this cannot
   * turn a legacy or unrelated queue row into an evaluation retry.
   */
  async requestRevisionAsync(input: RequestOrgProposalRevisionInput): Promise<RevisionRequestResult> {
    if (input.ownerUserId === null) return { status: 'not-revisable' };
    const reviewerNote = assertRequestInput(input);
    const now = new Date().toISOString();
    const requestId = crypto.randomUUID();

    if (this.postgres) {
      const client = await getPostgresPool().connect();
      try {
        await client.query('BEGIN');
        const proposal = await client.query(
          `SELECT id, status, target_ref FROM agent_org_proposals
            WHERE id = $1 AND owner_user_id IS NOT DISTINCT FROM $2 FOR UPDATE`,
          [input.proposalId, input.ownerUserId],
        );
        if (!proposal.rows.length) {
          await client.query('COMMIT');
          return { status: 'not-found-or-not-owned' };
        }
        if (proposal.rows[0].status !== 'proposed') {
          await client.query('COMMIT');
          return { status: 'not-revisable' };
        }
        const evaluations = await client.query(
          `SELECT id, target_ref FROM org_evaluation_jobs
            WHERE qualified_proposal_id = $1
              AND owner_user_id IS NOT DISTINCT FROM $2
              AND status = 'qualified'
            FOR UPDATE`,
          [input.proposalId, input.ownerUserId],
        );
        if (evaluations.rows.length !== 1 || evaluations.rows[0].target_ref !== proposal.rows[0].target_ref) {
          await client.query('COMMIT');
          return { status: 'not-evaluated' };
        }
        const transitioned = await client.query(
          `UPDATE agent_org_proposals
              SET status = 'revision-requested', revision = revision + 1, updated_at = $3
            WHERE id = $1 AND owner_user_id IS NOT DISTINCT FROM $2 AND status = 'proposed'
            RETURNING id`,
          [input.proposalId, input.ownerUserId, now],
        );
        if (transitioned.rows.length !== 1) {
          await client.query('ROLLBACK');
          return { status: 'not-revisable' };
        }
        const created = await client.query(
          `INSERT INTO org_proposal_revision_requests
             (id, proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note,
              dispatch_state, dispatched_at, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending', NULL, $7, $7)
           RETURNING *`,
          [requestId, input.proposalId, evaluations.rows[0].id, input.ownerUserId,
            evaluations.rows[0].target_ref, reviewerNote, now],
        );
        await client.query('COMMIT');
        const current = await new AgentOrgProposalsRepository().findByIdAsync(input.proposalId);
        if (!current) throw new Error(`Revision-requested proposal '${input.proposalId}' disappeared`);
        return { status: 'created', proposal: current,
          revisionRequest: requestFromRow(created.rows[0] as OrgProposalRevisionRequestRow) };
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* already closed */ }
        throw error;
      } finally {
        client.release();
      }
    }

    const requestRevision = this.db!.transaction((): { status: Exclude<RevisionRequestResult['status'], 'created'> } | {
      status: 'created'; revisionRequest: OrgProposalRevisionRequest;
    } => {
      const proposal = this.db!.prepare(
        `SELECT id, status, target_ref FROM agent_org_proposals WHERE id = ? AND owner_user_id IS ?`,
      ).get(input.proposalId, input.ownerUserId) as { id: string; status: string; target_ref: string | null } | undefined;
      if (!proposal) return { status: 'not-found-or-not-owned' };
      if (proposal.status !== 'proposed') return { status: 'not-revisable' };
      const evaluations = this.db!.prepare(
        `SELECT id, target_ref FROM org_evaluation_jobs
          WHERE qualified_proposal_id = ? AND owner_user_id IS ? AND status = 'qualified'`,
      ).all(input.proposalId, input.ownerUserId) as RevisionSourceRow[];
      if (evaluations.length !== 1 || evaluations[0].target_ref !== proposal.target_ref) {
        return { status: 'not-evaluated' };
      }
      const changed = this.db!.prepare(
        `UPDATE agent_org_proposals
            SET status = 'revision-requested', revision = revision + 1, updated_at = ?
          WHERE id = ? AND owner_user_id IS ? AND status = 'proposed'`,
      ).run(now, input.proposalId, input.ownerUserId).changes;
      if (changed !== 1) return { status: 'not-revisable' };
      const row = this.db!.prepare(
        `INSERT INTO org_proposal_revision_requests
           (id, proposal_id, evaluation_id, owner_user_id, target_ref, reviewer_note,
            dispatch_state, dispatched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)
         RETURNING *`,
      ).get(requestId, input.proposalId, evaluations[0].id, input.ownerUserId,
        evaluations[0].target_ref, reviewerNote, now, now) as OrgProposalRevisionRequestRow;
      return { status: 'created', revisionRequest: requestFromRow(row) };
    });
    // Acquire SQLite's writer reservation before observing `proposed`, so two
    // reviewer clicks cannot both pass the precondition and race the request
    // insert after one has already retired the proposal.
    const result = requestRevision.immediate();
    if (result.status !== 'created') return result;
    const proposal = await new AgentOrgProposalsRepository(this.db!).findByIdAsync(input.proposalId);
    if (!proposal) throw new Error(`Revision-requested proposal '${input.proposalId}' disappeared`);
    return { status: 'created', proposal, revisionRequest: result.revisionRequest };
  }

  /**
   * Acquires the oldest runnable request in one owner scope. An expired lease
   * is reclaimed with a fresh opaque token, so a stopped reviewer cannot make
   * its old proposal permanently undispatchable.
   */
  async claimPendingAsync(ownerUserId: number | null): Promise<OrgProposalRevisionRequest | null> {
    if (ownerUserId === null) return null;
    const acquiredAt = new Date();
    const now = acquiredAt.toISOString();
    const leaseId = crypto.randomUUID();
    const leaseExpiresAt = new Date(acquiredAt.getTime() + ORG_PROPOSAL_REVISION_LEASE_MS).toISOString();
    if (this.postgres) {
      const result = await getPostgresPool().query(
        `WITH next_request AS (
           SELECT id FROM org_proposal_revision_requests
            WHERE owner_user_id IS NOT DISTINCT FROM $1
              AND (dispatch_state = 'pending' OR (dispatch_state = 'leased'
                AND (lease_expires_at IS NULL OR lease_expires_at <= $2)))
            ORDER BY created_at ASC, id ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
         )
         UPDATE org_proposal_revision_requests request
            SET dispatch_state = 'leased', dispatched_at = $2, lease_token = $3,
                lease_expires_at = $4, updated_at = $2
           FROM next_request
          WHERE request.id = next_request.id
            AND (request.dispatch_state = 'pending' OR (request.dispatch_state = 'leased'
              AND (request.lease_expires_at IS NULL OR request.lease_expires_at <= $2)))
         RETURNING request.*`,
        [ownerUserId, now, leaseId, leaseExpiresAt],
      );
      return result.rows.length ? requestFromRow(result.rows[0] as OrgProposalRevisionRequestRow) : null;
    }
    const row = this.db!.prepare(
      `UPDATE org_proposal_revision_requests
          SET dispatch_state = 'leased', dispatched_at = ?, lease_token = ?,
              lease_expires_at = ?, updated_at = ?
        WHERE id = (
          SELECT id FROM org_proposal_revision_requests
           WHERE owner_user_id IS ?
             AND (dispatch_state = 'pending' OR (dispatch_state = 'leased'
               AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))
           ORDER BY created_at ASC, id ASC
           LIMIT 1
        ) AND (dispatch_state = 'pending' OR (dispatch_state = 'leased'
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))
        RETURNING *`,
    ).get(now, leaseId, leaseExpiresAt, now, ownerUserId, now, now) as OrgProposalRevisionRequestRow | undefined;
    return row ? requestFromRow(row) : null;
  }

  /** Extends a still-live lease only for its current opaque-token holder. */
  async renewLeaseAsync(input: RecoverOrgProposalRevisionLeaseInput): Promise<OrgProposalRevisionRequest | null> {
    const renewedAt = new Date();
    const now = renewedAt.toISOString();
    const leaseExpiresAt = new Date(renewedAt.getTime() + ORG_PROPOSAL_REVISION_LEASE_MS).toISOString();
    if (this.postgres) {
      const result = await getPostgresPool().query(
        `UPDATE org_proposal_revision_requests
            SET lease_expires_at = $3, updated_at = $4
          WHERE id = $1 AND lease_token = $2 AND dispatch_state = 'leased'
            AND lease_expires_at > $4
          RETURNING *`,
        [input.requestId, input.leaseId, leaseExpiresAt, now],
      );
      return result.rows.length ? requestFromRow(result.rows[0] as OrgProposalRevisionRequestRow) : null;
    }
    const row = this.db!.prepare(
      `UPDATE org_proposal_revision_requests
          SET lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND lease_token = ? AND dispatch_state = 'leased'
          AND lease_expires_at > ?
        RETURNING *`,
    ).get(leaseExpiresAt, now, input.requestId, input.leaseId, now) as OrgProposalRevisionRequestRow | undefined;
    return row ? requestFromRow(row) : null;
  }

  /**
   * Inserts a replacement only while the exact revision lease is still live.
   * The predicate and INSERT share one statement, so a claimant cannot take
   * an expired lease between a runner's final heartbeat and publication.
   */
  async createForRevisionLeaseAsync(
    input: CreateOrgProposalForRevisionLeaseInput,
  ): Promise<RevisionedAgentOrgProposal | null> {
    if (input.proposal.ownerUserId === null || input.proposal.ownerUserId === undefined) return null;
    const targetRef = input.proposal.targetRef;
    if (!targetRef) throw new Error('Revision replacement requires an exact target reference');
    const id = input.proposal.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const ownerUserId = input.proposal.ownerUserId ?? null;
    const proposalValues = [
      id,
      input.proposal.auditRunId ?? null,
      input.proposal.kind,
      input.proposal.risk,
      input.proposal.external ?? 0,
      input.proposal.status ?? 'proposed',
      input.proposal.title,
      input.proposal.rationale ?? null,
      input.proposal.signalRef ?? null,
      targetRef,
      input.proposal.changeJson ?? null,
      input.proposal.beforeSnapshotJson ?? null,
      input.proposal.provenanceJson ?? null,
      input.proposal.dedupKey ?? null,
      input.proposal.baselineScore ?? null,
      input.proposal.postScore ?? null,
      input.proposal.measureReason ?? null,
      input.proposal.decidedByUserId ?? null,
      ownerUserId,
      input.proposal.diagnosisConfidence ?? null,
      input.proposal.diagnosisConfidenceVersion ?? null,
    ];
    if (this.postgres) {
      const inserted = await getPostgresPool().query<{ id: string }>(
        `WITH current_lease AS (
           SELECT revision_request.id
             FROM org_proposal_revision_requests revision_request
            WHERE revision_request.id = $1
              AND revision_request.lease_token = $2
              AND revision_request.dispatch_state = 'leased'
              AND revision_request.lease_expires_at > $3
              AND revision_request.owner_user_id IS NOT DISTINCT FROM $4
              AND revision_request.target_ref = $5
            FOR UPDATE
         )
         INSERT INTO agent_org_proposals
           (id, audit_run_id, kind, risk, external, status, title, rationale,
            signal_ref, target_ref, change_json, before_snapshot_json,
            provenance_json, dedup_key, baseline_score, post_score,
            measure_reason, decided_by_user_id, owner_user_id,
            diagnosis_confidence, diagnosis_confidence_version, created_at, updated_at)
         SELECT $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
                $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $27
           FROM current_lease
         ON CONFLICT (dedup_key) DO NOTHING
         RETURNING id`,
        [input.requestId, input.leaseId, now, ownerUserId, targetRef, ...proposalValues, now],
      );
      if (!inserted.rows.length) return null;
      return new AgentOrgProposalsRepository().findByIdAsync(id);
    }
    const inserted = this.db!.prepare(
      `INSERT INTO agent_org_proposals
        (id, audit_run_id, kind, risk, external, status, title, rationale,
         signal_ref, target_ref, change_json, before_snapshot_json,
         provenance_json, dedup_key, baseline_score, post_score,
         measure_reason, decided_by_user_id, owner_user_id,
         diagnosis_confidence, diagnosis_confidence_version, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM org_proposal_revision_requests revision_request
           WHERE revision_request.id = ?
             AND revision_request.lease_token = ?
             AND revision_request.dispatch_state = 'leased'
             AND revision_request.lease_expires_at > ?
             AND revision_request.owner_user_id IS ?
             AND revision_request.target_ref = ?
        )
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING id`,
    ).get(...proposalValues, now, now, input.requestId, input.leaseId, now, ownerUserId,
      targetRef) as { id: string } | undefined;
    if (!inserted) return null;
    return new AgentOrgProposalsRepository(this.db!).findByIdAsync(id);
  }

  /** Returns a failed pre-outcome lease to the runnable queue if still owned. */
  async releaseLeaseAsync(input: RecoverOrgProposalRevisionLeaseInput): Promise<boolean> {
    const now = new Date().toISOString();
    if (this.postgres) {
      const result = await getPostgresPool().query(
        `UPDATE org_proposal_revision_requests
            SET dispatch_state = 'pending', dispatched_at = NULL, lease_token = NULL,
                lease_expires_at = NULL, updated_at = $3
          WHERE id = $1 AND lease_token = $2 AND dispatch_state = 'leased'
          RETURNING id`,
        [input.requestId, input.leaseId, now],
      );
      return result.rows.length === 1;
    }
    return this.db!.prepare(
      `UPDATE org_proposal_revision_requests
          SET dispatch_state = 'pending', dispatched_at = NULL, lease_token = NULL,
              lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND lease_token = ? AND dispatch_state = 'leased'`,
    ).run(now, input.requestId, input.leaseId).changes === 1;
  }

  /**
   * Commits the terminal lifecycle marker only when the caller presents a
   * qualified cycle and its persisted replacement proof. Both database engines
   * re-check the owner, target, child proof, tool safety state, and request-id
   * embedded in the frozen cycle.
   */
  async completeLeaseAsync(input: CompleteOrgProposalRevisionLeaseInput): Promise<OrgProposalRevisionRequest | null> {
    const now = new Date().toISOString();
    if (this.postgres) {
      const client = await getPostgresPool().connect();
      try {
        await client.query('BEGIN');
        const outcome = await client.query(
          `SELECT cycle.id
             FROM org_proposal_revision_requests revision_request
             JOIN org_evaluation_jobs cycle ON cycle.id = $3
             JOIN agent_org_proposals replacement
               ON replacement.id = $4 AND replacement.audit_run_id = cycle.id
            WHERE revision_request.id = $1 AND revision_request.lease_token = $2
              AND revision_request.dispatch_state = 'leased'
              AND cycle.status = 'qualified' AND cycle.budget_root_id IS NULL
              AND cycle.owner_user_id IS NOT DISTINCT FROM revision_request.owner_user_id
              AND replacement.owner_user_id IS NOT DISTINCT FROM revision_request.owner_user_id
              AND replacement.target_ref = revision_request.target_ref
              AND (cycle.input_json::jsonb #>> '{context,revisionRequest,id}') = revision_request.id
              AND EXISTS (
                SELECT 1
                  FROM org_evaluation_jobs child
                  JOIN org_evaluation_candidates final
                    ON final.id = child.final_candidate_id
                   AND final.job_id = child.id
                   AND final.role = 'final'
                 WHERE child.budget_root_id = cycle.id
                   AND child.status = 'qualified'
                   AND child.owner_user_id IS NOT DISTINCT FROM revision_request.owner_user_id
                   AND child.target_ref = revision_request.target_ref
                   AND child.qualified_proposal_id = replacement.id
                   AND final.kind = replacement.kind
                   AND final.target_ref = replacement.target_ref
                   AND final.change_json = replacement.change_json
                   AND replacement.provenance_json IS NOT NULL
                   AND replacement.provenance_json::jsonb ->> 'source' = 'org-reviewer-evaluated'
                   AND replacement.provenance_json::jsonb ->> 'humanReviewRequired' = 'true'
                   AND replacement.provenance_json::jsonb #>> '{evaluation,evaluationId}' = child.id
                   AND replacement.provenance_json::jsonb #>> '{evaluation,originalHash}' = child.original_hash
                   AND replacement.provenance_json::jsonb #>> '{evaluation,finalCandidateHash}' = final.config_hash
              )
              AND (
                (replacement.kind <> 'tool-install' AND replacement.status = 'proposed')
                OR (
                  replacement.kind = 'tool-install'
                  AND replacement.status = 'sandbox-vetted'
                  AND EXISTS (
                    SELECT 1 FROM tool_safety_reports safety
                     WHERE safety.proposal_id = replacement.id
                       AND safety.verdict IN ('safe', 'conditional')
                  )
                )
              )
            FOR UPDATE OF revision_request`,
          [input.requestId, input.leaseId, input.cycleId, input.replacementProposalId],
        );
        if (outcome.rows.length !== 1) {
          await client.query('COMMIT');
          return null;
        }
        const updated = await client.query(
          `UPDATE org_proposal_revision_requests
              SET dispatch_state = 'completed', lease_token = NULL, lease_expires_at = NULL,
                  cycle_id = $3, replacement_proposal_id = $4, completed_at = $5, updated_at = $5
            WHERE id = $1 AND lease_token = $2 AND dispatch_state = 'leased'
            RETURNING *`,
          [input.requestId, input.leaseId, input.cycleId, input.replacementProposalId, now],
        );
        await client.query('COMMIT');
        return updated.rows.length ? requestFromRow(updated.rows[0] as OrgProposalRevisionRequestRow) : null;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* already closed */ }
        throw error;
      } finally {
        client.release();
      }
    }
    const complete = this.db!.transaction((): OrgProposalRevisionRequest | null => {
      const outcome = this.db!.prepare(
        `SELECT cycle.id
           FROM org_proposal_revision_requests revision_request
           JOIN org_evaluation_jobs cycle ON cycle.id = ?
           JOIN agent_org_proposals replacement
             ON replacement.id = ? AND replacement.audit_run_id = cycle.id
          WHERE revision_request.id = ? AND revision_request.lease_token = ?
            AND revision_request.dispatch_state = 'leased'
            AND cycle.status = 'qualified' AND cycle.budget_root_id IS NULL
            AND cycle.owner_user_id IS revision_request.owner_user_id
            AND replacement.owner_user_id IS revision_request.owner_user_id
            AND replacement.target_ref = revision_request.target_ref
            AND json_extract(cycle.input_json, '$.context.revisionRequest.id') = revision_request.id
            AND EXISTS (
              SELECT 1
                FROM org_evaluation_jobs child
                JOIN org_evaluation_candidates final
                  ON final.id = child.final_candidate_id
                 AND final.job_id = child.id
                 AND final.role = 'final'
               WHERE child.budget_root_id = cycle.id
                 AND child.status = 'qualified'
                 AND child.owner_user_id IS revision_request.owner_user_id
                 AND child.target_ref = revision_request.target_ref
                 AND child.qualified_proposal_id = replacement.id
                 AND final.kind = replacement.kind
                 AND final.target_ref = replacement.target_ref
                 AND final.change_json = replacement.change_json
                 AND json_valid(replacement.provenance_json)
                 AND json_extract(replacement.provenance_json, '$.source') = 'org-reviewer-evaluated'
                 AND json_extract(replacement.provenance_json, '$.humanReviewRequired') = 1
                 AND json_extract(replacement.provenance_json, '$.evaluation.evaluationId') = child.id
                 AND json_extract(replacement.provenance_json, '$.evaluation.originalHash') = child.original_hash
                 AND json_extract(replacement.provenance_json, '$.evaluation.finalCandidateHash') = final.config_hash
            )
            AND (
              (replacement.kind <> 'tool-install' AND replacement.status = 'proposed')
              OR (
                replacement.kind = 'tool-install'
                AND replacement.status = 'sandbox-vetted'
                AND EXISTS (
                  SELECT 1 FROM tool_safety_reports safety
                   WHERE safety.proposal_id = replacement.id
                     AND safety.verdict IN ('safe', 'conditional')
                )
              )
            )`,
      ).get(input.cycleId, input.replacementProposalId, input.requestId, input.leaseId);
      if (!outcome) return null;
      const row = this.db!.prepare(
        `UPDATE org_proposal_revision_requests
            SET dispatch_state = 'completed', lease_token = NULL, lease_expires_at = NULL,
                cycle_id = ?, replacement_proposal_id = ?, completed_at = ?, updated_at = ?
          WHERE id = ? AND lease_token = ? AND dispatch_state = 'leased'
          RETURNING *`,
      ).get(input.cycleId, input.replacementProposalId, now, now, input.requestId,
        input.leaseId) as OrgProposalRevisionRequestRow | undefined;
      return row ? requestFromRow(row) : null;
    });
    return complete.immediate();
  }

  /**
   * A process can die after the coordinator persists its cycle/replacement but
   * before it writes the request marker. On the next lease, recover that exact
   * durable outcome rather than spending a second evaluation run.
   */
  async completeLeaseFromDurableOutcomeAsync(input: RecoverOrgProposalRevisionLeaseInput): Promise<OrgProposalRevisionRequest | null> {
    type OutcomeRow = { cycle_id: string; replacement_proposal_id: string };
    let outcomes: OutcomeRow[];
    if (this.postgres) {
      outcomes = (await getPostgresPool().query(
        `SELECT cycle.id AS cycle_id, replacement.id AS replacement_proposal_id
           FROM org_proposal_revision_requests revision_request
           JOIN org_evaluation_jobs cycle
             ON cycle.owner_user_id IS NOT DISTINCT FROM revision_request.owner_user_id
            AND cycle.status = 'qualified' AND cycle.budget_root_id IS NULL
            AND (cycle.input_json::jsonb #>> '{context,revisionRequest,id}') = revision_request.id
           JOIN agent_org_proposals replacement
             ON replacement.audit_run_id = cycle.id
            AND replacement.owner_user_id IS NOT DISTINCT FROM revision_request.owner_user_id
            AND replacement.target_ref = revision_request.target_ref
            AND EXISTS (
              SELECT 1
                FROM org_evaluation_jobs child
                JOIN org_evaluation_candidates final
                  ON final.id = child.final_candidate_id
                 AND final.job_id = child.id
                 AND final.role = 'final'
               WHERE child.budget_root_id = cycle.id
                 AND child.status = 'qualified'
                 AND child.owner_user_id IS NOT DISTINCT FROM revision_request.owner_user_id
                 AND child.target_ref = revision_request.target_ref
                 AND child.qualified_proposal_id = replacement.id
                 AND final.kind = replacement.kind
                 AND final.target_ref = replacement.target_ref
                 AND final.change_json = replacement.change_json
                 AND replacement.provenance_json IS NOT NULL
                 AND replacement.provenance_json::jsonb ->> 'source' = 'org-reviewer-evaluated'
                 AND replacement.provenance_json::jsonb ->> 'humanReviewRequired' = 'true'
                 AND replacement.provenance_json::jsonb #>> '{evaluation,evaluationId}' = child.id
                 AND replacement.provenance_json::jsonb #>> '{evaluation,originalHash}' = child.original_hash
                 AND replacement.provenance_json::jsonb #>> '{evaluation,finalCandidateHash}' = final.config_hash
            )
            AND (
              (replacement.kind <> 'tool-install' AND replacement.status = 'proposed')
              OR (
                replacement.kind = 'tool-install'
                AND replacement.status = 'sandbox-vetted'
                AND EXISTS (
                  SELECT 1 FROM tool_safety_reports safety
                   WHERE safety.proposal_id = replacement.id
                     AND safety.verdict IN ('safe', 'conditional')
                )
              )
            )
          WHERE revision_request.id = $1 AND revision_request.lease_token = $2
            AND revision_request.dispatch_state = 'leased'
          ORDER BY cycle.created_at DESC, replacement.created_at ASC
          LIMIT 2`,
        [input.requestId, input.leaseId],
      )).rows as OutcomeRow[];
    } else {
      outcomes = this.db!.prepare(
        `SELECT cycle.id AS cycle_id, replacement.id AS replacement_proposal_id
           FROM org_proposal_revision_requests revision_request
           JOIN org_evaluation_jobs cycle
             ON cycle.owner_user_id IS revision_request.owner_user_id
            AND cycle.status = 'qualified' AND cycle.budget_root_id IS NULL
            AND json_extract(cycle.input_json, '$.context.revisionRequest.id') = revision_request.id
           JOIN agent_org_proposals replacement
             ON replacement.audit_run_id = cycle.id
            AND replacement.owner_user_id IS revision_request.owner_user_id
            AND replacement.target_ref = revision_request.target_ref
            AND EXISTS (
              SELECT 1
                FROM org_evaluation_jobs child
                JOIN org_evaluation_candidates final
                  ON final.id = child.final_candidate_id
                 AND final.job_id = child.id
                 AND final.role = 'final'
               WHERE child.budget_root_id = cycle.id
                 AND child.status = 'qualified'
                 AND child.owner_user_id IS revision_request.owner_user_id
                 AND child.target_ref = revision_request.target_ref
                 AND child.qualified_proposal_id = replacement.id
                 AND final.kind = replacement.kind
                 AND final.target_ref = replacement.target_ref
                 AND final.change_json = replacement.change_json
                 AND json_valid(replacement.provenance_json)
                 AND json_extract(replacement.provenance_json, '$.source') = 'org-reviewer-evaluated'
                 AND json_extract(replacement.provenance_json, '$.humanReviewRequired') = 1
                 AND json_extract(replacement.provenance_json, '$.evaluation.evaluationId') = child.id
                 AND json_extract(replacement.provenance_json, '$.evaluation.originalHash') = child.original_hash
                 AND json_extract(replacement.provenance_json, '$.evaluation.finalCandidateHash') = final.config_hash
            )
            AND (
              (replacement.kind <> 'tool-install' AND replacement.status = 'proposed')
              OR (
                replacement.kind = 'tool-install'
                AND replacement.status = 'sandbox-vetted'
                AND EXISTS (
                  SELECT 1 FROM tool_safety_reports safety
                   WHERE safety.proposal_id = replacement.id
                     AND safety.verdict IN ('safe', 'conditional')
                )
              )
            )
          WHERE revision_request.id = ? AND revision_request.lease_token = ?
            AND revision_request.dispatch_state = 'leased'
          ORDER BY cycle.created_at DESC, replacement.created_at ASC
          LIMIT 2`,
      ).all(input.requestId, input.leaseId) as OutcomeRow[];
    }
    if (outcomes.length !== 1) return null;
    return this.completeLeaseAsync({ requestId: input.requestId, leaseId: input.leaseId,
      cycleId: outcomes[0].cycle_id, replacementProposalId: outcomes[0].replacement_proposal_id });
  }
}
