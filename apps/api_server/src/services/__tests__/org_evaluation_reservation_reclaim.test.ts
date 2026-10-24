import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLITE_ORG_EVALUATION_SCHEMA } from '../../database/org_evaluation_schema';
import { OrgEvaluationRepository } from '../../repositories/org_evaluation_repository';
import { reclaimInterruptedOrgEvaluationReservationsAsync } from '../org_evaluation_reservation_reclaim';

const HASH = 'a'.repeat(64);
const NOW = new Date('2026-10-23T01:02:00.000Z');

let db: Database.Database;
let repository: OrgEvaluationRepository;
let databasePath: string;
let temporaryDirectory: string;

async function createJob(id: string, budgetRootId: string | null = null) {
  return repository.createJobAsync({
    id, budgetRootId, sourceAuditRunId: null, ownerUserId: 7,
    maxTokens: 100, validationReserveTokens: 20, originalHash: HASH,
    targetRef: `agent_config:${id}`, targetRevision: 'revision-1', inputJson: '{}',
  });
}

beforeEach(() => {
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'rhythm-evaluation-reclaim-'));
  databasePath = join(temporaryDirectory, 'evaluation.sqlite');
  db = new Database(databasePath);
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  repository = new OrgEvaluationRepository(db);
});

afterEach(() => {
  db.close();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

describe('org evaluation interrupted reservation reclaim', () => {
  // Bug: a process restart stranded a durable provider reservation and left its review cycle active forever.
  it('holds expired and restart-orphaned reservations, closes their shared root, and reconciles a late receipt once', async () => {
    await createJob('root');
    await createJob('expired-child', 'root');
    await createJob('orphaned-child', 'root');
    await repository.updateJobAsync('root', 0, { status: 'exploring' });
    await repository.updateJobAsync('expired-child', 0, { status: 'exploring' });
    await repository.updateJobAsync('orphaned-child', 0, { status: 'exploring' });
    await repository.reserveTokensAsync({ jobId: 'expired-child', reservationKey: 'expired-call',
      stage: 'candidate-probe', maxTokens: 20 });
    await repository.reserveTokensAsync({ jobId: 'orphaned-child', reservationKey: 'fresh-call',
      stage: 'candidate-probe', maxTokens: 15 });
    db.prepare(`UPDATE org_evaluation_token_reservations SET created_at=?
      WHERE job_id='expired-child' AND reservation_key='expired-call'`)
      .run('2026-10-23T01:00:00.000Z');
    db.prepare(`UPDATE org_evaluation_token_reservations SET created_at=?
      WHERE job_id='orphaned-child' AND reservation_key='fresh-call'`)
      .run('2026-10-23T01:01:59.999Z');
    db.close();
    db = new Database(databasePath);
    repository = new OrgEvaluationRepository(db);

    await expect(reclaimInterruptedOrgEvaluationReservationsAsync({ repository, now: () => NOW }))
      .resolves.toEqual({ reclaimedReservations: 2, closedBudgetRootIds: ['root'] });
    expect(await repository.getJobAsync('root')).toMatchObject({
      status: 'inconclusive', failureReason: 'Provider token usage unavailable',
    });
    expect(await repository.getJobAsync('expired-child')).toMatchObject({ status: 'inconclusive' });
    expect(await repository.getJobAsync('orphaned-child')).toMatchObject({ status: 'inconclusive' });
    expect(db.prepare(`SELECT status,actual_tokens,settled_at FROM org_evaluation_token_reservations
      ORDER BY job_id`).all()).toEqual([
      { status: 'unknown', actual_tokens: null, settled_at: NOW.toISOString() },
      { status: 'unknown', actual_tokens: null, settled_at: NOW.toISOString() },
    ]);
    expect(await repository.getBudgetAsync('root')).toMatchObject({
      settledTokens: 0, outstandingTokens: 35, hasUnknownUsage: true,
    });

    const lateUsage = { totalTokens: 13, inputTokens: 8, outputTokens: 5, cacheReadTokens: null, reasoningTokens: null };
    await expect(repository.settleTokensAsync({ jobId: 'expired-child', reservationKey: 'expired-call', usage: lateUsage }))
      .resolves.toMatchObject({ status: 'settled', actualTokens: 13 });
    await expect(repository.settleTokensAsync({ jobId: 'expired-child', reservationKey: 'expired-call', usage: lateUsage }))
      .resolves.toMatchObject({ status: 'settled', actualTokens: 13 });
    expect(await repository.getBudgetAsync('root')).toMatchObject({
      settledTokens: 13, outstandingTokens: 15, hasUnknownUsage: true,
    });
    expect(db.prepare(`SELECT COUNT(*) AS count FROM org_evaluation_token_reservations
      WHERE status='reserved'`).get()).toEqual({ count: 0 });
    await expect(reclaimInterruptedOrgEvaluationReservationsAsync({ repository, now: () => NOW }))
      .resolves.toEqual({ reclaimedReservations: 0, closedBudgetRootIds: [] });
  });
});
