/**
 * Original #929/#959/#969/#1109 scenarios under the human-approval policy.
 * Judging and rewriting retain exact owned queue evidence, never mutate live
 * draft bytes/status/allowlists. The original aggregate streak/window/dedup
 * assertions remain and require the separate diagnostic restoration packet.
 * Injected judges/rewriters are inert; deadline fencing waits actual settlement.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { runMigrations } from '../database/migrations';
import { setDb, getDb } from '../database/db';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import {
  writeDraftManagedSkill as writeDraftManagedSkillRaw,
  draftsRoot,
  readDraftSkill,
  listDraftSkillNames,
  listDisabledSkillNames,
  readDisabledSkill,
} from '../services/rhythm_managed_skills';
import {
  evaluateHarvestedDrafts,
  scheduleIdleEvaluation,
  _resetIdleEvaluationForTests,
} from '../services/harvested_skill_evaluator';
import type { ScoreCall, ScoreResult, RewriteCall } from '../services/skill_refiner';

let sourceSequence = 0;
let ownedSourceSessionId = '';
const legacyPreimages = new Map<string, string>();
function writeDraftManagedSkill(input: Parameters<typeof writeDraftManagedSkillRaw>[0]) {
  const result = writeDraftManagedSkillRaw(input);
  legacyPreimages.set(join(draftsRoot(), input.name, 'SKILL.md'), readFileSync(join(draftsRoot(), input.name, 'SKILL.md'), 'utf8'));
  return result;
}
function assertLegacyPreimagesUnchanged() {
  for (const [path, bytes] of legacyPreimages) expect(readFileSync(path, 'utf8')).toBe(bytes);
}
async function ownedReview(name: string) {
  const proposals = await new AgentOrgProposalsRepository().listProposedAsync();
  const rows = proposals.filter(row => row.targetRef === `skill:${name}`);
  expect(rows).toHaveLength(1);
  const proposal = rows[0];
  expect(proposal).toMatchObject({ kind: 'refine-skill', risk: 'high', status: 'proposed', ownerUserId: 1 });
  const provenance = JSON.parse(proposal.provenanceJson!);
  expect(provenance).toMatchObject({ source: 'automatic-skill-review', humanReviewRequired: true, sourceSessionId: ownedSourceSessionId });
  return { proposal, change: JSON.parse(proposal.changeJson!), review: provenance.review };
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  _resetIdleEvaluationForTests(); legacyPreimages.clear();
  ownedSourceSessionId = `owned-harvest-source-${++sourceSequence}`;
  db.prepare('INSERT INTO users(id,name,email) VALUES(1,?,?)').run('Synthetic harvest owner', 'harvest@fixture.invalid');
  db.prepare("INSERT INTO agent_sessions(id,agent_kind,status,cwd,name,owner_user_id) VALUES(?,'claude-code','idle','/synthetic','Harvest source',1)").run(ownedSourceSessionId);
  return db;
}

function scorerReturning(score: number, reason = 'test score'): () => Promise<ScoreResult> {
  return async () => ({ score, reason });
}

function rewriterReturning(body: string): RewriteCall {
  return async () => body;
}

/**
 * #969 — a no-op stand-in for tests that don't care about the rewrite-needed
 * sweep but (in the "guard lifted" describe blocks below) now exercise it
 * anyway whenever their draft ends up rewrite-needed in the SAME pass. Never
 * a real network call; returns the body unchanged so a fixed-score fake
 * scorer ties the baseline and the non-destructive gate correctly no-ops.
 */
const identityRewriter: RewriteCall = async (_purpose, body) => body;

function usesReturning(map: Record<string, number>): () => Map<string, number> {
  return () => new Map(Object.entries(map));
}

const noopReload = async () => undefined;

describe('evaluateHarvestedDrafts — test-env guard', () => {
  it('returns the empty summary and touches nothing when no scorer is injected (VITEST set)', async () => {
    expect(process.env.VITEST).toBe('true');
    const summary = await evaluateHarvestedDrafts();
    expect(summary).toEqual({
      evaluated: 0,
      kept: 0,
      disabled: 0,
      rewriteNeeded: 0,
      scoreUnknown: 0,
      rewriteAttempted: 0,
      rewritten: 0,
      harvesterSignalCreated: false,
    });
  });
});

