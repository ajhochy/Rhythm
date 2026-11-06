import { createHash } from 'node:crypto';
import { captureGeneratedSkillReview } from './generated_skill_review';
import { getDb } from '../database/db';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
/**
 * Bounded scoring/generation for owned human review, composed after the frozen
 * proposal-only producer. Legacy draft files remain byte-identical. A deadline
 * or retired generation cannot commit a late result or launch a post judge.
 * Timed-out provider work stays fenced until actual settlement; durable owned
 * review outcomes prevent identical automatic retries across module restart.
 */

import { logger } from '../utils/logger';
import { env } from '../config/env';
import {
  listDraftSkillNames,
  listDisabledSkillNames,
  readDraftSkill,
  readDisabledSkill,
} from './rhythm_managed_skills';
import { countSkillToolUses } from './skill_usage_tracker';
import {
  scoreSkillBody,
  queueSkillReviewCandidate,
  recordSkillReviewScore,
  rewriteSkillBody,
  isSkillRefinementEnabled,
  KEEP_SCORE_BAR,
  type ScoreCall,
  type RewriteCall,
  type SkillPurpose,
} from './skill_refiner';
import { classifyProposalRisk } from './org_risk_classifier';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { opencodeClient } from './opencode_engine';

function isTestEnv(): boolean {
  return process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
}

/**
 * ponytail: issue text says "track... for 2-3 real uses" — picked the upper
 * bound (more evidence before judging). Default 3; production is unchanged.
 *
 * The `RHYTHM_HARVEST_EVAL_THRESHOLD` override exists SOLELY for the #959 live
 * gate: set it to 0 so ONE completing turn evaluates every draft (a count of 0
 * is never `< 0`), removing the gate's dependence on a weak model choosing to
 * invoke specific skills. Resolved per-call so the launch env applies without a
 * module-load race; non-numeric/negative falls back to 3.
 */
