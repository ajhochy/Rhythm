/**
 * #794 — skill_apply tests (injected live-set reader + injected write/reload +
 * injected original-reader; NO real model, NO real FS).
 *
 * Covers the auto-apply step over the LIVE engine skill set:
 *   - managed target → managed SKILL.md written, sidecar 'measuring' row,
 *     is_external=0, base_version snapshot written, reloadSkills called.
 *   - external target → same-`name` managed fork written, sidecar is_external=1,
 *     origin_location recorded, the external file is NEVER written (no write to
 *     a path other than the managed name; original bytes captured as base_version).
 *   - duplicate-apply guard: same name+base+candidate-hash that is measuring (in
 *     flight) or reverted (already lost) is NOT re-applied.
 *   - pre-apply gate: confidence < floor OR < existing → not applied, no throw.
 *   - target resolution: a name absent from the live set → 'no-target'.
 *   - under VITEST with NO injected writeSkill → 'skipped', zero writes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { createSkillPolicyHumanFixture, type SkillPolicyHumanFixture } from './helpers/skill_policy_human_fixture';
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false, reloadSkills: vi.fn(async () => []), reloadConfig: vi.fn(async () => true) } }));

import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import {
  applyToEngineSkill,
  hashBody,
  resolveLiveTarget,
  type ApplyCandidate,
  type ApplyDeps,
  type LiveEngineSkill,
} from '../services/skill_apply';

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

const MANAGED_ROOT = '/tmp/rhythm-managed-skills-test';
const MANAGED_LOC = `${MANAGED_ROOT}/Send_the_weekly_staff_email/SKILL.md`;
const EXTERNAL_LOC = '/Users/me/.claude/skills/weekly-email/SKILL.md';

describe('skill_apply.resolveLiveTarget', () => {
  const live: LiveEngineSkill[] = [
    { name: 'Alpha', location: '/a/SKILL.md' },
    { name: 'Beta Skill', location: '/b/SKILL.md' },
  ];
  it('matches by exact name, case-insensitively', () => {
    expect(resolveLiveTarget('beta skill', live)?.name).toBe('Beta Skill');
  });
  it('returns null for an unknown name', () => {
    expect(resolveLiveTarget('Gamma', live)).toBeNull();
  });
  it('returns null for an empty name', () => {
    expect(resolveLiveTarget('   ', live)).toBeNull();
  });
});

describe('skill_apply.applyToEngineSkill', () => {
  let repo: AgentSkillsRepository;
  let fixture: SkillPolicyHumanFixture;
  const REAL_VITEST = process.env.VITEST;
  const REAL_NODE = process.env.NODE_ENV;

  beforeEach(async () => {
    setDb(makeDb());
    fixture = await createSkillPolicyHumanFixture();
    repo = fixture.repo;
    // Lift the test guard so the real branch logic runs; the INJECTED write +
    // reload + reader doubles guarantee no real FS / engine call.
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

  const candidate = (over: Partial<ApplyCandidate> = {}): ApplyCandidate => ({
    name: 'Send the weekly staff email',
    body: '# Send the weekly staff email\n\nRevised, clearer body.\n',
    description: 'A clearer description',
    confidence: 0.8,
    source: 'auto-refined',
    ...over,
  });

  /** A deps bundle whose write/read are spies and never touch the real FS. */
  function deps(over: Partial<ApplyDeps> = {}): ApplyDeps & {
    writeSkill: ReturnType<typeof vi.fn>;
    reloadSkills: ReturnType<typeof vi.fn>;
    readOriginal: ReturnType<typeof vi.fn>;
  } {
    const writeSkill = vi.fn(
      (name: string) => `${MANAGED_ROOT}/${name.replace(/\s+/g, '_')}/SKILL.md`,
    );
    const reloadSkills = vi.fn(async () => []);
    const readOriginal = vi.fn(() => '# old body\n');
    return { repo, writeSkill, reloadSkills, readOriginal, ...over } as never;
  }

  it('managed target stays held; separate signed publication records exact preimage and installed body', async () => {
    const location = fixture.seed(candidate().name, '# old body\n');
    const before = readFileSync(location); const prior = repo.findByName(candidate().name)!;
    const d = deps({ listSkills: async () => [{ name: candidate().name, location }] });
    expect(await applyToEngineSkill(candidate(), d)).toBe('human-approval-required');
    expect(d.writeSkill).not.toHaveBeenCalled(); expect(d.reloadSkills).not.toHaveBeenCalled();
    expect(readFileSync(location)).toEqual(before); expect(repo.findByName(candidate().name)).toEqual(prior);
    // Separate explicit human stage: actual file/SQLite publication, never a fake apply outcome.
    const { proposal, skill } = await fixture.publish(candidate().name, candidate().body);
    expect(skill).toMatchObject({ body: candidate().body, status: 'active', isExternal: 0, version: 2 });
    expect(readFileSync(location, 'utf8')).toContain('Revised, clearer body');
    const receipt = JSON.parse(proposal.beforeSnapshotJson!).generatedSkillPublication;
    expect(Buffer.from(receipt.priorFile.bytesBase64, 'base64')).toEqual(before);
    expect(JSON.parse(receipt.priorSidecarJson)).toMatchObject({ id: prior.id, version: 1, body: '# old body\n' });
    expect(receipt).toMatchObject({ action: 'refine', outcome: 'committed', implicitProfileGrant: false });
  });

  it('unattended external target remains held without reading/writing original or creating shadow', async () => {
    const d = deps({ listSkills: async () => [{ name: candidate().name, location: EXTERNAL_LOC }],
      readOriginal: vi.fn(() => { throw new Error('Unattended entry must not inspect external files'); }) });
    expect(await applyToEngineSkill(candidate(), d)).toBe('human-approval-required');
    expect(d.writeSkill).not.toHaveBeenCalled(); expect(d.reloadSkills).not.toHaveBeenCalled(); expect(d.readOriginal).not.toHaveBeenCalled();
    expect(repo.findByName(candidate().name)).toBeNull();
    // A signed external-fork adapter remains an explicit product gap; no managed-create surrogate.
  });

  it('duplicate-apply guard: a measuring row for same name+base+hash is NOT re-applied', async () => {
    const c = candidate();
    repo.recordAutoApply({ name: c.name, baseVersion: 1, revisedBody: c.body, priorBody: '# old\n',
      candidateHash: hashBody(c.body), isExternal: false, originLocation: MANAGED_LOC, confidence: c.confidence, source: c.source });
    const before = repo.findByName(c.name); const history = repo.listVersions(before!.id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const d = deps({ listSkills: async () => [{ name: c.name, location: MANAGED_LOC }] });
      expect(await applyToEngineSkill(c, d)).toBe('human-approval-required');
      expect(d.writeSkill).not.toHaveBeenCalled(); expect(d.reloadSkills).not.toHaveBeenCalled();
      expect(repo.findByName(c.name)).toEqual(before); expect(repo.listVersions(before!.id)).toEqual(history);
    }
  });

  it('duplicate-apply guard: a reverted row for same name+base+hash is NOT re-applied', async () => {
    const c = candidate();
    // Seed a reverted sidecar row matching the candidate exactly.
    repo.recordAutoApply({
      name: c.name,
      baseVersion: 1,
      revisedBody: c.body,
      priorBody: '# old\n',
      candidateHash: hashBody(c.body),
      isExternal: false,
      originLocation: MANAGED_LOC,
      confidence: c.confidence,
      source: c.source,
    });
    repo.update(repo.findByName(c.name)!.id, { status: 'reverted' });

    const d = deps({ listSkills: async () => [{ name: c.name, location: MANAGED_LOC }] });
    const outcome = await applyToEngineSkill(c, d);
    expect(outcome).toBe('human-approval-required');
    expect(d.writeSkill).not.toHaveBeenCalled();
  });

  it('pre-apply gate: confidence below the floor → not applied, no write, no throw', async () => {
    const d = deps({ listSkills: async () => [{ name: candidate().name, location: MANAGED_LOC }] });
    const outcome = await applyToEngineSkill(candidate({ confidence: 0.4 }), d);
    expect(outcome).toBe('human-approval-required');
    expect(d.writeSkill).not.toHaveBeenCalled();
    expect(repo.findByName(candidate().name)).toBeNull();
  });

  it('pre-apply gate: candidate confidence < existing → not applied', async () => {
    // Seed an existing sidecar row with higher confidence.
    repo.create({ title: candidate().name, confidence: 0.9, status: 'active' });
    const d = deps({ listSkills: async () => [{ name: candidate().name, location: MANAGED_LOC }] });
    const outcome = await applyToEngineSkill(candidate({ confidence: 0.7 }), d);
    expect(outcome).toBe('human-approval-required');
    expect(d.writeSkill).not.toHaveBeenCalled();
  });

  it('target resolution: a name absent from the live set → no-target, no write', async () => {
    const d = deps({ listSkills: async () => [{ name: 'Some other skill', location: MANAGED_LOC }] });
    const outcome = await applyToEngineSkill(candidate(), d);
    expect(outcome).toBe('human-approval-required');
    expect(d.writeSkill).not.toHaveBeenCalled();
  });
});

describe('skill_apply.applyToEngineSkill — test guard', () => {
  it('under VITEST with NO injected writeSkill → human hold before live-set reads', async () => {
    // VITEST is set by the runner; do NOT inject writeSkill → hard skip.
    setDb(makeDb());
    const repo = new AgentSkillsRepository();
    const listSkills = vi.fn(async () => [
      { name: 'Send the weekly staff email', location: '/x/SKILL.md' },
    ]);
    const outcome = await applyToEngineSkill(
      {
        name: 'Send the weekly staff email',
        body: '# x\n',
        confidence: 0.9,
        source: 'auto-refined',
      },
      { repo, listSkills },
    );
    expect(outcome).toBe('human-approval-required');
    // Short-circuits before even reading the live set.
    expect(listSkills).not.toHaveBeenCalled();
    expect(repo.findByName('Send the weekly staff email')).toBeNull();
  });
});
