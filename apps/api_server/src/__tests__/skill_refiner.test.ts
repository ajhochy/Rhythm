/**
 * P5-2 — skill_refiner tests (injected judge + injected repo, no real model).
 *
 * Covers the quality-bar decision + apply:
 *   - judge 'better' + confidence >= existing → reviseInPlace called, version bumped.
 *   - judge 'worse'/'equal' → existing unchanged (fail-closed).
 *   - judge throws → existing unchanged, no throw.
 *   - candidate confidence < existing → kept (judge not consulted).
 *   - no matching skill → 'no-match' (caller drafts new).
 *   - under VITEST with NO injected judge → 'skipped', zero writes.
 *   - parseJudgeResponse fail-closed parsing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createSkillPolicyHumanFixture, type SkillPolicyHumanFixture } from './helpers/skill_policy_human_fixture';
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false, reloadSkills: vi.fn(async () => []), reloadConfig: vi.fn(async () => true) } }));

import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import {
  parseJudgeResponse,
  parseScoreResponse,
  scoreSkillBody,
  refineExistingSkill,
  isSameSkill,
  type JudgeResult,
  type RefineCandidate,
  type ScoreCall,
} from '../services/skill_refiner';
import type { ApplyCandidate, ApplyOutcome } from '../services/skill_apply';

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

const better = (): JudgeResult => ({ verdict: 'better', reason: 'clearer steps' });
const worse = (): JudgeResult => ({ verdict: 'worse', reason: 'loses detail' });
const equal = (): JudgeResult => ({ verdict: 'equal', reason: 'no change' });

describe('skill_refiner.parseJudgeResponse (fail-closed)', () => {
  it('maps a leading "better" to better', () => {
    expect(parseJudgeResponse('better — more complete').verdict).toBe('better');
    expect(parseJudgeResponse('Better.').verdict).toBe('better');
  });
  it('maps a leading "worse" to worse', () => {
    expect(parseJudgeResponse('worse, drops a step').verdict).toBe('worse');
  });
  it('maps anything else (incl. "not better") to equal', () => {
    expect(parseJudgeResponse('not better than the original').verdict).toBe('equal');
    expect(parseJudgeResponse('equal').verdict).toBe('equal');
    expect(parseJudgeResponse('').verdict).toBe('equal');
    expect(parseJudgeResponse('the candidate is roughly the same').verdict).toBe('equal');
  });
});

describe('skill_refiner.parseScoreResponse (#795 purpose-anchored, fail-closed)', () => {
  it('parses a leading integer and clamps to 0..100', () => {
    expect(parseScoreResponse('72 solid coverage').score).toBe(72);
    expect(parseScoreResponse('120').score).toBe(100);
    expect(parseScoreResponse('-3').score).toBe(0);
  });
  it('unparseable → 0', () => {
    expect(parseScoreResponse('great skill!').score).toBe(0);
    expect(parseScoreResponse('').score).toBe(0);
  });
});

describe('skill_refiner.scoreSkillBody (#795 — compares body, never throws)', () => {
  it('passes the body to the scorer and returns its score', async () => {
    const scorer: ScoreCall = vi.fn(async (_purpose, body) => ({
      score: body === 'good body' ? 88 : 10,
      reason: 'ok',
    }));
    const purpose = { name: 'send-email', description: 'd', whenToUse: 'w' };
    expect((await scoreSkillBody(purpose, 'good body', scorer)).score).toBe(88);
    expect((await scoreSkillBody(purpose, 'bad body', scorer)).score).toBe(10);
    expect(scorer).toHaveBeenCalledTimes(2);
  });
  it('a thrown scorer is mapped to a fail-closed score of 0', async () => {
    const scorer: ScoreCall = async () => {
      throw new Error('boom');
    };
    const result = await scoreSkillBody({ name: 'x' }, 'body', scorer);
    expect(result.score).toBe(0);
  });
});

describe('skill_refiner.isSameSkill', () => {
  const exist = (title: string) =>
    ({ id: 'x', title, status: 'published', confidence: 0.5 } as never);
  it('matches identical titles', () => {
    expect(isSameSkill({ title: 'Send weekly email', confidence: 0.5 }, exist('Send weekly email'))).toBe(true);
  });
  it('matches substring titles', () => {
    expect(isSameSkill({ title: 'Send the weekly email now', confidence: 0.5 }, exist('weekly email'))).toBe(true);
  });
  it('rejects unrelated titles', () => {
    expect(isSameSkill({ title: 'Book a facility room', confidence: 0.5 }, exist('Send weekly email'))).toBe(false);
  });
});

describe('skill_refiner.refineExistingSkill', () => {
  let repo: AgentSkillsRepository;
  let fixture: SkillPolicyHumanFixture;
  const REAL_VITEST = process.env.VITEST;
  const REAL_NODE = process.env.NODE_ENV;

  beforeEach(async () => {
    setDb(makeDb());
    fixture = await createSkillPolicyHumanFixture();
    repo = new AgentSkillsRepository();
    // Lift the test guard so the real branch logic runs; the INJECTED judge
    // guarantees no model is hit. Restored in afterEach.
    delete process.env.VITEST;
    process.env.NODE_ENV = 'development';
  });

  afterEach(() => {
    fixture.dispose();
    if (REAL_VITEST === undefined) delete process.env.VITEST;
    else process.env.VITEST = REAL_VITEST;
    if (REAL_NODE === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = REAL_NODE;
  });

  const candidate = (over: Partial<RefineCandidate> = {}): RefineCandidate => ({
    title: 'Send the weekly staff email',
    description: 'A clearer, more complete description',
    confidence: 0.8,
    ...over,
  });

  async function queued(source = 'auto-refined') {
    const rows = await fixture.queued(candidate().title); expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'proposed', ownerUserId: fixture.ownerId, kind: 'refine-skill' });
    expect(JSON.parse(rows[0].provenanceJson!)).toMatchObject({ source: 'automatic-skill-review', humanReviewRequired: true, sourceSessionId: fixture.sourceId, generatedBy: source, confidence: 0.8 });
    expect(JSON.parse(rows[0].changeJson!)).toMatchObject({ skillName: candidate().title, priorBody: '# Old exact body', revisedBody: expect.stringContaining(candidate().title) });
    expect(repo.findByTitle(candidate().title)?.description).toBe('old');
    expect(repo.findByTitle(candidate().title)?.version).toBe(1);
  }

  // #794 — the apply step is now over the LIVE engine skill set, not the DB row.
  // Inject a double so the refiner's decision logic is tested without a real
  // SKILL.md write or engine call. The default outcome reports a managed apply.
  const applied = (outcome: ApplyOutcome = 'applied-managed') =>
    vi.fn(async (_candidate: ApplyCandidate): Promise<ApplyOutcome> => outcome);

  it('judge "better" + confidence >= existing → queues exact owned review without applying', async () => {
    repo.create({
      title: 'Send the weekly staff email',
      description: 'old',
      confidence: 0.7,
      status: 'published',
    });

    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => better(),
      applyToEngine,
    });
    expect(result).toBe('proposed');
    await queued();
    expect(applyToEngine).not.toHaveBeenCalled();

  });

  it('an injected external auto-apply success cannot replace an owned human review', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => better(),
      applyToEngine: applied('applied-external-fork'),
    });
    expect(result).toBe('proposed');
    await queued();
  });

  it('teacher-refined source override is retained in the owned review provenance', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => better(),
      source: 'teacher-refined',
      applyToEngine,
    });
    expect(applyToEngine).not.toHaveBeenCalled();
    await queued('teacher-refined');
  });

  it('apply outcome "no-target" → kept (live set lacks the name)', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => better(),
      applyToEngine: applied('no-target'),
    });
    expect(result).toBe('kept');
  });

  it('judge "worse" → existing unchanged, apply never called', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => worse(),
      applyToEngine,
    });
    expect(result).toBe('kept');
    expect(applyToEngine).not.toHaveBeenCalled();
  });

  it('judge "equal" → existing unchanged, apply never called', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => equal(),
      applyToEngine,
    });
    expect(result).toBe('kept');
    expect(applyToEngine).not.toHaveBeenCalled();
  });

  it('judge throws → existing unchanged, no throw, apply never called', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => {
        throw new Error('boom');
      },
      applyToEngine,
    });
    expect(result).toBe('kept');
    expect(applyToEngine).not.toHaveBeenCalled();
  });

  it('candidate confidence < existing → kept WITHOUT consulting judge or apply', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.9 });
    const judge = vi.fn(async () => better());
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    const result = await refineExistingSkill(candidate({ confidence: 0.5 }), {
      repo,
      judge,
      applyToEngine,
    });
    expect(result).toBe('kept');
    expect(judge).not.toHaveBeenCalled();
    expect(applyToEngine).not.toHaveBeenCalled();
  });

  it('no matching skill → no-match (caller drafts new), apply never called', async () => {
    repo.create({ title: 'Completely different thing about facilities', confidence: 0.7 });
    const applyToEngine = applied();
    const result = await refineExistingSkill(
      candidate({ title: 'Send the weekly staff email' }),
      { repo, judge: async () => better(), getRelevant: () => [], applyToEngine },
    );
    expect(result).toBe('no-match');
    expect(applyToEngine).not.toHaveBeenCalled();
  });

  it('matches by title even when getRelevant returns nothing → queues exact review', async () => {
    repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    fixture.seed(candidate().title, '# Old exact body\n', 'old');
    const applyToEngine = applied();
    const result = await refineExistingSkill(candidate(), {
      sourceSessionId: fixture.sourceId,
      repo,
      judge: async () => better(),
      getRelevant: () => [], // title match should still win
      applyToEngine,
    });
    expect(result).toBe('proposed');
    await queued();
    expect(applyToEngine).not.toHaveBeenCalled();
  });
});

describe('skill_refiner.refineExistingSkill — test/postgres guards', () => {
  it('under VITEST with NO injected judge → skipped, zero writes', async () => {
    // VITEST is set by the runner; do NOT inject a judge → hard skip.
    setDb(makeDb());
    const repo = new AgentSkillsRepository();
    const existing = repo.create({ title: 'Send the weekly staff email', description: 'old', confidence: 0.7 });
    const result = await refineExistingSkill(
      { title: 'Send the weekly staff email', description: 'new', confidence: 0.9 },
      { repo },
    );
    expect(result).toBe('skipped');
    const after = repo.getById(existing.id)!;
    expect(after.version).toBe(1);
    expect(after.description).toBe('old');
    expect(repo.listVersions(existing.id)).toHaveLength(0);
  });
});