describe('evaluateHarvestedDrafts — Unit 3 keep/disable/rewrite-needed (guard lifted)', () => {
  let savedVitest: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedManagedDir: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    setDb(makeDb());
    tempDir = mkdtempSync(join(tmpdir(), 'rhythm-harvest-eval-'));
    savedManagedDir = process.env.RHYTHM_MANAGED_SKILLS_DIR;
    process.env.RHYTHM_MANAGED_SKILLS_DIR = tempDir;
    savedVitest = process.env.VITEST;
    savedNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'development';
  });

  afterEach(() => {
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedManagedDir === undefined) delete process.env.RHYTHM_MANAGED_SKILLS_DIR;
    else process.env.RHYTHM_MANAGED_SKILLS_DIR = savedManagedDir;
    assertLegacyPreimagesUnchanged();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedDraft(name: string): void {
    writeDraftManagedSkill({
      name,
      description: `about ${name}`,
      body: `# ${name}\n\nSome procedure.\n`,
      sourceSessionId: ownedSourceSessionId,
      confidence: 0.7,
    });
  }

  it('agent-server-memory-c3: skips usage-history work when there are no draft skills to evaluate', async () => {
    let usageScans = 0;
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(90),
      countUses: () => {
        usageScans++;
        return new Map();
      },
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });

    expect(summary).toEqual({
      evaluated: 0,
      kept: 0,
      disabled: 0,
      rewriteNeeded: 0,
      scoreUnknown: 0,
      rewriteAttempted: 0,
      rewritten: 0,
      harvesterSignalCreated: false,
    });
    expect(usageScans).toBe(0);
  });

  it('still runs the rewrite-needed sweep without scanning usage history', async () => {
    writeDraftManagedSkill({
      name: 'rewrite-only',
      description: 'about rewrite-only',
      body: '# rewrite-only\n\nVague procedure.\n',
      sourceSessionId: ownedSourceSessionId,
      confidence: 0.7,
      status: 'rewrite-needed',
      evaluatedAt: '2026-07-09T00:00:00.000Z',
      postScore: 40,
      measureReason: 'not complete yet',
    });
    let usageScans = 0;

    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(90),
      rewriter: rewriterReturning('# rewrite-only\n\nComplete procedure.\n'),
      countUses: () => {
        usageScans++;
        return new Map();
      },
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });

    expect(usageScans).toBe(0);
    expect(summary).toMatchObject({ rewriteAttempted: 1, rewritten: 0 });
    expect(readDraftSkill('rewrite-only')?.frontmatter.status).toBe('rewrite-needed');
    const queued = await ownedReview('rewrite-only');
    expect(queued.review).toMatchObject({ status: 'complete', score: 90, recommendation: 'review-candidate' });
    expect(queued.change.revisedBody).toContain('Complete procedure.');
  });

  it('coalesces direct evaluator calls and permits a fresh pass after settlement', async () => {
    seedDraft('single-flight');
    let finishScore!: (result: ScoreResult) => void;
    const firstScorer = vi.fn(
      () =>
        new Promise<ScoreResult>((resolve) => {
          finishScore = resolve;
        }),
    );
    const overlappingScorer = vi.fn(scorerReturning(90));

    const first = evaluateHarvestedDrafts({
      scorer: firstScorer,
      countUses: usesReturning({ 'single-flight': 3 }),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    await vi.waitFor(() => expect(firstScorer).toHaveBeenCalledTimes(1));
    const overlapping = evaluateHarvestedDrafts({
      scorer: overlappingScorer,
      countUses: usesReturning({ 'single-flight': 3 }),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });

    expect(overlapping).toBe(first);
    expect(overlappingScorer).not.toHaveBeenCalled();
    finishScore({ score: 90, reason: 'first pass complete' });
    await Promise.all([first, overlapping]);

    seedDraft('after-single-flight');
    await evaluateHarvestedDrafts({
      scorer: overlappingScorer,
      countUses: usesReturning({ 'after-single-flight': 3 }),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(overlappingScorer).toHaveBeenCalledTimes(1);
  });

  it('leaves a draft untouched (status: draft) below the use threshold', async () => {
    seedDraft('under-threshold');
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(90),
      countUses: usesReturning({ 'under-threshold': 2 }), // EVAL_THRESHOLD is 3
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(summary.evaluated).toBe(0);
    expect(readDraftSkill('under-threshold')?.frontmatter.status).toBe('draft');
  });

  it('scans usage history only once for multiple draft candidates', async () => {
    seedDraft('candidate-one');
    seedDraft('candidate-two');
    let usageScans = 0;

    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(90),
      countUses: () => {
        usageScans++;
        return new Map([
          ['candidate-one', 3],
          ['candidate-two', 3],
        ]);
      },
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });

    expect(usageScans).toBe(1);
    expect(summary.evaluated).toBe(2);
  });

  it('queues a high-score promotion recommendation while the exact legacy draft stays untouched', async () => {
    seedDraft('good-skill');
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(85, 'precise and complete'),
      countUses: usesReturning({ 'good-skill': 3 }),
      reload: noopReload,
      now: () => '2026-07-09T00:00:00.000Z',
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(summary).toMatchObject({ evaluated: 1, kept: 0, disabled: 0, rewriteNeeded: 0 });

    const draft = readDraftSkill('good-skill');
    expect(draft?.frontmatter.status).toBe('draft');
    expect(draft?.frontmatter.postScore).toBeUndefined();
    expect((await ownedReview('good-skill')).review).toMatchObject({ score: 85, reason: 'precise and complete', recommendation: 'review-promotion' });
    expect(listDraftSkillNames()).toContain('good-skill'); // still live
  });

  it('queues a mediocre-score rewrite recommendation without changing live draft status', async () => {
    seedDraft('mediocre-skill');
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(40, 'basic coverage, notable gaps'),
      countUses: usesReturning({ 'mediocre-skill': 5 }),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      // #969 — this same pass's Unit-5 sweep now also fires on the
      // rewrite-needed draft it just produced; inject a no-op rewriter so it
      // never falls through to a real LLM call (this describe block lifts
      // isTestEnv() the same way for the WHOLE pass, not just Unit 3).
      rewriter: identityRewriter,
    });
    expect(summary).toMatchObject({ evaluated: 1, kept: 0, disabled: 0, rewriteNeeded: 0 });

    const draft = readDraftSkill('mediocre-skill');
    expect(draft?.frontmatter.status).toBe('draft');
    expect((await ownedReview('mediocre-skill')).review).toMatchObject({ score: 40, reason: 'basic coverage, notable gaps', recommendation: 'review-rewrite-or-disable' });
    expect(listDraftSkillNames()).toContain('mediocre-skill'); // still live/usable
  });

  it('queues a low-score disable review without moving a live draft or picker entry', async () => {
    seedDraft('useless-skill');
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(5, 'off-topic'),
      countUses: usesReturning({ 'useless-skill': 3 }),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(summary).toMatchObject({ evaluated: 1, kept: 0, disabled: 0, rewriteNeeded: 0 });

    expect(listDraftSkillNames()).toContain('useless-skill');
    expect(listDisabledSkillNames()).not.toContain('useless-skill');
    expect((await ownedReview('useless-skill')).review).toMatchObject({ score: 5, reason: 'off-topic', recommendation: 'review-rewrite-or-disable' });
  });

  it('never throws when the scorer itself rejects — the draft is simply skipped this pass', async () => {
    seedDraft('flaky-skill');
    const summary = await evaluateHarvestedDrafts({
      scorer: async () => {
        throw new Error('judge unavailable');
      },
      countUses: usesReturning({ 'flaky-skill': 3 }),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    // 2026-07-11 incident — this test previously asserted `evaluated: 1, disabled: 1`,
    // documenting the data-loss bug: a THROWN judge was fail-closed to score 0,
    // the bottom of the rubric, so an outage disabled the skill. A thrown judge
    // is now an UNKNOWN score, so the draft is left exactly as it is (which is
    // what this test's own name always claimed) and a later pass retries it.
    expect(summary.evaluated).toBe(0);
    expect(summary.disabled).toBe(0);
    expect(summary.scoreUnknown).toBe(1);
    expect(readDraftSkill('flaky-skill')?.frontmatter.status).toBe('draft');
    expect(listDisabledSkillNames()).toEqual([]);
    expect((await ownedReview('flaky-skill')).review).toMatchObject({ score: null, recommendation: 'human-review-required' });
  });

  it('times out a judge, retires late output, and advances later eligible drafts only after actual settlement', async () => {
    for (const name of ['timeout-first', 'timeout-second', 'timeout-third']) seedDraft(name);
    let finish!: (result: ScoreResult) => void;
    let calls = 0;
    const scorer: ScoreCall = async () => ++calls === 1 ? new Promise<ScoreResult>(resolve => { finish = resolve; }) : { score: 85, reason: 'good after settlement' };
    const deps = { scorer, countUses: usesReturning({ 'timeout-first': 3, 'timeout-second': 3, 'timeout-third': 3 }),
      reload: noopReload, proposalsRepo: new AgentOrgProposalsRepository(), judgeTimeoutMs: 20 };
    const summary = await evaluateHarvestedDrafts(deps);
    expect(calls).toBe(1);
    expect(summary).toMatchObject({ evaluated: 0, kept: 0, disabled: 0, scoreUnknown: 1 });
    const failure = await ownedReview('timeout-first');
    expect(failure.review).toMatchObject({ status: 'timed-out', score: null, recommendation: 'human-review-required' });
    expect((await evaluateHarvestedDrafts(deps)).evaluated).toBe(0);
    expect(calls, 'an outer deadline never cancels unresolved provider work or permits overlap').toBe(1);
    finish({ score: 99, reason: 'retired late judgment' });
    await vi.waitFor(() => expect(calls).toBe(1));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const afterSettlement = await evaluateHarvestedDrafts(deps);
    expect(calls).toBe(3);
    expect(afterSettlement).toMatchObject({ evaluated: 2, kept: 0, disabled: 0 });
    expect((await ownedReview('timeout-first')).review).toEqual(failure.review);
    for (const name of ['timeout-second', 'timeout-third']) expect((await ownedReview(name)).review.score).toBe(85);
    expect(['timeout-first', 'timeout-second', 'timeout-third'].map(name => readDraftSkill(name)?.frontmatter.status)).toEqual(['draft', 'draft', 'draft']);
  });

  // #959 — dependency guard: a harvested skill referenced by any agent's
  // allowed_skills_json must never be moved to disabled/, even at a
  // disable-tier score.
  describe('#959 dependency guard', () => {
    it('a depended-on low-score draft and its allowlist stay unchanged while review is queued', async () => {
      seedDraft('depended-on-skill');
      const configsRepo = new AgentConfigsRepository();
      configsRepo.insert({
        label: 'Some Agent',
        icon: 'robot',
        allowedSkillsJson: JSON.stringify(['depended-on-skill', 'other-skill']),
      });

      const summary = await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ 'depended-on-skill': 3 }),
        reload: noopReload,
        proposalsRepo: new AgentOrgProposalsRepository(),
        agentConfigsRepo: configsRepo,
        // #969 — see the mediocre-skill test above: the same-pass Unit-5 sweep
        // now also fires on this rewrite-needed draft; no-op it out.
        rewriter: identityRewriter,
      });

      expect(summary).toMatchObject({ evaluated: 1, kept: 0, disabled: 0, rewriteNeeded: 0 });
      expect(listDraftSkillNames()).toContain('depended-on-skill'); // still live
      expect(listDisabledSkillNames()).not.toContain('depended-on-skill');
      expect(readDraftSkill('depended-on-skill')?.frontmatter.status).toBe('draft');
      expect((await ownedReview('depended-on-skill')).review).toMatchObject({ score: 5, recommendation: 'review-rewrite-or-disable' });
      expect(configsRepo.list().some(config => config.allowedSkillsJson === JSON.stringify(['depended-on-skill', 'other-skill']))).toBe(true);
    });

    it('a low-score draft with no dependents still requires human review before disabling', async () => {
      seedDraft('undepended-skill');
      const configsRepo = new AgentConfigsRepository();
      configsRepo.insert({
        label: 'Some Agent',
        icon: 'robot',
        allowedSkillsJson: JSON.stringify(['some-other-skill']),
      });

      const summary = await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ 'undepended-skill': 3 }),
        reload: noopReload,
        proposalsRepo: new AgentOrgProposalsRepository(),
        agentConfigsRepo: configsRepo,
      });

      expect(summary).toMatchObject({ evaluated: 1, kept: 0, disabled: 0, rewriteNeeded: 0 });
      expect(listDisabledSkillNames()).not.toContain('undepended-skill');
      expect(readDraftSkill('undepended-skill')?.frontmatter.status).toBe('draft');
      expect((await ownedReview('undepended-skill')).review.score).toBe(5);
    });

    it('an unrestricted agent remains unrestricted and its low-score draft is not autonomously disabled', async () => {
      seedDraft('unrestricted-agent-skill');
      const configsRepo = new AgentConfigsRepository();
      configsRepo.insert({ label: 'Unrestricted Agent', icon: 'robot', allowedSkillsJson: null });

      const summary = await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ 'unrestricted-agent-skill': 3 }),
        reload: noopReload,
        proposalsRepo: new AgentOrgProposalsRepository(),
        agentConfigsRepo: configsRepo,
      });

      expect(summary).toMatchObject({ evaluated: 1, disabled: 0, rewriteNeeded: 0 });
      expect((await ownedReview('unrestricted-agent-skill')).review.score).toBe(5);
      expect(configsRepo.list().find(config => config.label === 'Unrestricted Agent')?.allowedSkillsJson).toBeNull();
    });
  });

  // #959 — RHYTHM_HARVEST_EVAL_THRESHOLD=0 makes the live gate deterministic:
  // a zero-usage draft is evaluated on any pass (no skill invocation needed).
  describe('#959 RHYTHM_HARVEST_EVAL_THRESHOLD override', () => {
    let savedThreshold: string | undefined;
    beforeEach(() => {
      savedThreshold = process.env.RHYTHM_HARVEST_EVAL_THRESHOLD;
    });
    afterEach(() => {
      if (savedThreshold === undefined) delete process.env.RHYTHM_HARVEST_EVAL_THRESHOLD;
      else process.env.RHYTHM_HARVEST_EVAL_THRESHOLD = savedThreshold;
    });

    it('threshold 0 evaluates a draft with zero recorded uses; default (3) skips it', async () => {
      seedDraft('zero-use-skill');

      // Default threshold (env unset) → a 0-use draft is skipped.
      delete process.env.RHYTHM_HARVEST_EVAL_THRESHOLD;
      const skipped = await evaluateHarvestedDrafts({
        scorer: scorerReturning(90),
        countUses: usesReturning({}), // zero uses
        reload: noopReload,
        proposalsRepo: new AgentOrgProposalsRepository(),
      });
      expect(skipped.evaluated).toBe(0);
      expect(readDraftSkill('zero-use-skill')?.frontmatter.status).toBe('draft');

      // Threshold 0 → the same 0-use draft IS evaluated.
      process.env.RHYTHM_HARVEST_EVAL_THRESHOLD = '0';
      const evaluated = await evaluateHarvestedDrafts({
        scorer: scorerReturning(90),
        countUses: usesReturning({}),
        reload: noopReload,
        proposalsRepo: new AgentOrgProposalsRepository(),
      });
      expect(evaluated.evaluated).toBe(1);
      expect(readDraftSkill('zero-use-skill')?.frontmatter.status).toBe('draft');
      expect((await ownedReview('zero-use-skill')).review).toMatchObject({ score: 90, recommendation: 'review-promotion' });
    });
  });
});

