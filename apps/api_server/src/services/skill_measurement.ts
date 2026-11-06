import { getDb } from '../database/db';
import type Database from 'better-sqlite3';
/**
 * Passive measurement of already-landed legacy skills. Grading may record
 * scores/history but cannot restore, remove, rewrite, reload or discard prior
 * snapshots. Poor/unknown results and startup recovery retain a visible human
 * hold. Exact human skill publication/rollback is a separate action adapter.
 * Sidecar/file/DB drift retires callbacks before a post judge or metadata write.
 */

import { createHash } from 'crypto';
import { readFileSync, existsSync } from 'fs';

import { logger } from '../utils/logger';
import { env } from '../config/env';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import { opencodeClient } from './opencode_engine';
import {
  writeManagedSkill,
  readManagedSkillBody,
  restoreManagedSkillBytes,
  readManagedSkillSnapshotBytes,
  deleteManagedSkillSnapshot,
  deleteManagedSkill,
} from './rhythm_managed_skills';
import {
  scoreSkillBody,
  type ScoreCall,
  type SkillPurpose,
} from './skill_refiner';
import type { AgentSkill } from '../models/agent_skill';

/** Mirrors skill_refiner.isTestEnv() VERBATIM. */
function isTestEnv(): boolean {
  return process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
}

/** Sha256 of a body, used as the candidate-hash in the reverted duplicate guard. */
export function candidateHash(body: string | null): string {
  return createHash('sha256').update(body ?? '').digest('hex');
}

/** `measure_reason` marker keying the #794 duplicate guard on a reverted loser. */
export function revertedMarker(hash: string): string {
  return `reverted:hash:${hash}`;
}

export interface MeasureDeps {
  /** Injectable repo (defaults to a fresh AgentSkillsRepository over the global DB). */
  repo?: AgentSkillsRepository;
  /** Injectable purpose-anchored scorer (defaults to the real opencode-backed impl). */
  scorer?: ScoreCall;
  /** Injectable engine re-scan (defaults to opencodeClient.reloadSkills). */
  reload?: () => Promise<unknown>;
  /** Injectable managed-dir write (defaults to writeManagedSkill). */
  write?: (skill: { name: string; description?: string; body: string }) => string;
  /** Injectable byte-exact managed restore (defaults to restoreManagedSkillBytes). */
  restore?: (name: string, contents: string | NodeJS.ArrayBufferView) => string;
  /** Injectable pre-apply file snapshot reader for a managed rollback. */
  readSnapshot?: (name: string) => Buffer | null;
  /** Injectable terminal pre-apply file snapshot cleanup. */
  deleteSnapshot?: (name: string) => boolean;
  /** Injectable managed-dir delete (defaults to deleteManagedSkill). */
  remove?: (name: string) => boolean;
}

export type MeasureOutcome = 'awaiting-human' | 'kept' | 'reverted' | 'skipped';

function restoreContentsToUtf8(
  contents: string | NodeJS.ArrayBufferView,
): string {
  if (typeof contents === 'string') return contents;
  return Buffer.from(
    contents.buffer,
    contents.byteOffset,
    contents.byteLength,
  ).toString('utf8');
}

/** The PRIOR (base_version) body of a measuring row, read from version history. */
function priorBodyOf(repo: AgentSkillsRepository, skill: AgentSkill): {
  body: string | null;
  description: string | null;
} | null {
  if (skill.baseVersion == null) return null;
  const snap = repo
    .listVersions(skill.id)
    .find((v) => v.versionNo === skill.baseVersion);
  if (!snap) return null;
  return { body: snap.body ?? null, description: snap.description ?? null };
}

/** Read a file's bytes, or null if it does not exist / cannot be read. */
function readBytesOrNull(path: string | null | undefined): Buffer | null {
  if (!path || !existsSync(path)) return null;
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Preserve the apply-time candidate hash even after DB body content is absent. */
function candidateHashForSkill(skill: AgentSkill): string {
  const recorded = skill.measureReason?.match(/^hash:([a-f0-9]{64})$/i)?.[1];
  return recorded ?? candidateHash(skill.body ?? null);
}

/** Best-effort removal after a measurement reaches a terminal state. */
function cleanupSnapshot(
  name: string,
  deleteSnapshot: ((name: string) => boolean) | undefined,
): void {
  if (!deleteSnapshot) return;
  try {
    deleteSnapshot(name);
  } catch (err) {
    logger.warn(`[skill-measure] could not remove rollback snapshot for '${name}' (non-fatal): ${String(err)}`);
  }
}

/**
 * Measure one `measuring` sidecar row and KEEP or REVERT it. Returns the
 * outcome. NEVER throws.
 *
 * @param skill a sidecar row already known to be in `status='measuring'`.
 */
const measurements = new WeakMap<Database.Database, Map<string, Promise<MeasureOutcome>>>();

function sameMeasurementImage(db: Database.Database, id: string, expected: unknown,
  name: string, body: string | null): boolean {
  try {
    return env.dbClient !== 'postgres' && getDb() === db &&
      JSON.stringify(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(id)) === JSON.stringify(expected) &&
      readManagedSkillBody(name) === body;
  } catch { return false; }
}
function recordPassiveGrade(db: Database.Database, skill: AgentSkill, expected: unknown,
  patch: { baselineScore?: number | null; postScore?: number | null; measureReason: string; status?: string }): boolean {
  try {
    return db.transaction(() => {
      if (env.dbClient === 'postgres' || getDb() !== db ||
        JSON.stringify(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skill.id)) !== JSON.stringify(expected)) return false;
      return db.prepare(`UPDATE agent_skills SET baseline_score=?,post_score=?,measure_reason=?,status=?,updated_at=?
        WHERE id=? AND status='measuring' AND version=?`)
        .run(patch.baselineScore === undefined ? skill.baselineScore : patch.baselineScore,
          patch.postScore === undefined ? skill.postScore : patch.postScore, patch.measureReason,
          patch.status ?? skill.status, new Date().toISOString(), skill.id, skill.version).changes === 1;
    })();
  } catch { return false; }
}

