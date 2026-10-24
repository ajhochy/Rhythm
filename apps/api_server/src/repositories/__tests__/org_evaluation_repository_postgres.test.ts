import Database from 'better-sqlite3';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../config/env';
import * as database from '../../database/db';
import { SQLITE_ORG_EVALUATION_SCHEMA } from '../../database/org_evaluation_schema';
import { reclaimInterruptedOrgEvaluationReservationsAsync } from '../../services/org_evaluation_reservation_reclaim';
import { OrgEvaluationRepository } from '../org_evaluation_repository';

const HASH = 'a'.repeat(64);
const NOW = new Date('2026-10-23T01:02:00.000Z');
const originalDbClient = env.dbClient;

let db: Database.Database;
let sqliteRepository: OrgEvaluationRepository;

async function createJob(id: string, budgetRootId: string | null = null) {
  return sqliteRepository.createJobAsync({
    id, budgetRootId, sourceAuditRunId: null, ownerUserId: 7,
    maxTokens: 100, validationReserveTokens: 20, originalHash: HASH,
    targetRef: `agent_config:${id}`, targetRevision: 'revision-1', inputJson: '{}',
  });
}

function postgresReclaimClient() {
  const query = vi.fn(async (statement: string, bindings: unknown[] = []) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(statement)) return { rows: [], rowCount: null };
    if (statement.includes('SELECT DISTINCT COALESCE(job.budget_root_id, job.id) AS root_id')) {
      const [reclaimActiveReservations, createdBefore] = bindings as [boolean, string];
      const rows = db.prepare(`SELECT DISTINCT COALESCE(job.budget_root_id, job.id) AS root_id
        FROM org_evaluation_token_reservations AS reservation
        JOIN org_evaluation_jobs AS job ON job.id=reservation.job_id
        WHERE reservation.status='reserved'`).all() as Array<Record<string, unknown>>;
      return { rows: rows.filter((row) => {
        const reservations = db.prepare(`SELECT reservation.created_at,job.status
          FROM org_evaluation_token_reservations AS reservation
          JOIN org_evaluation_jobs AS job ON job.id=reservation.job_id
          WHERE reservation.status='reserved' AND COALESCE(job.budget_root_id,job.id)=?`).all(row.root_id) as Array<Record<string, unknown>>;
        return reservations.some((reservation) => reclaimActiveReservations
          || String(reservation.created_at) <= createdBefore
          || !['planning', 'exploring', 'validating'].includes(String(reservation.status)));
      }), rowCount: rows.length };
    }
    if (statement.includes('SELECT * FROM org_evaluation_jobs WHERE id=$1 FOR UPDATE')) {
      const row = db.prepare('SELECT * FROM org_evaluation_jobs WHERE id=?').get(bindings[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (statement.includes('UPDATE org_evaluation_token_reservations AS reservation')) {
      const [settledAt, rootId, reclaimActiveReservations, createdBefore] = bindings as [string, string, boolean, string];
      const rows = db.prepare(`SELECT reservation.job_id,reservation.reservation_key,reservation.created_at,job.status
        FROM org_evaluation_token_reservations AS reservation
        JOIN org_evaluation_jobs AS job ON job.id=reservation.job_id
        WHERE reservation.status='reserved' AND (job.id=? OR job.budget_root_id=?)`).all(rootId, rootId) as Array<Record<string, unknown>>;
      const reclaimed = rows.filter((reservation) => reclaimActiveReservations
        || String(reservation.created_at) <= createdBefore
        || !['planning', 'exploring', 'validating'].includes(String(reservation.status)));
      for (const reservation of reclaimed) db.prepare(`UPDATE org_evaluation_token_reservations
        SET status='unknown', actual_tokens=NULL, settled_at=? WHERE job_id=? AND reservation_key=?`)
        .run(settledAt, reservation.job_id, reservation.reservation_key);
      return { rows: reclaimed.map((reservation) => ({ job_id: reservation.job_id })), rowCount: reclaimed.length };
    }
    if (statement.includes("SET status='inconclusive'")) {
      const [failureReason, updatedAt, rootId] = bindings as [string, string, string];
      const rows = db.prepare('SELECT id,budget_root_id,status FROM org_evaluation_jobs').all() as Array<Record<string, unknown>>;
      const closed = rows.filter((row) => row.id === rootId || (row.budget_root_id === rootId
        && ['planning', 'exploring', 'validating'].includes(String(row.status))));
      for (const row of closed) db.prepare(`UPDATE org_evaluation_jobs
        SET status='inconclusive', failure_reason=?, revision=revision+1, updated_at=? WHERE id=?`)
        .run(failureReason, updatedAt, row.id);
      return { rows: [], rowCount: closed.length };
    }
    throw new Error(`Unexpected Postgres reclaim query: ${statement}`);
  });
  return { query, client: { query, release: vi.fn() } };
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  sqliteRepository = new OrgEvaluationRepository(db);
});