function evalThreshold(): number {
  const raw = process.env.RHYTHM_HARVEST_EVAL_THRESHOLD;
  if (raw === undefined) return 3;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

function harvestJudgeTimeoutMs(): number {
  const raw = process.env.RHYTHM_HARVEST_JUDGE_TIMEOUT_MS;
  if (raw === undefined) return 60_000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
}

// ── #1109 — idle sweep (replaces the per-turn call sites) ──────────────────
// evaluateHarvestedDrafts() used to fire after EVERY completed turn
// (opencode_stream_bridge.ts / agent_runner.ts), fanning out further because
// Unit 3's scorer loop + Unit 5's rewrite sweep can each launch their own
// self_improvement session per draft. `scheduleIdleEvaluation` replaces those
// direct per-turn calls: many turns completing in quick succession coalesce
// into ONE evaluation pass after the loop has been idle for the debounce
// window, instead of one sweep per turn.

/**
 * Idle-debounce window before a coalesced sweep fires. Default 60s; override
 * via RHYTHM_HARVEST_EVAL_IDLE_MS (ms) for tests/tuning — same parsing style
 * as evalThreshold()/harvestJudgeTimeoutMs() above.
 */
function idleEvalDebounceMs(): number {
  const raw = process.env.RHYTHM_HARVEST_EVAL_IDLE_MS;
  if (raw === undefined) return 60_000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 60_000;
}

let _idleEvalTimer: ReturnType<typeof setTimeout> | null = null;
let _idleEvalInFlight: Promise<unknown> | null = null;
let _idleEvalFollowupRequested = false;
let _idleEvalFollowupRunFn: (() => Promise<unknown>) | null = null;
let _idleEvalGeneration = 0;

function armIdleEvaluationTimer(runFn: () => Promise<unknown>, generation: number): void {
  const timer = setTimeout(() => {
    if (generation !== _idleEvalGeneration || _idleEvalTimer !== timer) return;
    _idleEvalTimer = null;

    // Defer invocation into the promise chain so both synchronous throws and
    // asynchronous rejections follow the same non-fatal cleanup path.
    const run = Promise.resolve().then(runFn);
    _idleEvalInFlight = run;
    run.then(
      () => settleIdleEvaluation(run, generation),
      (err) => {
        logger.warn(`[harvest-eval] scheduled evaluation failed (non-fatal): ${String(err)}`);
        settleIdleEvaluation(run, generation);
      },
    );
  }, idleEvalDebounceMs());
  // Don't hold the process open for this alone (mirrors other background
  // timers in this codebase, e.g. agent_runner.ts's deadline races).
  timer.unref?.();
  _idleEvalTimer = timer;
}

function settleIdleEvaluation(run: Promise<unknown>, generation: number): void {
  if (generation !== _idleEvalGeneration || _idleEvalInFlight !== run) return;
  _idleEvalInFlight = null;

  if (!_idleEvalFollowupRequested) return;
  const followupRunFn = _idleEvalFollowupRunFn ?? evaluateHarvestedDrafts;
  _idleEvalFollowupRequested = false;
  _idleEvalFollowupRunFn = null;
  armIdleEvaluationTimer(followupRunFn, generation);
}

/**
 * Fire-and-forget scheduling replacement for the old per-turn
 * `evaluateHarvestedDrafts()` call. If a sweep is already pending, this is a
 * no-op — the pending sweep will run once the idle window elapses regardless
 * of how many more turns complete before then, so a burst of turns collapses
 * into exactly one evaluation pass. A completion observed while a sweep is
 * running requests one coalesced follow-up after that sweep settles and a new
 * idle window elapses. Never throws; the eventual sweep's own rejection is
 * caught here (mirrors evaluateHarvestedDrafts's own posture, and the old call
 * sites' `.catch(...)` handling this same way).
 *
 * `runFn` is an injectable seam for tests (defaults to the real
 * {@link evaluateHarvestedDrafts}) — production callers (agent_runner.ts,
 * opencode_stream_bridge.ts) call this with no arguments.
 */
export function scheduleIdleEvaluation(
  runFn: () => Promise<unknown> = evaluateHarvestedDrafts,
): void {
  if (_idleEvalTimer) return; // already pending — coalesce
  if (_idleEvalInFlight) {
    _idleEvalFollowupRequested = true;
    _idleEvalFollowupRunFn ??= runFn;
    return;
  }
  armIdleEvaluationTimer(runFn, _idleEvalGeneration);
}

/** Test-only: cancel any pending idle-evaluation timer + reset state. */
export function _resetIdleEvaluationForTests(): void {
  retireReviewLease(activeHarvestLease);
  _idleEvalGeneration++;
  if (_idleEvalTimer) clearTimeout(_idleEvalTimer);
  _idleEvalTimer = null;
  _idleEvalInFlight = null;
  _idleEvalFollowupRequested = false;
  _idleEvalFollowupRunFn = null;
  _evaluationGeneration++;
  _evaluationInFlight = null;
}

type ReviewLease = { generation: number; ownerUserId?: number; database: ReturnType<typeof getDb>; retired: boolean; attemptKey?: string; onRetire?: () => void };
type BoundedReview<T> = { status: 'complete'; value: T } | { status: 'timed-out' | 'retired' | 'busy' | 'unknown' };
let activeHarvestLease: ReviewLease | null = null;
let outstandingHarvestJudge: Promise<unknown> | null = null;
const retiredHarvestAttempts = new Set<string>();
function reviewContextCurrent(lease: ReviewLease): boolean {
  try { return lease.generation === _evaluationGeneration && env.dbClient !== 'postgres' && getDb() === lease.database; }
  catch { return false; }
}
function retireReviewLease(lease: ReviewLease | null): void {
  if (!lease) return; if (lease.attemptKey) retiredHarvestAttempts.add(lease.attemptKey); lease.retired = true; lease.onRetire?.(); lease.onRetire = undefined;
}
/** A deadline retires all continuation callbacks but does not pretend to cancel
 * an already running provider. Keep its fence until actual settlement so no
 * second model call overlaps it merely because the outer promise timed out. */
async function withHarvestJudgeTimeout<T>(label: string, timeoutMs: number, key: string,
  lease: ReviewLease, run: () => Promise<T>): Promise<BoundedReview<T>> {
  if (!reviewContextCurrent(lease) || lease.retired || retiredHarvestAttempts.has(key)) return { status: 'retired' };
  if (outstandingHarvestJudge) return { status: 'busy' };
  lease.attemptKey = key;
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647 ? timeoutMs : 60000;
  return new Promise<BoundedReview<T>>(resolve => {
    let done = false; let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: BoundedReview<T>) => {
      if (done) return; done = true; if (timer) clearTimeout(timer); lease.onRetire = undefined; resolve(result);
    };
    lease.onRetire = () => finish({ status: 'retired' });
    const work = Promise.resolve().then(() => {
      if (!reviewContextCurrent(lease) || lease.retired) throw new Error('review-retired');
      return run();
    });
    outstandingHarvestJudge = work;
    const release = () => { if (outstandingHarvestJudge === work) outstandingHarvestJudge = null; };
    work.then(value => {
      release(); if (!reviewContextCurrent(lease) || lease.retired) finish({ status: 'retired' });
      else finish({ status: 'complete', value });
    }, () => {
      release(); if (!reviewContextCurrent(lease) || lease.retired) finish({ status: 'retired' });
      else { retiredHarvestAttempts.add(key); lease.retired = true; finish({ status: 'unknown' }); }
    });
    timer = setTimeout(() => {
      if (!reviewContextCurrent(lease)) { retireReviewLease(lease); return; }
      retiredHarvestAttempts.add(key); lease.retired = true;
      logger.warn(`[harvest-eval] ${label} deadline reached; human review retained`);
      finish({ status: 'timed-out' });
    }, deadlineMs);
    timer.unref?.();
  });
}
function reviewAttemptKey(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function sourceOwner(sessionId: string | undefined): number | null {
  if (!sessionId) return null;
  const owner = new AgentSessionsRepository().findById(sessionId)?.ownerUserId;
  return owner != null && Number.isSafeInteger(owner) && owner > 0 ? owner : null;
}
/** Any durable result for identical input (including rejected/retired review)
 * prevents automatic retry after process restart. It never grants application. */
function reviewAttemptRecorded(lease: ReviewLease, owner: number, key: string): boolean {
  if (!reviewContextCurrent(lease)) return true;
  const rows = lease.database.prepare('SELECT provenance_json FROM agent_org_proposals WHERE owner_user_id=?').all(owner) as Array<{ provenance_json: string | null }>;
  return rows.some(row => { try { return row.provenance_json && JSON.parse(row.provenance_json).review?.attemptKey === key; } catch { return false; } });
}
function legacyReviewImageCurrent(lease: ReviewLease, name: string, draft: NonNullable<ReturnType<typeof readDraftSkill>>, owner: number): boolean {
  return reviewContextCurrent(lease) && sourceOwner(draft.frontmatter.sourceSession) === owner &&
    JSON.stringify(readDraftSkill(name)) === JSON.stringify(draft);
}
async function queueLegacyReview(lease: ReviewLease, name: string, draft: NonNullable<ReturnType<typeof readDraftSkill>>,
  owner: number, review: Record<string, unknown>, body = draft.body): Promise<boolean> {
  if (!legacyReviewImageCurrent(lease, name, draft, owner)) return false;
  const queued = await queueSkillReviewCandidate({ name, priorBody: draft.body, body,
    sourceSessionId: draft.frontmatter.sourceSession!, source: 'bounded-harvest-review',
    description: draft.frontmatter.description, review });
  return !!queued;
}
function failureReview(key: string, stage: string, status: string, now: () => string): Record<string, unknown> {
  return { kind: 'harvest-review', attemptKey: key, stage, status, score: null,
    reason: status === 'timed-out' ? 'Assessment deadline exceeded' : 'Assessment did not produce usable evidence',
    recommendation: 'human-review-required', evaluatedAt: now() };
}

/** One evidence-only retry of the original unknown legacy assessment. The
 * original key stays durable forever; a spent ordinal is never a queued job. */
async function retryUnknownHarvestReview(lease: ReviewLease, owner: number, name: string,
  draft: NonNullable<ReturnType<typeof readDraftSkill>>, originalKey: string,
  deps: EvaluateDeps, now: () => string): Promise<'none' | 'complete' | 'unknown' | 'retired' | 'busy'> {
  if (!reviewContextCurrent(lease) || lease.retired) return 'retired';
  if (outstandingHarvestJudge) return 'busy';
  const db = lease.database;
  const rows = db.prepare('SELECT * FROM agent_org_proposals WHERE owner_user_id=?').all(owner) as Array<Record<string, unknown>>;
  const matching = rows.filter(row => { try { return JSON.parse(String(row.provenance_json)).review?.attemptKey === originalKey; } catch { return false; } });
  if (matching.length !== 1) return 'none';
  let expected = matching[0];
  try {
    const provenance = JSON.parse(String(expected.provenance_json));
    const initial = provenance.review;
    const change = JSON.parse(String(expected.change_json));
    const marker = change.generatedSkillReview;
    if (expected.status !== 'proposed' || expected.kind !== 'refine-skill' || expected.before_snapshot_json !== null ||
        expected.decided_by_user_id !== null || !Number.isSafeInteger(expected.revision) || Number(expected.revision) < 0 ||
        expected.target_ref !== `skill:${name}` || provenance.source !== 'automatic-skill-review' ||
        provenance.humanReviewRequired !== true || provenance.generatedBy !== 'bounded-harvest-review' ||
        provenance.sourceSessionId !== draft.frontmatter.sourceSession || initial?.stage !== 'legacy-score' ||
        initial.status !== 'unknown' || initial.retryEligible !== true || initial.score !== null || initial.retry !== undefined ||
        change.skillName !== name || change.priorBody !== draft.body || change.revisedBody !== draft.body ||
        change.description !== (draft.frontmatter.description ?? null) || !marker ||
        Object.keys(marker).sort().join(',') !== 'expectedPriorBody,intent,version' || marker.version !== 1 ||
        marker.intent !== 'refine' || marker.expectedPriorBody !== draft.body) return 'none';
    const key = reviewAttemptKey({ originalAttemptKey: originalKey, ordinal: 1 });
    if (retiredHarvestAttempts.has(key)) return 'none';
    const sourceId = draft.frontmatter.sourceSession!;
    const source = db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(sourceId);
    const capture = () => captureGeneratedSkillReview({ intent: 'promote-legacy', skillName: name,
      sourceSessionId: sourceId, sourceOwnerUserId: owner, body: draft.body, description: draft.frontmatter.description });
    const material = JSON.stringify(capture());
    const assertCurrent = () => {
      if (!reviewContextCurrent(lease) || !legacyReviewImageCurrent(lease, name, draft, owner) ||
          JSON.stringify(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(expected.id)) !== JSON.stringify(expected) ||
          JSON.stringify(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(sourceId)) !== JSON.stringify(source) ||
          JSON.stringify(capture()) !== material) throw new Error('assessment-retry-context-retired');
    };
    const update = (review: Record<string, unknown>) => db.transaction(() => {
      assertCurrent();
      const timestamp = now(), next = JSON.stringify({ ...provenance, review });
      const result = db.prepare(`UPDATE agent_org_proposals SET provenance_json=?,revision=revision+1,updated_at=?
        WHERE id=? AND owner_user_id=? AND status='proposed' AND revision=? AND provenance_json IS ?`)
        .run(next, timestamp, expected.id, owner, expected.revision, expected.provenance_json);
      if (result.changes !== 1) throw new Error('assessment-retry-cas');
      const previous = expected;
      expected = { ...expected, provenance_json: next, revision: Number(expected.revision) + 1, updated_at: timestamp };
      try { assertCurrent(); } catch (error) { expected = previous; throw error; }
    }).immediate();
    const rawDeadline = deps.judgeTimeoutMs ?? harvestJudgeTimeoutMs();
    const deadlineMs = Number.isFinite(rawDeadline) && rawDeadline > 0 && rawDeadline <= 2147483647 ? rawDeadline : 60000;
    const retry = { ordinal: 1, attemptKey: key, status: 'reserved', deadlineAt: new Date(Date.now() + deadlineMs).toISOString() };
    // No await occurs between availability, exact reservation and acquisition of
    // the existing single-work fence. Restart never resumes a reserved slot.
    update({ ...initial, retry });
    const remainingMs = Date.parse(retry.deadlineAt) - Date.now();
    if (remainingMs <= 0) { retiredHarvestAttempts.add(key); return 'retired'; }
    const judged = await withHarvestJudgeTimeout('legacy assessment retry', remainingMs, key, lease, () => {
      assertCurrent();
      if (Date.now() >= Date.parse(retry.deadlineAt)) throw new Error('assessment-retry-deadline-before-dispatch');
      return scoreSkillBody({ name, description: draft.frontmatter.description ?? null }, draft.body, deps.scorer, owner);
    });
    retiredHarvestAttempts.add(key);
    if (judged.status === 'retired' || judged.status === 'busy') return judged.status;
    assertCurrent();
    const known = judged.status === 'complete' && !judged.value.unknown &&
      Number.isFinite(judged.value.score) && judged.value.score >= 0 && judged.value.score <= 100 ? judged.value : null;
    const status = known ? 'complete' : judged.status === 'complete' ? 'unknown' : judged.status;
    update({ ...initial, initialOutcome: initial, status, score: known?.score ?? null,
      reason: known?.reason ?? 'Assessment retry did not produce usable evidence', evaluatedAt: now(),
      recommendation: known ? known.score >= KEEP_SCORE_BAR ? 'review-promotion' : 'review-rewrite-or-disable' : 'human-review-required',
      retry: { ...retry, status } });
    return known ? 'complete' : 'unknown';
  } catch {
    // Preserve any spent reservation and independent source/target edit. This
    // path owns only evidence, never a target restore or a new retry grant.
    retireReviewLease(lease); return 'retired';
  }
}

/** Reuses skill_refiner.ts's OWN rubric bands (buildScoreSystemPrompt) verbatim
 *  as the keep/disable tier boundaries — no separately-invented bar.
 *  KEEP_SCORE_BAR now lives in skill_refiner.ts (the rubric's owner) so the
 *  external-adoption floor shares the exact same number. */
const DISABLE_SCORE_BAR = 20;

/** Issue's own worked example, implemented literally. */
const BAD_STREAK_LEN = 3;
const BAD_WINDOW_LEN = 10;
const BAD_WINDOW_TRIP = 5;

export type HarvestStatus = 'active' | 'disabled' | 'rewrite-needed';
const BAD_OUTCOMES = new Set<HarvestStatus>(['disabled', 'rewrite-needed']);

export interface EvaluateDeps {
  /** Explicit owner context for a private quarantined body evaluation. */
  ownerUserId?: number;
  /** Injectable judge (defaults to the real opencode-backed impl). Tests inject a fake to lift the isTestEnv guard. */
  scorer?: ScoreCall;
  /**
   * #969 — injectable rewrite-candidate generator for the rewrite-needed
   * sweep (defaults to the real opencode-backed impl). Gated INDEPENDENTLY of
   * `scorer` under isTestEnv (see rewriteFlaggedDrafts) so existing tests that
   * inject only `scorer` never trigger a real rewrite LLM call.
   */
  rewriter?: RewriteCall;
  /** Injectable usage counter (defaults to countSkillToolUses). */
  countUses?: () => Map<string, number> | Promise<Map<string, number>>;
  /** Injectable engine re-scan (defaults to opencodeClient.reloadSkills). */
  reload?: () => Promise<unknown>;
  /** Injectable proposals repo (defaults to a fresh AgentOrgProposalsRepository). */
  proposalsRepo?: AgentOrgProposalsRepository;
  /** Injectable agent-configs repo, for the #959 dependency guard (defaults to a fresh AgentConfigsRepository). */
  agentConfigsRepo?: AgentConfigsRepository;
  /** Injectable clock, for deterministic tests. */
  now?: () => string;
  /** Per-judge-call timeout in ms. Defaults to RHYTHM_HARVEST_JUDGE_TIMEOUT_MS or 60000. */
  judgeTimeoutMs?: number;
}

export interface EvaluateSummary {
  evaluated: number;
  kept: number;
  disabled: number;
  rewriteNeeded: number;
  /**
   * 2026-07-11 incident — drafts whose score could NOT be read this pass. These are NOT
   * evaluated, NOT counted in kept/disabled/rewriteNeeded, and were left
   * byte-for-byte untouched for a later pass to retry.
   */
  scoreUnknown: number;
  /** #969 — rewrite-needed drafts given a candidate-rewrite attempt this pass. */
  rewriteAttempted: number;
  /** #969 — of those attempts, how many measurably improved and moved to active. */
  rewritten: number;
  harvesterSignalCreated: boolean;
}

const EMPTY_SUMMARY: EvaluateSummary = {
  evaluated: 0,
  kept: 0,
  disabled: 0,
  rewriteNeeded: 0,
  scoreUnknown: 0,
  rewriteAttempted: 0,
  rewritten: 0,
  harvesterSignalCreated: false,
};

interface HarvestOutcomeRecord {
  ownerUserId: number;
  sourceSessionId: string;
  name: string;
  outcome: HarvestStatus;
  evaluatedAt: string;
}

/** Parse an `allowed_skills_json` string into a plain string array. Mirrors the
 *  same local parse the org-optimizer audit uses — null/malformed/non-array
 *  input all degrade to []. */
function parseAllowedSkillNames(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * #959 — every skill name referenced by ANY agent_configs row's allowlist
 * (enabled or not — a disabled profile can be re-enabled later, so its
 * allowlist still counts). Built once per evaluation pass. Never throws: a
 * repo read failure logs and degrades to "no known dependents", i.e. the
 * pre-#959 disable behavior, since this is a rare/catastrophic DB failure
 * mode the rest of the evaluator can't work around either.
 */
function collectDependedOnSkillNames(repo: AgentConfigsRepository): Set<string> {
  try {
    const names = new Set<string>();
    for (const config of repo.list()) {
      for (const name of parseAllowedSkillNames(config.allowedSkillsJson)) names.add(name);
    }
    return names;
  } catch (err) {
    logger.warn(`[harvest-eval] could not read agent_configs for the dependency guard (non-fatal): ${String(err)}`);
    return new Set();
  }
}

/** Latest scored harvested review per owned skill. Evidence comes from the
 * durable human queue because automatic judging may no longer mutate the live
 * draft's status/frontmatter merely to record an evaluation outcome. */
function collectRecentHarvestOutcomes(db: ReturnType<typeof getDb>, ownerUserId?: number): HarvestOutcomeRecord[] {
  if (ownerUserId !== undefined && (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0)) return [];
  const rows = db.prepare('SELECT owner_user_id,target_ref,provenance_json FROM agent_org_proposals WHERE owner_user_id IS NOT NULL AND provenance_json IS NOT NULL').all() as
    Array<{ owner_user_id: number; target_ref: string | null; provenance_json: string }>;
  const latest = new Map<string, HarvestOutcomeRecord>();
  for (const row of rows) {
    if (ownerUserId !== undefined && row.owner_user_id !== ownerUserId || !Number.isSafeInteger(row.owner_user_id) || row.owner_user_id <= 0 || !row.target_ref?.startsWith('skill:')) continue;
    try {
      const provenance = JSON.parse(row.provenance_json), review = provenance?.review;
      if (provenance?.source !== 'automatic-skill-review' || provenance.generatedBy !== 'bounded-harvest-review' ||
          provenance.humanReviewRequired !== true || typeof provenance.sourceSessionId !== 'string' ||
          sourceOwner(provenance.sourceSessionId) !== row.owner_user_id ||
          !review || !['legacy-draft-review', 'harvest-review'].includes(review.kind) ||
          !['complete', 'not-improved'].includes(review.status) || typeof review.score !== 'number' ||
          !Number.isFinite(review.score) || review.score < 0 || review.score > 100 ||
          typeof review.evaluatedAt !== 'string' || !Number.isFinite(Date.parse(review.evaluatedAt))) continue;
      const name = row.target_ref.slice('skill:'.length); if (!name) continue;
      const outcome: HarvestStatus = review.score >= KEEP_SCORE_BAR ? 'active' : review.score < DISABLE_SCORE_BAR ? 'disabled' : 'rewrite-needed';
      const record = { ownerUserId: row.owner_user_id, sourceSessionId: provenance.sourceSessionId,
        name, outcome, evaluatedAt: review.evaluatedAt };
      const key = `${row.owner_user_id}\0${name}`, previous = latest.get(key);
      if (!previous || Date.parse(record.evaluatedAt) > Date.parse(previous.evaluatedAt)) latest.set(key, record);
    } catch { /* Unreadable/unknown evidence is not a bad-quality outcome. */ }
  }
  return [...latest.values()].sort((a,b) => Date.parse(b.evaluatedAt) - Date.parse(a.evaluatedAt) || a.name.localeCompare(b.name));
}

/**
 * Unit 4 — trip a harvester-quality signal when the recent evaluated history
 * matches the issue's own bad-rate example. Returns true iff a proposal was
 * (newly or previously) recorded for this exact tripping window. NEVER throws.
 */
async function maybeSignalHarvesterQuality(lease: ReviewLease, ownerUserId: number | undefined, repoOverride?: AgentOrgProposalsRepository): Promise<boolean> {
  try {
    if (!reviewContextCurrent(lease) || lease.retired) return false;
    const db = lease.database, history = collectRecentHarvestOutcomes(db, ownerUserId);
    const owners = [...new Set(history.map(record => record.ownerUserId))];
    const repo = repoOverride ?? new AgentOrgProposalsRepository();
    let signalled = false;
    for (const ownerUserId of owners) {
      if (!reviewContextCurrent(lease) || lease.retired) return false;
      const owned = history.filter(record => record.ownerUserId === ownerUserId);
      const last3 = owned.slice(0, BAD_STREAK_LEN), last10 = owned.slice(0, BAD_WINDOW_LEN);
      const streakTrip = last3.length === BAD_STREAK_LEN && last3.every(record => BAD_OUTCOMES.has(record.outcome));
      const windowTrip = last10.filter(record => BAD_OUTCOMES.has(record.outcome)).length >= BAD_WINDOW_TRIP;
      if (!streakTrip && !windowTrip) continue;
      const window = windowTrip ? last10 : last3;
      if (window.some(record => sourceOwner(record.sourceSessionId) !== ownerUserId)) continue;
      const badNames = [...new Set(window.filter(record => BAD_OUTCOMES.has(record.outcome)).map(record => record.name))].sort();
      if (!badNames.length) continue;
      repo.createHarvesterQualityDiagnostic({ ownerUserId, sourceSessionIds: [...new Set(window.map(record => record.sourceSessionId))],
        rationale: `${badNames.length} of the last ${window.length} scored harvested reviews recommended rewriting or disabling: ${badNames.join(', ')}. Review the harvester; no live skill was changed.`,
        signalRef: JSON.stringify({ badNames, streakTrip, windowTrip }), dedupKey: `harvester-quality:${ownerUserId}:${badNames.join(',')}`,
      }, () => {
        if (!reviewContextCurrent(lease) || lease.retired) throw new Error('Harvester diagnostic lease retired');
      });
      signalled = true;
    }
    return signalled;
  } catch (err) {
    logger.warn(`[harvest-eval] harvester-quality signal FAILED (non-fatal): ${String(err)}`);
    return false;
  }
}

/**
 * #969 (Unit 5) — give every LIVE `rewrite-needed` draft ONE candidate-rewrite
 * attempt, ever, unless its own evaluatedAt moves past the last attempt (see
 * module docstring). NEVER throws — each draft's attempt is individually
 * guarded so one bad draft can't block the rest.
 *
 * isTestEnv() gate is INDEPENDENT of evaluateHarvestedDrafts's own `scorer`
 * guard: many existing tests inject `deps.scorer` (to exercise Unit 3) without
 * ever intending to exercise this sweep, so this function must not fire a
 * real rewriter call just because a scorer happened to be injected upstream.
 * A test that wants this branch injects `deps.rewriter` AND clears
 * VITEST/NODE_ENV, same discipline as `refineExistingSkill`'s judge guard.
 */
async function rewriteFlaggedDrafts(deps: EvaluateDeps, now: () => string,
  lease: ReviewLease): Promise<{ rewriteAttempted: number; rewritten: number }> {
  const result = { rewriteAttempted: 0, rewritten: 0 };
  if ((isTestEnv() && !deps.rewriter) || !isSkillRefinementEnabled()) return result;
  for (const name of listDraftSkillNames()) {
    if (!reviewContextCurrent(lease) || lease.retired) break;
    const draft = readDraftSkill(name);
    if (!draft || draft.frontmatter.status !== 'rewrite-needed') continue;
    const owner = sourceOwner(draft.frontmatter.sourceSession);
    if (owner === null || deps.ownerUserId !== undefined && owner !== deps.ownerUserId) continue;
    const key = reviewAttemptKey({ owner, source: draft.frontmatter.sourceSession, name, draft, stage: 'rewrite' });
    if (reviewAttemptRecorded(lease, owner, key) || retiredHarvestAttempts.has(key)) continue;
    const purpose = { name, description: draft.frontmatter.description ?? null };
    const generated = await withHarvestJudgeTimeout('rewrite generation', deps.judgeTimeoutMs ?? harvestJudgeTimeoutMs(), key,
      lease, () => { result.rewriteAttempted++; return rewriteSkillBody(purpose, draft.body, draft.frontmatter.measureReason ?? 'review needed', deps.rewriter); });
    if (generated.status === 'retired' || generated.status === 'busy') break;
    if (generated.status !== 'complete') {
      await queueLegacyReview(lease, name, draft, owner, failureReview(key, 'rewrite-generation', generated.status, now)); break;
    }
    if (generated.value === draft.body || !generated.value.trim()) {
      retiredHarvestAttempts.add(key);
      await queueLegacyReview(lease, name, draft, owner, failureReview(key, 'rewrite-generation', 'unchanged', now)); continue;
    }
    if (!reviewContextCurrent(lease) || lease.retired) break;
    if (!legacyReviewImageCurrent(lease, name, draft, owner)) { retiredHarvestAttempts.add(key); continue; }
    const judged = await withHarvestJudgeTimeout('rewrite scoring', deps.judgeTimeoutMs ?? harvestJudgeTimeoutMs(), key,
      lease, () => scoreSkillBody(purpose, generated.value, deps.scorer, owner));
    if (judged.status === 'retired' || judged.status === 'busy') break;
    if (judged.status !== 'complete') {
      await queueLegacyReview(lease, name, draft, owner, failureReview(key, 'rewrite-score', judged.status, now)); break;
    }
    const score = judged.value; retiredHarvestAttempts.add(key);
    if (score.unknown) {
      await queueLegacyReview(lease, name, draft, owner, failureReview(key, 'rewrite-score', 'unknown', now)); continue;
    }
    const qualified = score.score > (draft.frontmatter.postScore ?? 0) && score.score >= KEEP_SCORE_BAR;
    await queueLegacyReview(lease, name, draft, owner, { kind: 'harvest-review', attemptKey: key, stage: 'rewrite-score', status: qualified ? 'complete' : 'not-improved',
      score: score.score, reason: score.reason, evaluatedAt: now(), recommendation: qualified ? 'review-candidate' : 'human-review-required' },
      qualified ? generated.value : draft.body);
  }
  return result;
}

/**
 * Unit 3 — evaluate every eligible draft and decide keep/disable/rewrite-
 * needed; Unit 5 (#969) — sweep every rewrite-needed draft (including ones
 * freshly flagged by Unit 3 in THIS pass) for a one-shot refiner attempt;
 * Unit 4 — fires the harvester-quality check when this pass produced any bad
 * outcome (run AFTER Unit 5, so a same-pass successful rewrite is already
 * 'active' and correctly excluded from the bad-outcome window). NEVER
 * throws; each draft's evaluation is individually guarded so one bad draft
 * can't block the rest.
 */
let _evaluationInFlight: Promise<EvaluateSummary> | null = null;
let _evaluationGeneration = 0;

export function evaluateHarvestedDrafts(deps: EvaluateDeps = {}): Promise<EvaluateSummary> {
  if (_evaluationInFlight) return activeHarvestLease?.ownerUserId === deps.ownerUserId
    ? _evaluationInFlight : Promise.resolve({ ...EMPTY_SUMMARY });
  if (env.dbClient === 'postgres' || (isTestEnv() && !deps.scorer)) return Promise.resolve({ ...EMPTY_SUMMARY });
  const lease: ReviewLease = { generation: _evaluationGeneration, ownerUserId: deps.ownerUserId, database: getDb(), retired: false };
  activeHarvestLease = lease;
  const run = Promise.resolve().then(() => evaluateHarvestedDraftsOnce(deps, lease));
  _evaluationInFlight = run;
  const release = () => {
    if (lease.generation === _evaluationGeneration && _evaluationInFlight === run) _evaluationInFlight = null;
    if (activeHarvestLease === lease) activeHarvestLease = null;
  };
  run.then(release, release); return run;
}

async function evaluateHarvestedDraftsOnce(deps: EvaluateDeps, lease: ReviewLease): Promise<EvaluateSummary> {
  const summary = { ...EMPTY_SUMMARY }; const now = deps.now ?? (() => new Date().toISOString());
  try {
    const proposals = deps.proposalsRepo ?? new AgentOrgProposalsRepository();
    const pending = await proposals.listProposedAsync();
    for (const proposal of pending) {
      if (!reviewContextCurrent(lease) || lease.retired) return summary;
      if (deps.ownerUserId === undefined || proposal.ownerUserId !== deps.ownerUserId || !proposal.provenanceJson) continue;
      let provenance: Record<string, unknown>; let change: Record<string, unknown>;
      try { provenance = JSON.parse(proposal.provenanceJson); change = JSON.parse(proposal.changeJson ?? '{}'); } catch { continue; }
      if (provenance.source !== 'automatic-skill-review' || provenance.review) continue;
      const candidateSource = provenance.sourceSessionId;
      if (typeof candidateSource !== 'string' || sourceOwner(candidateSource) !== deps.ownerUserId) continue;
      const body = typeof change.revisedBody === 'string' ? change.revisedBody : change.concreteFix; const name = change.skillName;
      if (typeof body !== 'string' || typeof name !== 'string') continue;
      const key = reviewAttemptKey({ owner: proposal.ownerUserId, proposal: proposal.id, body, stage: 'candidate-score' });
      if (reviewAttemptRecorded(lease, deps.ownerUserId, key) || retiredHarvestAttempts.has(key)) continue;
      const judged = await withHarvestJudgeTimeout('candidate scoring', deps.judgeTimeoutMs ?? harvestJudgeTimeoutMs(), key,
        lease, () => {
          if (sourceOwner(candidateSource) !== deps.ownerUserId) {
            retireReviewLease(lease); throw new Error('candidate-source-retired-before-judge');
          }
          return scoreSkillBody({ name }, body, deps.scorer, deps.ownerUserId);
        });
      if (judged.status === 'retired' || judged.status === 'busy') return summary;
      if (!reviewContextCurrent(lease)) return summary;
      if (sourceOwner(candidateSource) !== deps.ownerUserId) { retireReviewLease(lease); return summary; }
      const complete = judged.status === 'complete' ? judged.value : null;
      const review = complete && !complete.unknown
        ? { kind: 'candidate-body-score', attemptKey: key, status: 'complete', score: complete.score, reason: complete.reason, evaluatedAt: now() }
        : { ...failureReview(key, 'candidate-score', judged.status === 'complete' ? 'unknown' : judged.status, now), kind: 'candidate-body-score' };
      retiredHarvestAttempts.add(key);
      const recorded = recordSkillReviewScore(proposal.id, proposal.revision, deps.ownerUserId, review, candidateSource);
      if (!recorded) { retireReviewLease(lease); return summary; }
      if (complete && !complete.unknown && recorded) summary.evaluated++; else if (!complete || complete.unknown) summary.scoreUnknown++;
      if (lease.retired) return summary;
    }
    let uses: Map<string, number> | null = null;
    for (const name of listDraftSkillNames()) {
      if (!reviewContextCurrent(lease) || lease.retired) return summary;
      const draft = readDraftSkill(name); if (!draft || draft.frontmatter.status !== 'draft') continue;
      const owner = sourceOwner(draft.frontmatter.sourceSession);
    if (owner === null || deps.ownerUserId !== undefined && owner !== deps.ownerUserId) continue;
      const key = reviewAttemptKey({ owner, source: draft.frontmatter.sourceSession, name, draft, stage: 'legacy-score' });
      const retried = await retryUnknownHarvestReview(lease, owner, name, draft, key, deps, now);
      if (retried === 'retired' || retried === 'busy') return summary;
      if (retried === 'complete') { summary.evaluated++; continue; }
      if (retried === 'unknown') { summary.scoreUnknown++; if (lease.retired) return summary; continue; }
      if (reviewAttemptRecorded(lease, owner, key) || retiredHarvestAttempts.has(key)) continue;
      uses ??= await (deps.countUses ?? countSkillToolUses)();
      if (!reviewContextCurrent(lease) || lease.retired) return summary;
      if ((uses.get(name) ?? 0) < evalThreshold()) continue;
      if (!legacyReviewImageCurrent(lease, name, draft, owner)) { retiredHarvestAttempts.add(key); continue; }
      const judged = await withHarvestJudgeTimeout('legacy scoring', deps.judgeTimeoutMs ?? harvestJudgeTimeoutMs(), key,
        lease, () => scoreSkillBody({ name, description: draft.frontmatter.description ?? null }, draft.body, deps.scorer, owner));
      if (judged.status === 'retired' || judged.status === 'busy') return summary;
      const complete = judged.status === 'complete' ? judged.value : null;
      const review = complete && !complete.unknown ? { kind: 'legacy-draft-review', attemptKey: key, status: 'complete', score: complete.score,
        reason: complete.reason, evaluatedAt: now(), recommendation: complete.score >= KEEP_SCORE_BAR ? 'review-promotion' : 'review-rewrite-or-disable' }
        : { ...failureReview(key, 'legacy-score', judged.status === 'complete' ? 'unknown' : judged.status, now),
            ...(judged.status === 'complete' && judged.value.unknown && !judged.value.assessmentError ? { retryEligible: true } : {}) };
      retiredHarvestAttempts.add(key);
      const queued = await queueLegacyReview(lease, name, draft, owner, review);
      if (complete && !complete.unknown && queued) summary.evaluated++; else if (!complete || complete.unknown) summary.scoreUnknown++;
      if (lease.retired) return summary;
    }
    const rewritten = await rewriteFlaggedDrafts(deps, now, lease); summary.rewriteAttempted = rewritten.rewriteAttempted;
    if (reviewContextCurrent(lease) && !lease.retired) {
      const signalled = await maybeSignalHarvesterQuality(lease, deps.ownerUserId, proposals);
      if (reviewContextCurrent(lease) && !lease.retired) summary.harvesterSignalCreated = signalled;
    }
  } catch { logger.warn('[harvest-eval] review evidence deferred; no application authority was granted'); }
  return summary;
}
