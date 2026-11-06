/**
 * 2026-07-11 incident — UNKNOWN IS NOT ZERO + the empty-body write invariant.
 *
 * On 2026-07-11, inside eight minutes, four of the user's hand-written skills
 * were emptied (descriptions preserved, bodies gone). One still carries the
 * reason verbatim in its `measure_reason`:
 *
 *     harvest-eval: disabled (score=0 < 40); unparseable score — treated as 0
 *
 * The judge could not be read, the parse coerced that to 0 — the BOTTOM of the
 * rubric — and the sub-threshold branch then disabled/rewrote the skill. These
 * tests pin BOTH halves of the fix:
 *
 *   1. an UNREADABLE score leaves a skill exactly as it is (no disable, no
 *      empty, no rewrite, no status change) while a GENUINE low score still
 *      does its job — otherwise the fix is just a disabled feature;
 *   2. the write boundary itself REFUSES to replace a non-empty body with an
 *      empty one, so any future caller with the same class of bug is stopped
 *      before it reaches the user's content.
 *
 * Every filesystem-touching describe redirects RHYTHM_MANAGED_SKILLS_DIR at a
 * fresh temp dir, so the real ~/.config/opencode/skills is unreachable.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import {
  writeManagedSkill,
  writeDraftManagedSkill,
  restoreManagedSkillBytes,
  readManagedSkillBody,
  readDraftSkill,
  listDisabledSkillNames,
  managedSkillsRoot,
  slugForSkillName,
  draftsRoot,
  EmptyBodyOverwriteBlockedError,
} from '../services/rhythm_managed_skills';
import { evaluateHarvestedDrafts, _resetIdleEvaluationForTests } from '../services/harvested_skill_evaluator';
import { createBodyHumanFixture, type BodyHumanFixture } from './helpers/body_human_fixture';
import { prepareLegacyGeneratedSkillReview } from '../services/generated_skill_review_preparation';
import { applyExactOrgProposalBody } from '../services/org_proposal_body_writer';
import { revertProposal } from '../services/org_proposal_apply';

// Close only unrelated engine transport; actual SQLite, private files, signed
// human authority, durable central claim and target writers remain real.
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false,
  reloadSkills: vi.fn(async () => undefined), reloadConfig: vi.fn(async () => undefined), listSkills: vi.fn(async () => []) }, opencodeSessionMap: new Map() }));
import { measureAppliedSkill, candidateHash } from '../services/skill_measurement';
import {
  parseScoreResponse,
  scoreSkillBody,
  type ScoreCall,
  type RewriteCall,
} from '../services/skill_refiner';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** A judge whose answer could not be read at all. */
const unknownScorer: ScoreCall = async () => ({
  score: 0,
  reason: 'unparseable score — score UNKNOWN',
  unknown: true,
});

/** A judge that genuinely graded the body — 0 here means "this body is bad". */
const genuineScorer = (score: number): ScoreCall => async () => ({
  score,
  reason: `genuinely scored ${score}`,
});

function usesReturning(map: Record<string, number>): () => Map<string, number> {
  return () => new Map(Object.entries(map));
}

const noopReload = async () => undefined;

// ═══════════════════════════════════════════════════════════════════════════
// 1. The parse layer: unknown is a distinct outcome from a real 0.
// ═══════════════════════════════════════════════════════════════════════════