afterEach(() => {
  env.dbClient = originalDbClient;
  vi.restoreAllMocks();
  db.close();
});

describe('org evaluation reservation reclaim Postgres branch', () => {
  // Bug: the PostgreSQL startup path could leave an interrupted provider reservation active forever.
  it('durably holds the reservation and closes its root through the locked Postgres transaction', async () => {
    await createJob('root');
    await createJob('child', 'root');
    await sqliteRepository.updateJobAsync('root', 0, { status: 'exploring' });
    await sqliteRepository.updateJobAsync('child', 0, { status: 'exploring' });
    await sqliteRepository.reserveTokensAsync({ jobId: 'child', reservationKey: 'interrupted-call',
      stage: 'candidate-probe', maxTokens: 17 });
    db.prepare(`UPDATE org_evaluation_token_reservations SET created_at=?
      WHERE job_id='child' AND reservation_key='interrupted-call'`).run('2026-10-23T01:00:00.000Z');

    const fake = postgresReclaimClient();
    env.dbClient = 'postgres';
    vi.spyOn(database, 'getPostgresPool').mockReturnValue({
      connect: async () => fake.client,
    } as unknown as Pool);
    const postgresRepository = new OrgEvaluationRepository();

    await expect(reclaimInterruptedOrgEvaluationReservationsAsync({ repository: postgresRepository, now: () => NOW }))
      .resolves.toEqual({ reclaimedReservations: 1, closedBudgetRootIds: ['root'] });
    expect(db.prepare(`SELECT status,actual_tokens,settled_at FROM org_evaluation_token_reservations
      WHERE job_id='child' AND reservation_key='interrupted-call'`).get()).toEqual({
      status: 'unknown', actual_tokens: null, settled_at: NOW.toISOString(),
    });
    expect(db.prepare('SELECT status,failure_reason FROM org_evaluation_jobs WHERE id=?').get('root'))
      .toEqual({ status: 'inconclusive', failure_reason: 'Provider token usage unavailable' });
    expect(db.prepare('SELECT status FROM org_evaluation_jobs WHERE id=?').get('child')).toEqual({ status: 'inconclusive' });
    expect(await sqliteRepository.getBudgetAsync('root')).toMatchObject({
      settledTokens: 0, outstandingTokens: 17, hasUnknownUsage: true,
    });
    expect(fake.query.mock.calls.map(([statement]) => statement)).toEqual([
      'BEGIN',
      expect.stringContaining('SELECT DISTINCT COALESCE(job.budget_root_id, job.id) AS root_id'),
      'SELECT * FROM org_evaluation_jobs WHERE id=$1 FOR UPDATE',
      expect.stringContaining("SET status='unknown', actual_tokens=NULL, settled_at=$1"),
      expect.stringContaining("SET status='inconclusive'"),
      'COMMIT',
    ]);
  });
});