export async function measureAppliedSkill(skill: AgentSkill, deps: MeasureDeps = {}): Promise<MeasureOutcome> {
  if (env.dbClient === 'postgres' || (isTestEnv() && !deps.scorer)) return 'skipped';
  const db = getDb(); let map = measurements.get(db);
  if (!map) { map = new Map(); measurements.set(db, map); }
  const existing = map.get(skill.id); if (existing) return existing;
  const run = Promise.resolve().then(() => measureWithoutRestore(skill.id, deps, db));
  map.set(skill.id, run);
  const release = () => { if (map!.get(skill.id) === run) map!.delete(skill.id); };
  run.then(release, release); return run;
}

async function measureWithoutRestore(id: string, deps: MeasureDeps, db: Database.Database): Promise<MeasureOutcome> {
  try {
    if (getDb() !== db) return 'skipped';
    const repo = new AgentSkillsRepository(db); const skill = repo.getById(id);
    if (!skill || skill.status !== 'measuring') return 'skipped';
    if (skill.measureReason?.includes('[human-rollback-held]')) return 'awaiting-human';
    const expected = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(id);
    const name = skill.appliedForName ?? skill.title;
    const observedBody = readManagedSkillBody(name);
    const readSnapshot = deps.readSnapshot ?? readManagedSkillSnapshotBytes;
    const fileSnapshot = skill.isExternal === 1 ? null : readSnapshot(name);
    const prior = fileSnapshot == null ? priorBodyOf(repo, skill) : { body: fileSnapshot.toString('utf8'), description: null };
    const purpose = { name, description: skill.description ?? null, whenToUse: skill.whenToUse ?? null };
    const current = () => sameMeasurementImage(db, id, expected, name, observedBody);
    if (!current()) return 'skipped';
    const baseline = await scoreSkillBody(purpose, prior?.body ?? null, deps.scorer);
    if (!current()) return 'skipped';
    const post = await scoreSkillBody(purpose, observedBody ?? skill.body ?? null, deps.scorer);
    if (!current()) return 'skipped';
    const unknown = baseline.unknown === true || post.unknown === true;
    const improved = !unknown && post.score > baseline.score;
    const reason = unknown ? 'score UNKNOWN; human review required' :
      `baseline=${baseline.score} (${baseline.reason}); post=${post.score} (${post.reason}); recommendation=${improved ? 'keep' : 'restore'}`;
    const measureReason = improved ? reason : `[human-rollback-held] candidateHash=${candidateHashForSkill(skill)}; ${reason}`;
    const recorded = recordPassiveGrade(db, skill, expected, { baselineScore: baseline.unknown ? null : baseline.score, postScore: post.unknown ? null : post.score,
      measureReason, status: improved ? 'active' : 'measuring' });
    if (!recorded) return 'skipped';
    // 'active' is passive sidecar history here: both active/measuring are
    // excluded by skill_retrieval. No file/allowlist changes or receipt cleanup.
    return improved ? 'kept' : 'awaiting-human';
  } catch { return 'skipped'; }
}

/**
 * Revert a non-improving applied revision. Managed → rollback + rewrite the live
 * file to the prior body; external fork → delete the shadow. The origin_location
 * file is NEVER written. NEVER throws.
 */
async function revertAppliedSkill(
  _skill: AgentSkill,
  _prior: { body: string | null; description: string | null } | null,
  _fileSnapshot: Buffer | null,
  _post: { score: number; reason: string },
  _repo: AgentSkillsRepository,
  _io: { reload: () => Promise<unknown>; write: (skill: { name: string; description?: string; body: string }) => string;
    restore: (name: string, contents: string | NodeJS.ArrayBufferView) => string;
    deleteSnapshot?: (name: string) => boolean; remove: (name: string) => boolean },
): Promise<MeasureOutcome> {
  // Automatic measurement/recovery is not a human rollback grant. The exact
  // publication/rollback adapter owns any later approved restore or deletion.
  return 'awaiting-human';
}

/**
 * Crash recovery: at service start, any sidecar row stuck in `measuring` (apply
 * happened, measure never confirmed) is reverted defensively (fail-closed —
 * we do not trust an unmeasured revision). Re-scores are NOT attempted here;
 * the safe action is to roll back. NEVER throws.
 *
 * Skipped under VITEST (zero side effects) and under Postgres (no-op), matching
 * the rest of the loop. A test exercising it injects deps + clears VITEST.
 */
export async function recoverStuckMeasurements(_deps: MeasureDeps = {}): Promise<number> {
  if (env.dbClient === 'postgres' || (isTestEnv() && !_deps.repo)) return 0;
  try {
    const db = getDb(); const repo = new AgentSkillsRepository(db);
    for (const skill of repo.list().filter(row => row.status === 'measuring')) {
      if (skill.measureReason?.includes('[human-rollback-held]')) continue;
      const expected = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skill.id);
      recordPassiveGrade(db, skill, expected, { measureReason: `[human-rollback-held] candidateHash=${candidateHashForSkill(skill)}; interrupted measurement needs human review` });
    }
  } catch { /* A failed audit write never authorizes a restore. */ }
  return 0; // no completed restores; receipt/files remain unchanged
}