describe('evaluateHarvestedDrafts — Unit 4 harvester-quality signal (guard lifted)', () => {
  let savedVitest: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedManagedDir: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    setDb(makeDb());
    tempDir = mkdtempSync(join(tmpdir(), 'rhythm-harvest-eval-signal-'));
    savedManagedDir = process.env.RHYTHM_MANAGED_SKILLS_DIR;
    process.env.RHYTHM_MANAGED_SKILLS_DIR = tempDir;
    savedVitest = process.env.VITEST;
    savedNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'development';
  });

  afterEach(() => {
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedManagedDir === undefined) delete process.env.RHYTHM_MANAGED_SKILLS_DIR;
    else process.env.RHYTHM_MANAGED_SKILLS_DIR = savedManagedDir;
    assertLegacyPreimagesUnchanged();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedDraft(name: string): void {
    writeDraftManagedSkill({
      name,
      body: `# ${name}\n`,
      sourceSessionId: ownedSourceSessionId,
      confidence: 0.7,
    });
  }

  it('trips after 3 bad outcomes in a row, creating exactly one harvester-quality proposal', async () => {
    seedDraft('bad-1');
    seedDraft('bad-2');
    seedDraft('bad-3');
    const proposalsRepo = new AgentOrgProposalsRepository();

    // Evaluate one at a time (like real usage: each becomes eligible on its own turn),
    // each scoring in the disable band, with strictly increasing evaluatedAt so the
    // "newest first" ordering the trip check relies on is deterministic.
    for (const [i, name] of ['bad-1', 'bad-2', 'bad-3'].entries()) {
      await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ [name]: 3 }),
        reload: async () => undefined,
        now: () => `2026-07-09T00:0${i}:00.000Z`,
        proposalsRepo,
      });
    }

    const proposals = await proposalsRepo.listProposedAsync();
    const harvesterProposals = proposals.filter((p) => p.kind === 'harvester-quality');
    expect(harvesterProposals).toHaveLength(1);
    expect(harvesterProposals[0].risk).toBe('high'); // fail-closed default (no auto-fix exists)
    expect(harvesterProposals[0].rationale).toContain('bad-1');
  });

  it('does not trip on fewer than 3 bad outcomes with no 5-of-10 window either', async () => {
    seedDraft('bad-1');
    seedDraft('bad-2');
    const proposalsRepo = new AgentOrgProposalsRepository();

    for (const [i, name] of ['bad-1', 'bad-2'].entries()) {
      await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ [name]: 3 }),
        reload: async () => undefined,
        now: () => `2026-07-09T00:0${i}:00.000Z`,
        proposalsRepo,
      });
    }

    expect((await proposalsRepo.listProposedAsync()).filter((p) => p.kind === 'harvester-quality')).toHaveLength(0);
  });

  it('de-dupes: re-tripping the SAME streak never creates a second proposal', async () => {
    seedDraft('bad-1');
    seedDraft('bad-2');
    seedDraft('bad-3');
    const proposalsRepo = new AgentOrgProposalsRepository();

    for (const [i, name] of ['bad-1', 'bad-2', 'bad-3'].entries()) {
      await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ [name]: 3 }),
        reload: async () => undefined,
        now: () => `2026-07-09T00:0${i}:00.000Z`,
        proposalsRepo,
      });
    }
    // A 4th, unrelated draft that scores fine — should not touch the existing
    // signal (no new bad outcome this pass at all).
    seedDraft('good-4');
    await evaluateHarvestedDrafts({
      scorer: scorerReturning(90, 'great'),
      countUses: usesReturning({ 'good-4': 3 }),
      reload: async () => undefined,
      now: () => '2026-07-09T00:10:00.000Z',
      proposalsRepo,
    });

    expect((await proposalsRepo.listProposedAsync()).filter((p) => p.kind === 'harvester-quality')).toHaveLength(1);
  });

  it('a NEW bad skill entering the window creates a second, distinctly-keyed proposal', async () => {
    seedDraft('bad-1');
    seedDraft('bad-2');
    seedDraft('bad-3');
    const proposalsRepo = new AgentOrgProposalsRepository();

    for (const [i, name] of ['bad-1', 'bad-2', 'bad-3'].entries()) {
      await evaluateHarvestedDrafts({
        scorer: scorerReturning(5, 'off-topic'),
        countUses: usesReturning({ [name]: 3 }),
        reload: async () => undefined,
        now: () => `2026-07-09T00:0${i}:00.000Z`,
        proposalsRepo,
      });
    }

    seedDraft('bad-4');
    await evaluateHarvestedDrafts({
      scorer: scorerReturning(5, 'off-topic'),
      countUses: usesReturning({ 'bad-4': 3 }),
      reload: async () => undefined,
      now: () => '2026-07-09T00:04:00.000Z',
      proposalsRepo,
    });

    // bad-2/bad-3/bad-4 is a NEW 3-in-a-row streak with a different name set.
    expect((await proposalsRepo.listProposedAsync()).filter((p) => p.kind === 'harvester-quality')).toHaveLength(2);
  });
  it('human-review aggregate keeps the 5-of-last-10 rule when no three bad reviews are consecutive', async () => {
    const repo = new AgentOrgProposalsRepository();
    for (let i = 0; i < 10; i++) {
      const name = `alternating-window-${i}`; seedDraft(name);
      await evaluateHarvestedDrafts({ scorer: scorerReturning(i % 2 === 0 ? 5 : 90), countUses: usesReturning({ [name]: 3 }),
        reload: noopReload, proposalsRepo: repo, now: () => `2026-07-09T00:0${i}:00.000Z` });
    }
    const aggregate = (await repo.listProposedAsync()).filter(row => row.kind === 'harvester-quality');
    expect(aggregate).toHaveLength(1);
    expect(aggregate[0]).toMatchObject({ status: 'proposed', ownerUserId: 1, targetRef: 'services/skill_extractor.ts' });
    expect(JSON.parse(aggregate[0].signalRef!)).toMatchObject({ streakTrip: false, windowTrip: true,
      badNames: [0, 2, 4, 6, 8].map(i => `alternating-window-${i}`) });
    expect(aggregate[0].dedupKey).toContain('harvester-quality:1:');
  });

  it('human-review aggregate never combines private bad reviews across source owners', async () => {
    const repo = new AgentOrgProposalsRepository(), sourceA = ownedSourceSessionId;
    getDb().prepare('INSERT INTO users(id,name,email) VALUES(2,?,?)').run('Other synthetic harvest owner', 'other-harvest@fixture.invalid');
    const sourceB = `${sourceA}-other`;
    getDb().prepare("INSERT INTO agent_sessions(id,agent_kind,status,cwd,name,owner_user_id) VALUES(?,'claude-code','idle','/synthetic','Other harvest source',2)").run(sourceB);
    for (const [owner, source] of [[1, sourceA], [2, sourceB]] as const) {
      ownedSourceSessionId = source;
      for (let i = 0; i < 2; i++) {
        const name = `owner-${owner}-bad-${i}`; seedDraft(name);
        await evaluateHarvestedDrafts({ scorer: scorerReturning(5), countUses: usesReturning({ [name]: 3 }), reload: noopReload,
          proposalsRepo: repo, now: () => `2026-07-09T0${owner}:0${i}:00.000Z` });
      }
    }
    expect((await repo.listProposedAsync()).filter(row => row.kind === 'harvester-quality')).toHaveLength(0);
    ownedSourceSessionId = sourceA; seedDraft('owner-1-bad-2');
    await evaluateHarvestedDrafts({ scorer: scorerReturning(5), countUses: usesReturning({ 'owner-1-bad-2': 3 }), reload: noopReload,
      proposalsRepo: repo, now: () => '2026-07-09T03:00:00.000Z' });
    const aggregate = (await repo.listProposedAsync()).filter(row => row.kind === 'harvester-quality');
    expect(aggregate).toHaveLength(1); expect(aggregate[0].ownerUserId).toBe(1);
    expect(JSON.parse(aggregate[0].signalRef!).badNames).toEqual(['owner-1-bad-0', 'owner-1-bad-1', 'owner-1-bad-2']);
    expect(aggregate[0].rationale).not.toContain('owner-2');
    expect(JSON.parse(aggregate[0].provenanceJson!)).toMatchObject({ source: 'harvester-quality-review-evidence', humanReviewRequired: true });
  });
  async function seedOwnedBadReviewHistory(repo: AgentOrgProposalsRepository) {
    const source = ownedSourceSessionId;
    for (let i = 0; i < 3; i++) await repo.createAsync({ kind: 'refine-skill', risk: 'high', ownerUserId: 1, title: `Existing bad review ${i}`,
      targetRef: `skill:owned-history-${i}`, provenanceJson: JSON.stringify({ source: 'automatic-skill-review', generatedBy: 'bounded-harvest-review', humanReviewRequired: true,
        sourceSessionId: source, review: { kind: 'legacy-draft-review', status: 'complete', score: 5, evaluatedAt: `2026-07-09T00:0${i}:00.000Z` } }) });
  }
  it('explicit owner never sends foreign legacy bytes to a judge/rewriter or reports their aggregate', async () => {
    const repo = new AgentOrgProposalsRepository();
    await seedOwnedBadReviewHistory(repo);
    seedDraft('owner-one-private-draft');
    writeDraftManagedSkill({ name: 'owner-one-private-rewrite', body: 'PRIVATE OWNER ONE REWRITE', sourceSessionId: ownedSourceSessionId,
      confidence: 0.7, status: 'rewrite-needed', postScore: 40 });
    getDb().prepare('INSERT INTO users(id,name,email) VALUES(2,?,?)').run('Explicit other owner', 'explicit-other@fixture.invalid');
    const scorer = vi.fn(scorerReturning(90)), rewriter = vi.fn(rewriterReturning('MUST NOT SEE OWNER ONE'));
    const result = await evaluateHarvestedDrafts({ ownerUserId: 2, scorer, rewriter, countUses: usesReturning({ 'owner-one-private-draft': 9 }), proposalsRepo: repo });
    expect(scorer).not.toHaveBeenCalled(); expect(rewriter).not.toHaveBeenCalled();
    expect(result).toMatchObject({ evaluated: 0, rewriteAttempted: 0, harvesterSignalCreated: false });
    expect((await repo.listProposedAsync()).filter(row => row.kind === 'harvester-quality')).toHaveLength(0);
    // Undefined owner is the authorized global idle scheduler, not explicit owner2.
    const global = await evaluateHarvestedDrafts({ scorer: scorerReturning(90), rewriter: identityRewriter,
      countUses: usesReturning({}), proposalsRepo: repo });
    expect(global.harvesterSignalCreated).toBe(true);
    expect((await repo.listProposedAsync()).filter(row => row.kind === 'harvester-quality').map(row => row.ownerUserId)).toEqual([1]);
  });

  it('an explicit different owner cannot observe a coalesced global pass or start a parallel judge', async () => {
    seedDraft('global-owned-private-body');
    let finish!: (result: ScoreResult) => void;
    const scorer = vi.fn(() => new Promise<ScoreResult>(resolve => { finish = resolve; }));
    const otherScorer = vi.fn(scorerReturning(90));
    const globalPass = evaluateHarvestedDrafts({ scorer, countUses: usesReturning({ 'global-owned-private-body': 3 }) });
    await vi.waitFor(() => expect(scorer).toHaveBeenCalledTimes(1));
    let otherSummary: Awaited<ReturnType<typeof evaluateHarvestedDrafts>> | undefined;
    const explicit = evaluateHarvestedDrafts({ ownerUserId: 2, scorer: otherScorer }).then(value => { otherSummary = value; });
    try {
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(otherSummary).toMatchObject({ evaluated: 0, rewriteAttempted: 0, harvesterSignalCreated: false });
      expect(otherScorer).not.toHaveBeenCalled();
    } finally { finish({ score: 5, reason: 'Original global pass settled' }); await Promise.all([globalPass, explicit]); }
    expect(otherSummary?.evaluated).toBe(0);
  });

  it('retirement at the real dedup read cannot cross its old async gap into a late diagnostic insert', async () => {
    const repo = new AgentOrgProposalsRepository(); await seedOwnedBadReviewHistory(repo);
    const exactRepo = repo as unknown as { findByDedupKeySync(key: string): unknown };
    const read = exactRepo.findByDedupKeySync.bind(repo);
    vi.spyOn(exactRepo, 'findByDedupKeySync').mockImplementation(key => {
      const result = read(key);
      if (key.startsWith('harvester-quality:')) _resetIdleEvaluationForTests();
      return result;
    });
    const result = await evaluateHarvestedDrafts({ ownerUserId: 1, scorer: scorerReturning(90), proposalsRepo: repo });
    expect(result.harvesterSignalCreated).toBe(false);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM agent_org_proposals WHERE kind='harvester-quality'").get()).toEqual({ n: 0 });
  });

  for (const retirement of ['generation', 'database', 'source-owner'] as const) it(`actual diagnostic INSERT rolls back on ${retirement} context retirement`, async () => {
    const db = getDb(), repo = new AgentOrgProposalsRepository(); await seedOwnedBadReviewHistory(repo);
    const source = ownedSourceSessionId;
    let other: Database.Database | undefined;
    if (retirement === 'database') { other = new Database(':memory:'); runMigrations(other); }
    if (retirement === 'source-owner') db.prepare('INSERT INTO users(id,name,email) VALUES(2,?,?)').run('Changed source owner', 'changed-source@fixture.invalid');
    db.function('retire_quality_insert', () => {
      if (retirement === 'generation') _resetIdleEvaluationForTests();
      if (retirement === 'database') setDb(other!);
      return 1;
    });
    db.exec(retirement === 'source-owner'
      ? `CREATE TRIGGER quality_source_retired AFTER INSERT ON agent_org_proposals WHEN NEW.kind='harvester-quality' BEGIN UPDATE agent_sessions SET owner_user_id=2 WHERE id='${source}'; END`
      : "CREATE TRIGGER quality_context_retired BEFORE INSERT ON agent_org_proposals WHEN NEW.kind='harvester-quality' BEGIN SELECT retire_quality_insert(); END");
    try {
      const result = await evaluateHarvestedDrafts({ ownerUserId: 1, scorer: scorerReturning(90), proposalsRepo: repo });
      expect(result.harvesterSignalCreated).toBe(false);
      expect(db.prepare("SELECT COUNT(*) AS n FROM agent_org_proposals WHERE kind='harvester-quality'").get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT owner_user_id AS owner FROM agent_sessions WHERE id=?').get(source)).toEqual({ owner: 1 });
    } finally { setDb(db); other?.close(); }
  });
});