describe('2026-07-11 incident parse layer — unknown vs a genuine zero', () => {
  it('an unparseable response is UNKNOWN, not zero', () => {
    expect(parseScoreResponse('no number here').unknown).toBe(true);
    expect(parseScoreResponse('').unknown).toBe(true);
  });

  it('a real 0 from the judge is NOT unknown (the rubric floor is a valid verdict)', () => {
    const r = parseScoreResponse('0 the body is off-topic and contradicts the purpose');
    expect(r.score).toBe(0);
    expect(r.unknown).toBeUndefined();
  });

  it('a parseable score keeps its exact shape (no stray unknown key)', () => {
    expect(parseScoreResponse('82 clear and complete')).toEqual({
      score: 82,
      reason: 'clear and complete',
    });
  });

  it('a thrown scorer is UNKNOWN, not zero', async () => {
    const r = await scoreSkillBody({ name: 'x' }, 'body', async () => {
      throw new Error('judge unavailable');
    });
    expect(r.unknown).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. harvested_skill_evaluator — the branch that destroyed the four skills.
// ═══════════════════════════════════════════════════════════════════════════

describe('2026-07-11 incident harvest-eval Unit 3 — unknown score never destroys a skill', () => {
  let db: Database.Database;
  let previousDb: Database.Database | null;
  let h: BodyHumanFixture;

  const BODY = '# hand-written\n\nThe user spent real time on this procedure.\n';

  beforeEach(async () => {
    db = makeDb(); previousDb = setDb(db);
    h = await createBodyHumanFixture();
    _resetIdleEvaluationForTests();
  });
  afterEach(() => {
    _resetIdleEvaluationForTests(); h.dispose(); setDb(previousDb); db.close();
  });
  const recommendation = async (name: string) => {
    const proposal = (await h.proposals.listProposedAsync()).find(row => row.targetRef === `skill:${name}`);
    expect(proposal).toBeDefined();
    return proposal!;
  };
  async function prepareAndApplyLegacy(name: string, action: 'promote-legacy' | 'replace-legacy' | 'disable-legacy', replacementBody?: string) {
    const proposal = await recommendation(name);
    const prepared = await prepareLegacyGeneratedSkillReview(proposal.id, h.actorId, {
      action, proposalRevision: proposal.revision,
      ...(action === 'replace-legacy' ? { replacementBody } : {}),
    });
    const applied = await h.apply(prepared);
    const receipt = JSON.parse(applied.beforeSnapshotJson!).generatedSkillPublication;
    expect(receipt).toMatchObject({ action, outcome: 'committed', sourceOwnerUserId: h.actorId, implicitProfileGrant: false });
    return { prepared, receipt };
  }

  function seedDraft(name: string): string {
    writeDraftManagedSkill({
      name,
      description: `about ${name}`,
      body: BODY,
      sourceSessionId: h.source.id,
      confidence: 0.7,
    });
    return join(draftsRoot(), slugForSkillName(name), 'SKILL.md');
  }

  it('REGRESSION: an unparseable score leaves the draft byte-for-byte untouched', async () => {
    const location = seedDraft('daily-email-triage');
    const before = readFileSync(location);

    const summary = await evaluateHarvestedDrafts({
      ownerUserId: h.actorId,
      scorer: unknownScorer,
      countUses: usesReturning({ 'daily-email-triage': 3 }),
      reload: noopReload,
      now: () => '2026-07-11T22:52:40.000Z',
      proposalsRepo: new AgentOrgProposalsRepository(),
    });

    // Nothing was decided, so nothing was written.
    expect(summary).toMatchObject({
      evaluated: 0,
      kept: 0,
      disabled: 0,
      rewriteNeeded: 0,
      scoreUnknown: 1,
      harvesterSignalCreated: false,
    });
    expect(readFileSync(location).equals(before)).toBe(true);

    const draft = readDraftSkill('daily-email-triage');
    expect(draft?.body).toBe(BODY.trim());
    expect(draft?.body.length).toBeGreaterThan(0);
    // Still draft; only a settled unknown assessment may spend one later evidence retry.
    expect(draft?.frontmatter.status).toBe('draft');
    expect(listDisabledSkillNames()).toEqual([]);
  });

  it('a later readable pass records evidence, then a separate signed human decision promotes', async () => {
    const location = seedDraft('daily-dev-summary');
    const original = readFileSync(location);
    const deps = {
      ownerUserId: h.actorId,
      countUses: usesReturning({ 'daily-dev-summary': 3 }),
      reload: noopReload,
      now: () => '2026-07-11T22:58:53.000Z',
      proposalsRepo: new AgentOrgProposalsRepository(),
    };
    const first = await evaluateHarvestedDrafts({ ...deps, scorer: unknownScorer });
    expect(first.scoreUnknown).toBe(1);
    const firstReview = JSON.parse((await recommendation('daily-dev-summary')).provenanceJson!).review;

    const second = await evaluateHarvestedDrafts({ ...deps, scorer: genuineScorer(85) });
    expect(second).toMatchObject({ evaluated: 1, kept: 0, disabled: 0, rewriteNeeded: 0, scoreUnknown: 0 });
    expect(readFileSync(location)).toEqual(original);
    expect(readDraftSkill('daily-dev-summary')?.frontmatter.status).toBe('draft');
    expect(JSON.parse((await recommendation('daily-dev-summary')).provenanceJson!).review).toMatchObject({
      attemptKey: firstReview.attemptKey, initialOutcome: firstReview, score: 85, retry: { ordinal: 1, status: 'complete' },
    });
    const { prepared, receipt } = await prepareAndApplyLegacy('daily-dev-summary', 'promote-legacy');
    const reviewed = JSON.parse(prepared.changeJson!).generatedSkillReview;
    const managed = join(managedSkillsRoot(), slugForSkillName('daily-dev-summary'), 'SKILL.md');
    expect(readFileSync(managed)).toEqual(Buffer.from(reviewed.reviewedFileBase64, 'base64'));
    expect(readManagedSkillBody('daily-dev-summary')).toBe(BODY.trim());
    expect(new AgentSkillsRepository().list().find(row => row.title === 'daily-dev-summary')?.status).toBe('active');
    expect(readDraftSkill('daily-dev-summary')).toBeNull();
    expect(readFileSync(join(receipt.root.path, receipt.archiveRelativePath))).toEqual(original);
  });

  it('FEATURE STILL WORKS: a genuine disable-tier score supports a signed disable + exact archive', async () => {
    const location = seedDraft('genuinely-bad');
    const original = readFileSync(location);
    const summary = await evaluateHarvestedDrafts({
      ownerUserId: h.actorId,
      scorer: genuineScorer(5),
      countUses: usesReturning({ 'genuinely-bad': 3 }),
      reload: noopReload,
      now: () => '2026-07-11T23:00:00.000Z',
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(summary).toMatchObject({ evaluated: 1, disabled: 0, scoreUnknown: 0 });
    expect(readFileSync(location)).toEqual(original);
    expect(JSON.parse((await recommendation('genuinely-bad')).provenanceJson!).review).toMatchObject({ score: 5, recommendation: 'review-rewrite-or-disable' });
    const { receipt } = await prepareAndApplyLegacy('genuinely-bad', 'disable-legacy');
    expect(readDraftSkill('genuinely-bad')).toBeNull();
    expect(readFileSync(join(receipt.root.path, receipt.archiveRelativePath))).toEqual(original);
    expect(receipt.archiveRelativePath.endsWith('.skill-disabled')).toBe(true);
    expect(new AgentSkillsRepository().list().find(row => row.title === 'genuinely-bad')?.status).toBe('disabled');
  });

  it('FEATURE STILL WORKS: a genuine mid-tier score recommends rewrite, then human replaces explicitly', async () => {
    const location = seedDraft('genuinely-mediocre');
    const original = readFileSync(location);
    const summary = await evaluateHarvestedDrafts({
      ownerUserId: h.actorId,
      scorer: genuineScorer(45),
      rewriter: (async (_p, body) => body) as RewriteCall,
      countUses: usesReturning({ 'genuinely-mediocre': 3 }),
      reload: noopReload,
      now: () => '2026-07-11T23:00:00.000Z',
      proposalsRepo: new AgentOrgProposalsRepository(),
    });
    expect(summary).toMatchObject({ evaluated: 1, rewriteNeeded: 0, scoreUnknown: 0 });
    expect(readFileSync(location)).toEqual(original);
    expect(readDraftSkill('genuinely-mediocre')?.frontmatter.status).toBe('draft');
    expect(JSON.parse((await recommendation('genuinely-mediocre')).provenanceJson!).review).toMatchObject({ score: 45, recommendation: 'review-rewrite-or-disable' });
    const replacement = '# Explicit reviewed replacement\n\nDo this exact improved procedure.\n';
    const { prepared, receipt } = await prepareAndApplyLegacy('genuinely-mediocre', 'replace-legacy', replacement);
    expect(readFileSync(join(managedSkillsRoot(), slugForSkillName('genuinely-mediocre'), 'SKILL.md')))
      .toEqual(Buffer.from(JSON.parse(prepared.changeJson!).generatedSkillReview.reviewedFileBase64, 'base64'));
    expect(readManagedSkillBody('genuinely-mediocre')).toBe(replacement.trim());
    expect(readFileSync(join(receipt.root.path, receipt.archiveRelativePath))).toEqual(original);
  });

  it('Unit 5: an unknown rewrite judge neither rewrites nor burns the one-shot attempt', async () => {
    // Seed a draft already flagged rewrite-needed with a recorded baseline.
    writeDraftManagedSkill({
      name: 'monthly-gc-report',
      description: 'monthly report',
      body: BODY,
      sourceSessionId: h.source.id,
      confidence: 0.7,
      status: 'rewrite-needed',
      evaluatedAt: '2026-07-11T22:57:15.000Z',
      postScore: 45,
      measureReason: 'flagged',
    });
    const location = join(draftsRoot(), slugForSkillName('monthly-gc-report'), 'SKILL.md');
    const before = readFileSync(location);

    await evaluateHarvestedDrafts({
      ownerUserId: h.actorId,
      scorer: unknownScorer,
      rewriter: (async () => '# a shiny new body\n\nrewritten\n') as RewriteCall,
      countUses: usesReturning({}),
      reload: noopReload,
      proposalsRepo: new AgentOrgProposalsRepository(),
    });

    expect(readFileSync(location).equals(before)).toBe(true);
    const draft = readDraftSkill('monthly-gc-report');
    expect(draft?.body).toBe(BODY.trim());
    expect(draft?.frontmatter.status).toBe('rewrite-needed');
    // The cap marker must NOT be stamped — a judge outage cannot consume the
    // draft's single lifetime rewrite attempt.
    expect(draft?.frontmatter.rewriteAttemptedAt).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. The write-boundary invariant: empty never replaces non-empty.
// ═══════════════════════════════════════════════════════════════════════════

describe('2026-07-11 incident write boundary — an empty body never overwrites a non-empty one', () => {
  let savedManagedDir: string | undefined;
  let tempDir: string;

  const BODY = '# real\n\nreal content the user wrote\n';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'rhythm-1317-write-'));
    savedManagedDir = process.env.RHYTHM_MANAGED_SKILLS_DIR;
    process.env.RHYTHM_MANAGED_SKILLS_DIR = tempDir;
  });

  afterEach(() => {
    if (savedManagedDir === undefined) delete process.env.RHYTHM_MANAGED_SKILLS_DIR;
    else process.env.RHYTHM_MANAGED_SKILLS_DIR = savedManagedDir;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writeManagedSkill refuses an empty body over existing content', () => {
    writeManagedSkill({ name: 'keeper', body: BODY });
    expect(() => writeManagedSkill({ name: 'keeper', body: '' })).toThrow(
      EmptyBodyOverwriteBlockedError,
    );
    expect(() => writeManagedSkill({ name: 'keeper', body: '   \n\n  ' })).toThrow(
      EmptyBodyOverwriteBlockedError,
    );
    expect(readManagedSkillBody('keeper')).toBe(BODY.trim());
  });

  it('writeDraftManagedSkill refuses an empty body over existing content', () => {
    const draft = {
      name: 'draft-keeper',
      description: 'd',
      sourceSessionId: 's',
      confidence: 0.5,
    };
    writeDraftManagedSkill({ ...draft, body: BODY });
    expect(() => writeDraftManagedSkill({ ...draft, body: '' })).toThrow(
      EmptyBodyOverwriteBlockedError,
    );
    expect(readDraftSkill('draft-keeper')?.body).toBe(BODY.trim());
  });

  it('restoreManagedSkillBytes refuses a restore of literally nothing', () => {
    writeManagedSkill({ name: 'restore-keeper', body: BODY });
    // A caller with no snapshot at all synthesizes '' — the 2026-07-11 class of
    // bug (`prior?.body ?? restored.body ?? ''`).
    expect(() => restoreManagedSkillBytes('restore-keeper', Buffer.alloc(0))).toThrow(
      EmptyBodyOverwriteBlockedError,
    );
    expect(() => restoreManagedSkillBytes('restore-keeper', '   \n')).toThrow(
      EmptyBodyOverwriteBlockedError,
    );
    expect(readManagedSkillBody('restore-keeper')).toBe(BODY.trim());
  });

  it('LEGITIMATE: a byte-exact rollback to a frontmatter-only snapshot still works', () => {
    // Issue #1082 contract c4: a skill whose file legitimately holds only
    // frontmatter must be restorable to exactly that. The invariant guards
    // SYNTHESIZED emptiness, not a real snapshot that happens to have no body.
    writeManagedSkill({ name: 'was-frontmatter-only', body: BODY });
    const snapshot = '---\nname: was-frontmatter-only\n---\n\n';
    expect(() => restoreManagedSkillBytes('was-frontmatter-only', snapshot)).not.toThrow();
    expect(readManagedSkillBody('was-frontmatter-only')).toBe('');
  });

  it('LEGITIMATE: an empty→content write still succeeds', () => {
    // A file that exists but whose body is empty is not content worth keeping.
    const dir = join(managedSkillsRoot(), slugForSkillName('was-empty'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: was-empty\n---\n\n', 'utf8');
    expect(readManagedSkillBody('was-empty')).toBe('');

    writeManagedSkill({ name: 'was-empty', body: BODY });
    expect(readManagedSkillBody('was-empty')).toBe(BODY.trim());
  });

  it('LEGITIMATE: a first write and a content→content overwrite still succeed', () => {
    writeManagedSkill({ name: 'brand-new', body: BODY });
    expect(readManagedSkillBody('brand-new')).toBe(BODY.trim());
    writeManagedSkill({ name: 'brand-new', body: '# v2\n\nbetter\n' });
    expect(readManagedSkillBody('brand-new')).toBe('# v2\n\nbetter');
  });

  it('LEGITIMATE: an empty body for a name with no file on disk is not blocked', () => {
    expect(() => writeManagedSkill({ name: 'never-existed', body: '' })).not.toThrow();
    expect(existsSync(join(managedSkillsRoot(), slugForSkillName('never-existed'), 'SKILL.md'))).toBe(
      true,
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. skill_measurement — an unknown BASELINE must not manufacture a "keep".
// ═══════════════════════════════════════════════════════════════════════════

describe('2026-07-11 incident skill_measurement — unknown score never decides "keep"', () => {
  let repo: AgentSkillsRepository;
  let db: Database.Database;
  let previousDb: Database.Database | null;
  let h: BodyHumanFixture;

  beforeEach(async () => {
    db = makeDb(); previousDb = setDb(db);
    h = await createBodyHumanFixture();
    h.registerProposalApplier('refine-skill', applyExactOrgProposalBody);
    repo = new AgentSkillsRepository();
  });
  afterEach(() => { h.dispose(); setDb(previousDb); db.close(); });

  async function seedAppliedBody(name: string) {
    const created = repo.create({ title: name, description: `desc ${name}`, body: 'BASE body',
      confidence: 0.7, status: 'measuring', appliedForName: name, baseVersion: 1,
      isExternal: 0, measureReason: `hash:${candidateHash('REVISED body')}` });
    // A real legacy baseline is data, never application/rollback authority.
    // Save that baseline before the explicit human proposal changes anything.
    repo.reviseInPlace(created.id, { body: 'BASE body' }, 'fixture-prior-baseline');
    writeManagedSkill({ name, description: `desc ${name}`, body: 'BASE body' });
    const file = join(managedSkillsRoot(), slugForSkillName(name), 'SKILL.md');
    const original = readFileSync(file), prior = repo.getById(created.id)!;
    const proposed = await h.persist({ kind: 'refine-skill', risk: 'high', ownerUserId: h.actorId,
      targetRef: `skill:${created.id}`, title: `Review exact ${name} body`,
      changeJson: JSON.stringify({ skillId: created.id, priorBody: 'BASE body', revisedBody: 'REVISED body' }),
      provenanceJson: JSON.stringify({ sourceSessionId: h.source.id }) });
    const result = await h.apply(proposed);
    expect(JSON.parse(result.beforeSnapshotJson!).bodyReceipt).toMatchObject({ phase: 'committed' });
    expect(readManagedSkillBody(name)).toBe('REVISED body');
    expect(repo.getById(created.id)?.body).toBe('REVISED body');
    return { skill: repo.getById(created.id)!, proposalId: proposed.id, file, original, prior };
  }

  it('REGRESSION: unknown BASELINE never keeps; a fresh signed human rollback restores exact prior body', async () => {
    const { skill, proposalId, file, original, prior } = await seedAppliedBody('unknown-baseline');
    // Unknown is null evidence, never manufactured zero or an automatic restore.
    const scorer: ScoreCall = async (_p, body) => body === 'BASE body'
      ? { score: 0, reason: 'unparseable', unknown: true } : { score: 55, reason: 'ok' };
    const write = vi.fn(), remove = vi.fn(), beforeMeasure = readFileSync(file);
    const outcome = await measureAppliedSkill(skill, { repo, scorer,
      reload: vi.fn().mockResolvedValue([]), write, remove });
    expect(outcome).toBe('awaiting-human');
    expect(readFileSync(file)).toEqual(beforeMeasure);
    expect(write).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    const held = repo.getById(skill.id)!;
    expect(held).toMatchObject({ status: 'measuring', body: 'REVISED body', baselineScore: null, postScore: 55 });
    expect(held.measureReason).toContain('score UNKNOWN');

    const current = (await h.proposals.findByIdAsync(proposalId))!;
    const rollbackAuthority = await h.human.rollbackAuthority(current);
    expect(await revertProposal(current, { rollbackAuthority })).toBe('reverted');
    const after = repo.getById(skill.id)!;
    expect(after.status).toBe(prior.status); // Exact prior status, never invented sidecar 'reverted'.
    expect(after.body).toBe('BASE body');
    expect(readFileSync(file)).toEqual(original);
    expect(after.baselineScore).toBeNull(); expect(after.postScore).toBe(55);
    expect(after.measureReason).toBe(held.measureReason);
    expect((await h.proposals.findByIdAsync(proposalId))?.status).toBe('reverted');
  });

  it('FEATURE STILL WORKS: two readable scores still keep a real improvement', async () => {
    const { skill, file } = await seedAppliedBody('real-improvement');
    const before = readFileSync(file);
    const scorer: ScoreCall = async (_p, body) => body === 'BASE body'
      ? { score: 40, reason: 'meh' } : { score: 80, reason: 'better' };
    const write = vi.fn(), remove = vi.fn();
    const outcome = await measureAppliedSkill(skill, { repo, scorer,
      reload: vi.fn().mockResolvedValue([]), write, remove });
    expect(outcome).toBe('kept');
    const after = repo.getById(skill.id)!;
    expect(after.status).toBe('active'); expect(after.baselineScore).toBe(40); expect(after.postScore).toBe(80);
    expect(after.body).toBe('REVISED body'); expect(readFileSync(file)).toEqual(before);
    expect(write).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  });

  it('refuses to "restore" an empty prior body over a live file', async () => {
    // Historical sidecar with no recorded prior body is not a fabricated signed
    // receipt. It remains held; the actual current file must survive unchanged.
    const created = repo.create({ title: 'file-authored', description: 'd',
      body: null as unknown as string, confidence: 0.7, status: 'active' });
    repo.reviseInPlace(created.id, { body: 'REVISED body' }, 'historical-applied');
    repo.update(created.id, { status: 'measuring', appliedForName: 'file-authored', baseVersion: 1, isExternal: 0 });
    writeManagedSkill({ name: 'file-authored', body: 'REVISED body' });
    const file = join(managedSkillsRoot(), slugForSkillName('file-authored'), 'SKILL.md'), before = readFileSync(file);
    const skill = repo.getById(created.id)!, write = vi.fn(), remove = vi.fn();
    const outcome = await measureAppliedSkill(skill, { repo, scorer: genuineScorer(10),
      reload: vi.fn().mockResolvedValue([]), write, remove });
    expect(outcome).toBe('awaiting-human');
    expect(write).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(readFileSync(file)).toEqual(before); expect(repo.getById(created.id)?.body).toBe('REVISED body');
    expect(repo.getById(created.id)?.measureReason).toContain('[human-rollback-held]');
  });
});