// #969 — Unit 5 isTestEnv guard, checked with the REAL vitest env (VITEST
// stays 'true', unlike the "guard lifted" describe blocks below which delete
// it). Proves the rewrite sweep has its OWN independent guard on
// `deps.rewriter` — injecting `deps.scorer` alone (as every OTHER test in
// this file does, to control Unit 3's judge) must never be enough to fall
// through to a real rewriter LLM call.
describe('evaluateHarvestedDrafts — Unit 5 (#969) isTestEnv guard (real VITEST env)', () => {
  let savedManagedDir: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    expect(process.env.VITEST).toBe('true'); // sanity: guard is NOT lifted in this block
    setDb(makeDb());
    tempDir = mkdtempSync(join(tmpdir(), 'rhythm-harvest-rewrite-guard-'));
    savedManagedDir = process.env.RHYTHM_MANAGED_SKILLS_DIR;
    process.env.RHYTHM_MANAGED_SKILLS_DIR = tempDir;
  });

  afterEach(() => {
    if (savedManagedDir === undefined) delete process.env.RHYTHM_MANAGED_SKILLS_DIR;
    else process.env.RHYTHM_MANAGED_SKILLS_DIR = savedManagedDir;
    assertLegacyPreimagesUnchanged();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('does nothing when no rewriter is injected — a real rewriter call is never attempted', async () => {
    writeDraftManagedSkill({
      name: 'untouched-skill',
      description: 'about untouched-skill',
      body: '# untouched-skill\n\nVague, incomplete procedure.\n',
      sourceSessionId: ownedSourceSessionId,
      confidence: 0.7,
      status: 'rewrite-needed',
      evaluatedAt: '2026-07-09T00:00:00.000Z',
      postScore: 40,
      measureReason: 'basic coverage, notable gaps',
    });

    // deps.scorer is injected (as every OTHER test in this file does, to lift
    // the OUTER evaluateHarvestedDrafts guard) but deps.rewriter is NOT — if
    // the sweep's guard incorrectly keyed off deps.scorer instead of its own
    // deps.rewriter, this would attempt a real (network) LLM call and hang/
    // throw instead of returning cleanly.
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(90),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(summary).toMatchObject({ rewriteAttempted: 0, rewritten: 0 });
    const draft = readDraftSkill('untouched-skill');
    expect(draft?.frontmatter.status).toBe('rewrite-needed');
    expect(draft?.frontmatter.rewriteAttemptedAt).toBeUndefined();
  });
});

describe('evaluateHarvestedDrafts — Unit 5 (#969) rewrite-needed -> refiner wiring (guard lifted)', () => {
  let savedVitest: string | undefined;
  let savedNodeEnv: string | undefined;
  let savedManagedDir: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    setDb(makeDb());
    tempDir = mkdtempSync(join(tmpdir(), 'rhythm-harvest-rewrite-'));
    savedManagedDir = process.env.RHYTHM_MANAGED_SKILLS_DIR;
    process.env.RHYTHM_MANAGED_SKILLS_DIR = tempDir;
    savedVitest = process.env.VITEST;
    savedNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'development';
  });

  afterEach(() => {
    if (savedVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = savedVitest;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedManagedDir === undefined) delete process.env.RHYTHM_MANAGED_SKILLS_DIR;
    else process.env.RHYTHM_MANAGED_SKILLS_DIR = savedManagedDir;
    assertLegacyPreimagesUnchanged();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedRewriteNeeded(
    name: string,
    opts: { postScore?: number; measureReason?: string; evaluatedAt?: string } = {},
  ): void {
    writeDraftManagedSkill({
      name,
      description: `about ${name}`,
      body: `# ${name}\n\nVague, incomplete procedure.\n`,
      sourceSessionId: ownedSourceSessionId,
      confidence: 0.7,
      status: 'rewrite-needed',
      evaluatedAt: opts.evaluatedAt ?? '2026-07-09T00:00:00.000Z',
      postScore: opts.postScore ?? 40,
      measureReason: opts.measureReason ?? 'basic coverage, notable gaps',
    });
  }

  it('an improving rewrite queues exact reviewed content while live bytes remain unchanged', async () => {
    seedRewriteNeeded('fixable-skill', { postScore: 40 });
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(90, 'accurate and complete now'),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter: rewriterReturning('# fixable-skill\n\nA complete, accurate, actionable procedure.\n'),
      now: () => '2026-07-09T01:00:00.000Z',
    });
    expect(summary).toMatchObject({ rewriteAttempted: 1, rewritten: 0 });

    const draft = readDraftSkill('fixable-skill');
    expect(draft?.frontmatter.status).toBe('rewrite-needed');
    expect(draft?.body).toContain('Vague, incomplete procedure.');
    expect(draft?.frontmatter.postScore).toBe(40);
    expect(draft?.frontmatter.rewriteAttemptedAt).toBeUndefined();
    const queued = await ownedReview('fixable-skill');
    expect(queued.change.priorBody).toBe(draft?.body);
    expect(queued.change.revisedBody).toBe('# fixable-skill\n\nA complete, accurate, actionable procedure.\n');
    expect(queued.review).toMatchObject({ score: 90, reason: 'accurate and complete now', evaluatedAt: '2026-07-09T01:00:00.000Z', recommendation: 'review-candidate' });
    expect(listDraftSkillNames()).toContain('fixable-skill'); // still under drafts/ — never promoted/moved
  });

  it('a non-improving rewrite is NOT applied — non-destructive, stays rewrite-needed', async () => {
    seedRewriteNeeded('stubborn-skill', { postScore: 40 });
    const originalBody = readDraftSkill('stubborn-skill')?.body;

    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(35, 'still loosely related'), // worse than the recorded baseline (40)
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter: rewriterReturning('# stubborn-skill\n\nStill not great.\n'),
      now: () => '2026-07-09T01:00:00.000Z',
    });
    expect(summary).toMatchObject({ rewriteAttempted: 1, rewritten: 0 });

    const draft = readDraftSkill('stubborn-skill');
    expect(draft?.frontmatter.status).toBe('rewrite-needed');
    expect(draft?.body).toBe(originalBody); // byte-for-byte untouched
    expect(draft?.frontmatter.postScore).toBe(40); // baseline preserved, not overwritten
    expect(draft?.frontmatter.rewriteAttemptedAt).toBeUndefined();
    const queued = await ownedReview('stubborn-skill');
    expect(queued.change.revisedBody).toBe(originalBody);
    expect(queued.review).toMatchObject({ status: 'not-improved', score: 35, recommendation: 'human-review-required', evaluatedAt: '2026-07-09T01:00:00.000Z' });
  });

  it('a candidate that only ties the baseline is treated as NOT improving (strictly-greater gate)', async () => {
    seedRewriteNeeded('tied-skill', { postScore: 61 }); // already at the KEEP bar
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(61, 'same score'),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter: rewriterReturning('# tied-skill\n\nA slightly different but equally-good rewrite.\n'),
      now: () => '2026-07-09T01:00:00.000Z',
    });
    expect(summary).toMatchObject({ rewriteAttempted: 1, rewritten: 0 });
    expect(readDraftSkill('tied-skill')?.frontmatter.status).toBe('rewrite-needed');
    expect((await ownedReview('tied-skill')).review).toMatchObject({ status: 'not-improved', score: 61, recommendation: 'human-review-required' });
  });

  it('loop-safety cap: a later pass never re-attempts an already-attempted, unimproved draft', async () => {
    seedRewriteNeeded('capped-skill', { postScore: 40 });
    let rewriterCalls = 0;
    const rewriter: RewriteCall = async () => {
      rewriterCalls++;
      return '# capped-skill\n\nStill mediocre.\n';
    };

    const summary1 = await evaluateHarvestedDrafts({
      scorer: scorerReturning(35),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter,
      now: () => '2026-07-09T01:00:00.000Z',
    });
    expect(summary1.rewriteAttempted).toBe(1);
    expect(rewriterCalls).toBe(1);

    // A LATER pass (simulating the next completed turn) with the SAME
    // unimproved draft: the loop cap must skip it — zero new rewriter calls,
    // no matter how many more turns run afterward.
    const summary2 = await evaluateHarvestedDrafts({
      scorer: scorerReturning(35),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter,
      now: () => '2026-07-09T02:00:00.000Z',
    });
    expect(rewriterCalls).toBe(1); // NOT called again
    expect(summary2.rewriteAttempted).toBe(0);
    expect(readDraftSkill('capped-skill')?.frontmatter.status).toBe('rewrite-needed');
  });

  // #959 x #969 — a depended-on skill routed to rewrite-needed instead of
  // disabled must be rewritten IN PLACE and stay live/discoverable throughout,
  // exactly as if it had been an ordinary mediocre (non-depended-on) draft.
  it('a #959 depended-on rewrite-needed skill stays live throughout an improving rewrite', async () => {
    seedRewriteNeeded('depended-fixable-skill', { postScore: 15 }); // originally disable-tier, routed here by #959
    const summary = await evaluateHarvestedDrafts({
      scorer: scorerReturning(85, 'now solid'),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter: rewriterReturning('# depended-fixable-skill\n\nNow a real, complete procedure.\n'),
      now: () => '2026-07-09T01:00:00.000Z',
    });
    expect(summary).toMatchObject({ rewriteAttempted: 1, rewritten: 0 });
    expect(listDraftSkillNames()).toContain('depended-fixable-skill'); // never removed
    expect(listDisabledSkillNames()).not.toContain('depended-fixable-skill'); // never disabled
    expect(readDraftSkill('depended-fixable-skill')?.frontmatter.status).toBe('rewrite-needed');
    const queued = await ownedReview('depended-fixable-skill');
    expect(queued.change.revisedBody).toContain('Now a real, complete procedure.');
    expect(queued.review).toMatchObject({ score: 85, recommendation: 'review-candidate' });
  });

  it('never throws when the rewriter itself rejects — the draft is simply left rewrite-needed this pass', async () => {
    seedRewriteNeeded('flaky-rewrite-skill', { postScore: 40 });
    const summary = await evaluateHarvestedDrafts({
      // A real judge re-scoring the SAME (unchanged) inadequate body would not
      // suddenly call it great — model that with a below-bar score here, since
      // this fake scorer (unlike the real one) does not read body content.
      scorer: scorerReturning(35, 'unchanged body still inadequate'),
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
      rewriter: async () => {
        throw new Error('rewriter unavailable');
      },
      now: () => '2026-07-09T01:00:00.000Z',
    });
    // rewriteSkillBody is fail-closed (returns the unchanged body on a throw),
    // so a thrown rewriter can never itself manufacture an "improvement".
    expect(summary).toMatchObject({ rewriteAttempted: 1, rewritten: 0 });
    const draft = readDraftSkill('flaky-rewrite-skill');
    expect(draft?.frontmatter.status).toBe('rewrite-needed');
    expect(draft?.body).toBe(`# flaky-rewrite-skill\n\nVague, incomplete procedure.`);
  });
});

// ── #1109 — scheduleIdleEvaluation (replaces the per-turn call sites) ───────

describe('#1109 — scheduleIdleEvaluation debounces evaluateHarvestedDrafts off the per-turn hot path', () => {
  const REAL_IDLE_MS = process.env.RHYTHM_HARVEST_EVAL_IDLE_MS;

  beforeEach(() => {
    _resetIdleEvaluationForTests();
    vi.useFakeTimers();
    process.env.RHYTHM_HARVEST_EVAL_IDLE_MS = '1000';
  });

  afterEach(() => {
    _resetIdleEvaluationForTests();
    vi.useRealTimers();
    if (REAL_IDLE_MS === undefined) delete process.env.RHYTHM_HARVEST_EVAL_IDLE_MS;
    else process.env.RHYTHM_HARVEST_EVAL_IDLE_MS = REAL_IDLE_MS;
  });

  it('does not run the sweep synchronously — it is scheduled, not immediate', () => {
    const runFn = vi.fn().mockResolvedValue(undefined);
    scheduleIdleEvaluation(runFn);
    expect(runFn).not.toHaveBeenCalled();
  });

  it('runs the sweep exactly once after the idle window elapses', async () => {
    const runFn = vi.fn().mockResolvedValue(undefined);
    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);
  });

  it('coalesces many calls within the idle window into ONE sweep (no per-turn fan-out)', async () => {
    const runFn = vi.fn().mockResolvedValue(undefined);
    // Simulates several turns completing back-to-back — this is exactly the
    // per-turn call pattern #1109 removes from opencode_stream_bridge.ts /
    // agent_runner.ts.
    scheduleIdleEvaluation(runFn);
    scheduleIdleEvaluation(runFn);
    scheduleIdleEvaluation(runFn);
    scheduleIdleEvaluation(runFn);

    await vi.advanceTimersByTimeAsync(1000);

    expect(runFn).toHaveBeenCalledTimes(1);
  });

  it('a sweep AFTER a previous one completes schedules again (not permanently coalesced)', async () => {
    const runFn = vi.fn().mockResolvedValue(undefined);
    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);

    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(2);
  });

  it('agent-server-memory-c4: never starts a second sweep while the first sweep is still running', async () => {
    let finishFirst!: () => void;
    const firstRun = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const runFn = vi.fn()
      .mockImplementationOnce(() => firstRun)
      .mockResolvedValue(undefined);

    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);

    // A second completed turn during the expensive scan must be coalesced.
    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);

    finishFirst();
    await firstRun;
    await vi.runAllTicks();

    // The completion observed during the first run already owns the one
    // follow-up timer; another completion coalesces into that same pass.
    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(2);
  });

  it('coalesces completions during a sweep into one delayed follow-up', async () => {
    let finishFirst!: () => void;
    const firstRun = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const runFn = vi.fn().mockImplementationOnce(() => firstRun).mockResolvedValue(undefined);

    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    scheduleIdleEvaluation(runFn);
    scheduleIdleEvaluation(runFn);
    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);

    finishFirst();
    await firstRun;
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(999);
    expect(runFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runFn).toHaveBeenCalledTimes(2);
  });

  it('releases the scheduler guard after a synchronous throw', async () => {
    const runFn = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => {
        throw new Error('synchronous boom');
      })
      .mockResolvedValue(undefined);

    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);

    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(2);
  });

  it('an old in-flight finalizer cannot corrupt scheduler state after a test reset', async () => {
    let finishOld!: () => void;
    const oldRun = new Promise<void>((resolve) => {
      finishOld = resolve;
    });
    const oldRunFn = vi.fn(() => oldRun);
    scheduleIdleEvaluation(oldRunFn);
    await vi.advanceTimersByTimeAsync(1000);
    scheduleIdleEvaluation(oldRunFn); // requests a follow-up in the old generation

    _resetIdleEvaluationForTests();
    const newRunFn = vi.fn().mockResolvedValue(undefined);
    scheduleIdleEvaluation(newRunFn);
    finishOld();
    await oldRun;
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(1000);

    expect(oldRunFn).toHaveBeenCalledTimes(1);
    expect(newRunFn).toHaveBeenCalledTimes(1);
  });

  it('never throws when the scheduled sweep rejects', async () => {
    const runFn = vi.fn().mockRejectedValue(new Error('boom'));
    expect(() => scheduleIdleEvaluation(runFn)).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(1);

    scheduleIdleEvaluation(runFn);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runFn).toHaveBeenCalledTimes(2);
  });

  it('defaults to the real evaluateHarvestedDrafts when no runFn is injected (production call shape)', async () => {
    // No draft/DB setup needed — under VITEST with no injected deps,
    // evaluateHarvestedDrafts() itself no-ops (isTestEnv guard). This proves
    // the DEFAULT parameter wiring (what agent_runner.ts / opencode_stream_
    // bridge.ts actually call) reaches the real function without throwing.
    expect(() => scheduleIdleEvaluation()).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
  });
});
