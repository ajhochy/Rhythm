import Database from 'better-sqlite3';
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { listSkills: vi.fn(), reloadSkills: vi.fn(async () => undefined), isReady: false } }));
let db: Database.Database; let root: string; let owner: number; let source: string;
let skills: import('../repositories/agent_skills_repository').AgentSkillsRepository;
let proposals: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
beforeEach(async () => {
  vi.resetModules(); root = realpathSync(mkdtempSync(join(tmpdir(), 'skill-retirement-contract-')));
  vi.stubEnv('HOME', root); vi.stubEnv('RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', '');
  vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR', join(root, 'managed')); vi.stubEnv('AGENT_SKILL_REFINEMENT_ENABLED', 'true');
  const { runMigrations } = await import('../database/migrations'); const { setDb } = await import('../database/db');
  db = new Database(':memory:'); runMigrations(db); setDb(db);
  const { UsersRepository } = await import('../repositories/users_repository');
  owner = new UsersRepository().create({ name: 'Source owner', email: 'source@fixture.invalid' }).id;
  const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
  source = new AgentSessionsRepository().insert({ agentKind: 'codex', taskId: null, name: 'Owned source', cwd: root, ownerUserId: owner }).id;
  const { AgentSkillsRepository } = await import('../repositories/agent_skills_repository'); skills = new AgentSkillsRepository();
  const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository'); proposals = new AgentOrgProposalsRepository();
});
afterEach(async () => { vi.useRealTimers(); const { setDb } = await import('../database/db'); setDb(null); db.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
async function applied(external = false) {
  const managed = await import('../services/rhythm_managed_skills'); const location = managed.writeManagedSkill({ name: 'sample', body: 'NEW' });
  const snapshot = managed.snapshotManagedSkillBytes('sample', Buffer.from('OLD'));
  const origin = external ? join(root, 'external-original.md') : location; if (external) writeFileSync(origin, 'OLD');
  const { hashBody } = await import('../services/skill_apply');
  const skill = skills.recordAutoApply({ name: 'sample', baseVersion: 1, revisedBody: 'NEW', priorBody: 'OLD',
    candidateHash: hashBody('NEW'), isExternal: external, originLocation: origin, confidence: 0.9, source: 'legacy-fixture' });
  return { skill, location, snapshot, origin };
}
async function pending() {
  // Integrated capture binds the real current target; this is fixture preimage,
  // not an authority or validation bypass.
  const { writeManagedSkill } = await import('../services/rhythm_managed_skills');
  writeManagedSkill({ name: 'pending', body: 'OLD' });
  const { queueSkillReviewCandidate } = await import('../services/skill_refiner');
  return (await queueSkillReviewCandidate({ name: 'pending', priorBody: 'OLD', body: 'NEW', sourceSessionId: source, source: 'fixture' }))!;
}
async function legacy(status: 'draft' | 'rewrite-needed' = 'draft') {
  const { writeDraftManagedSkill } = await import('../services/rhythm_managed_skills');
  return writeDraftManagedSkill({ name: 'legacy', body: 'OLD', confidence: 0.9, sourceSessionId: source, status, postScore: 10 });
}
// Regression caught: calling the retired auto exports, a model verdict, or
// process recovery cannot grant new live skill/file restoration authority.
describe('automatic skill mutation retirement', () => {
  it('extension-c1: direct managed auto apply refuses before target/read/write/reload hooks', async () => {
    const { applyToEngineSkill } = await import('../services/skill_apply');
    const listSkills = vi.fn(async () => [{ name: 'sample', location: join(root, 'managed', 'sample', 'SKILL.md') }]);
    const writeSkill = vi.fn(() => 'inert'); const reloadSkills = vi.fn(async () => undefined);
    expect(await applyToEngineSkill({ name: 'sample', body: 'NEW', confidence: 1, source: 'fixture' }, { repo: skills, listSkills, writeSkill, reloadSkills, readOriginal: () => Buffer.from('OLD'), snapshot: () => 'owned-inert-snapshot' })).toBe('human-approval-required');
    expect(listSkills).not.toHaveBeenCalled(); expect(writeSkill).not.toHaveBeenCalled(); expect(reloadSkills).not.toHaveBeenCalled(); expect(skills.list()).toEqual([]);
  });
  it('extension-c2: direct external fork auto apply cannot create a shadow', async () => {
    const { applyToEngineSkill } = await import('../services/skill_apply'); const writeSkill = vi.fn(() => 'inert');
    expect(await applyToEngineSkill({ name: 'external', body: 'NEW', confidence: 1, source: 'fixture' }, { writeSkill,
      listSkills: async () => [{ name: 'external', location: join(root, 'external', 'SKILL.md') }], reloadSkills: async () => undefined })).toBe('human-approval-required');
    expect(writeSkill).not.toHaveBeenCalled(); expect(skills.list()).toEqual([]);
  });
  it('extension-c3: applyAndMeasure cannot spend a grading call after refusing autonomous apply', async () => {
    const { applyAndMeasure } = await import('../services/skill_apply'); const measure = vi.fn(async () => undefined); const writeSkill = vi.fn(() => 'inert');
    expect(await applyAndMeasure({ name: 'sample', body: 'NEW', confidence: 1, source: 'fixture' }, { repo: skills, writeSkill, measure,
      listSkills: async () => [{ name: 'sample', location: join(root, 'managed', 'sample', 'SKILL.md') }], reloadSkills: async () => undefined,
      readOriginal: () => Buffer.from('OLD'), snapshot: () => 'owned-inert-snapshot' })).toBe('human-approval-required');
    expect(measure).not.toHaveBeenCalled(); expect(writeSkill).not.toHaveBeenCalled();
  });
  it('extension-c4: improved passive grading retains evidence without deleting the prior file snapshot', async () => {
    const { skill, location, snapshot } = await applied(); const { measureAppliedSkill } = await import('../services/skill_measurement');
    const remove = vi.fn(() => true); const deleteSnapshot = vi.fn(() => true); const restore = vi.fn(() => 'inert');
    expect(await measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), deleteSnapshot, remove, restore,
      scorer: async (_purpose, body) => ({ score: body === 'OLD' ? 20 : 90, reason: 'Compared' }) })).toBe('kept');
    expect(skills.getById(skill.id)).toMatchObject({ baselineScore: 20, postScore: 90, status: 'active' });
    expect(readFileSync(location, 'utf8')).toContain('NEW'); expect(deleteSnapshot).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(restore).not.toHaveBeenCalled(); expect(readFileSync(snapshot, 'utf8')).toBe('OLD');
  });
  it('extension-c5: worse managed grading stores a human hold and never restores or cleans a snapshot', async () => {
    const { skill, location, snapshot } = await applied(); const { measureAppliedSkill } = await import('../services/skill_measurement');
    const managed = await import('../services/rhythm_managed_skills'); const restore = vi.fn(managed.restoreManagedSkillBytes); const deleteSnapshot = vi.fn(() => true); const reload = vi.fn(async () => undefined);
    expect(await measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), restore, deleteSnapshot, reload,
      scorer: async (_purpose, body) => ({ score: body === 'OLD' ? 90 : 20, reason: 'Compared' }) })).toBe('awaiting-human');
    expect(skills.getById(skill.id)).toMatchObject({ baselineScore: 90, postScore: 20, status: 'measuring' });
    expect(skills.getById(skill.id)?.measureReason).toContain('human-rollback-held');
    expect(readFileSync(location, 'utf8')).toContain('NEW'); expect(restore).not.toHaveBeenCalled(); expect(deleteSnapshot).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled();
  });
  it('extension-c6: unknown grade is passive unknown evidence and never authority to restore', async () => {
    const { skill, location, snapshot } = await applied(); const { measureAppliedSkill } = await import('../services/skill_measurement'); const restore = vi.fn(() => 'inert');
    expect(await measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), restore,
      scorer: async () => ({ score: 0, reason: 'No grade', unknown: true }) })).toBe('awaiting-human');
    expect(skills.getById(skill.id)).toMatchObject({ baselineScore: null, postScore: null, status: 'measuring' });
    expect(skills.getById(skill.id)?.measureReason).toContain('UNKNOWN'); expect(readFileSync(location, 'utf8')).toContain('NEW'); expect(restore).not.toHaveBeenCalled();
  });
  it('extension-c7: an external shadow stays intact when automatic grading recommends deletion', async () => {
    const { skill, location, origin } = await applied(true); const { measureAppliedSkill } = await import('../services/skill_measurement');
    const managed = await import('../services/rhythm_managed_skills'); const remove = vi.fn(managed.deleteManagedSkill);
    expect(await measureAppliedSkill(skill, { repo: skills, remove, scorer: async (_purpose, body) => ({ score: body === 'OLD' ? 90 : 10, reason: 'Compared' }) })).toBe('awaiting-human');
    expect(remove).not.toHaveBeenCalled(); expect(readFileSync(location, 'utf8')).toContain('NEW'); expect(skills.getById(skill.id)?.status).toBe('measuring'); expect(readFileSync(origin, 'utf8')).toBe('OLD');
  });
  it('extension-c8: startup recovery marks a visible hold but reports zero completed reverts', async () => {
    const { skill, location } = await applied(); const { recoverStuckMeasurements } = await import('../services/skill_measurement');
    const restore = vi.fn(() => 'inert'); const remove = vi.fn(() => true); const reload = vi.fn(async () => undefined);
    expect(await recoverStuckMeasurements({ repo: skills, restore, remove, reload, readSnapshot: () => Buffer.from('OLD') })).toBe(0);
    expect(skills.getById(skill.id)?.measureReason).toContain('human-rollback-held'); expect(skills.getById(skill.id)?.status).toBe('measuring');
    expect(restore).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(reload).not.toHaveBeenCalled(); expect(readFileSync(location, 'utf8')).toContain('NEW');
  });
  it('extension-c9: late baseline after a sidecar edit starts no post judge and overwrites no metadata', async () => {
    const { skill } = await applied(); const { measureAppliedSkill } = await import('../services/skill_measurement'); const wait = deferred<{ score: number; reason: string }>();
    const scorer = vi.fn(() => wait.promise); const run = measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), scorer });
    await Promise.resolve(); skills.update(skill.id, { body: 'HUMAN', measureReason: 'Human edit' }); wait.resolve({ score: 90, reason: 'Late' });
    expect(await run).toBe('skipped'); expect(scorer).toHaveBeenCalledTimes(1); expect(skills.getById(skill.id)?.measureReason).toBe('Human edit');
  });
  it('extension-c10: a database switch during grading retires the callback before post judge or writes', async () => {
    const { skill } = await applied(); const { measureAppliedSkill } = await import('../services/skill_measurement'); const { setDb } = await import('../database/db');
    const wait = deferred<{ score: number; reason: string }>(); const scorer = vi.fn(() => wait.promise);
    const run = measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), scorer }); await Promise.resolve();
    const other = new Database(':memory:'); setDb(other); wait.resolve({ score: 90, reason: 'Late' });
    try { expect(await run).toBe('skipped'); } finally { setDb(db); other.close(); }
    expect(scorer).toHaveBeenCalledTimes(1); expect(skills.getById(skill.id)?.baselineScore).toBeNull();
  });
});

describe('bounded harvested review callbacks', () => {
  it('extension-c11: pending candidate timeout returns, records no numeric score, and ignores its late result', async () => {
    const p = await pending(); const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator'); vi.useFakeTimers();
    const wait = deferred<{ score: number; reason: string }>(); const scorer = vi.fn(() => wait.promise);
    const run = evaluateHarvestedDrafts({ ownerUserId: owner, proposalsRepo: proposals, scorer, judgeTimeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(0); expect(scorer).toHaveBeenCalledTimes(1); await vi.advanceTimersByTimeAsync(11);
    expect((await run).evaluated).toBe(0); const timedOut = (await proposals.findByIdAsync(p.id))!;
    expect(JSON.parse(timedOut.provenanceJson!).review).toMatchObject({ status: 'timed-out', score: null });
    await evaluateHarvestedDrafts({ ownerUserId: owner, proposalsRepo: proposals, scorer, judgeTimeoutMs: 10 }); expect(scorer).toHaveBeenCalledTimes(1);
    wait.resolve({ score: 99, reason: 'Late rejected evidence' }); await vi.advanceTimersByTimeAsync(0);
    expect((await proposals.findByIdAsync(p.id))?.revision).toBe(timedOut.revision); expect((await proposals.findByIdAsync(p.id))?.changeJson).toBe(p.changeJson);
    await evaluateHarvestedDrafts({ ownerUserId: owner, proposalsRepo: proposals, scorer, judgeTimeoutMs: 10 }); expect(scorer).toHaveBeenCalledTimes(1);
  }, 1500);
  it('extension-c12: rewrite generation times out before scoring and its late body never enters a candidate', async () => {
    const location = await legacy('rewrite-needed'); const before = readFileSync(location); const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator'); vi.useFakeTimers();
    const wait = deferred<string>(); const rewriter = vi.fn(() => wait.promise); const scorer = vi.fn(async () => ({ score: 99, reason: 'Never needed' }));
    const run = evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(11); await run;
    expect(rewriter).toHaveBeenCalledTimes(1); expect(scorer).not.toHaveBeenCalled();
    const [held] = await proposals.listProposedAsync(); expect(held.ownerUserId).toBe(owner); expect(JSON.parse(held.provenanceJson!).review).toMatchObject({ status: 'timed-out' });
    wait.resolve('LATE UNREVIEWED BODY'); await vi.advanceTimersByTimeAsync(0); expect(readFileSync(location)).toEqual(before);
    expect((await proposals.findByIdAsync(held.id))?.changeJson).not.toContain('LATE UNREVIEWED BODY');
    await evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 }); expect(rewriter).toHaveBeenCalledTimes(1);
  }, 1500);
  it('extension-c13: successful generation followed by judge timeout cannot queue an alleged improvement', async () => {
    const location = await legacy('rewrite-needed'); const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator'); vi.useFakeTimers();
    const wait = deferred<{ score: number; reason: string }>(); const scorer = vi.fn(() => wait.promise); const rewriter = vi.fn(async () => 'CANDIDATE');
    const run = evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 }); await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(11); await run;
    const [held] = await proposals.listProposedAsync(); expect(JSON.parse(held.provenanceJson!).review).toMatchObject({ status: 'timed-out', score: null });
    wait.resolve({ score: 99, reason: 'Late' }); await vi.advanceTimersByTimeAsync(0); expect(readFileSync(location, 'utf8')).toContain('OLD');
    expect(JSON.parse((await proposals.findByIdAsync(held.id))!.changeJson!).revisedBody).toBe('OLD');
  }, 1500);
  it('extension-c14: a retired generation cannot commit or launch a follow-on judge', async () => {
    await legacy('rewrite-needed'); const { evaluateHarvestedDrafts, _resetIdleEvaluationForTests } = await import('../services/harvested_skill_evaluator');
    const wait = deferred<string>(); const rewriter = vi.fn(() => wait.promise); const scorer = vi.fn(async () => ({ score: 99, reason: 'Late' }));
    vi.useFakeTimers();
    const run = evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 }); await vi.advanceTimersByTimeAsync(0); expect(rewriter).toHaveBeenCalledTimes(1);
    _resetIdleEvaluationForTests(); wait.resolve('LATE'); await run;
    expect(scorer).not.toHaveBeenCalled(); expect(await proposals.listProposedAsync()).toEqual([]);
    await vi.advanceTimersByTimeAsync(0); await evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 });
    expect(rewriter).toHaveBeenCalledTimes(1); expect(scorer).not.toHaveBeenCalled();
  });
  it('extension-c15: unchanged rewrite spends no separate grading call and remains a held review outcome', async () => {
    await legacy('rewrite-needed'); const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator'); const scorer = vi.fn(async () => ({ score: 99, reason: 'Unneeded' }));
    await evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter: async () => 'OLD', judgeTimeoutMs: 10 });
    expect(scorer).not.toHaveBeenCalled(); const [held] = await proposals.listProposedAsync(); expect(JSON.parse(held.provenanceJson!).review).toMatchObject({ status: 'unchanged' });
  });
  it('extension-c16: successful bounded rewrite produces owned review evidence and leaves the file untouched', async () => {
    const location = await legacy('rewrite-needed'); const before = readFileSync(location); const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator');
    const scorer = vi.fn(async () => ({ score: 95, reason: 'Better' })); const rewriter = vi.fn(async () => 'BETTER');
    const result = await evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 });
    expect(result.rewritten).toBe(0); const [candidate] = await proposals.listProposedAsync(); expect(candidate.ownerUserId).toBe(owner);
    expect(JSON.parse(candidate.changeJson!)).toMatchObject({ priorBody: 'OLD', revisedBody: 'BETTER' });
    expect(readFileSync(location)).toEqual(before); expect(rewriter).toHaveBeenCalledTimes(1); expect(scorer).toHaveBeenCalledTimes(1);
  });
  it('extension-c17: source owner drift after generation prevents a post judge and queues nothing for the new account', async () => {
    await legacy('rewrite-needed'); const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator');
    const wait = deferred<string>(); const rewriter = vi.fn(() => wait.promise); const scorer = vi.fn(async () => ({ score: 99, reason: 'Unneeded' }));
    vi.useFakeTimers(); const run = evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(0); expect(rewriter).toHaveBeenCalledTimes(1);
    db.prepare('INSERT INTO users(id,name,email) VALUES(?,?,?)').run(999, 'Other source owner', 'other@fixture.invalid');
    db.prepare('UPDATE agent_sessions SET owner_user_id=999 WHERE id=?').run(source); wait.resolve('STALE BODY'); await run;
    expect(scorer).not.toHaveBeenCalled(); expect(await proposals.listProposedAsync()).toEqual([]);
  });
  it('extension-c18: repeated calls for a held sidecar do not spend another pair of judges', async () => {
    const { skill } = await applied(); const { measureAppliedSkill } = await import('../services/skill_measurement');
    const scorer = vi.fn(async (_purpose: unknown, body: string) => ({ score: body === 'OLD' ? 90 : 10, reason: 'Compared' }));
    expect(await measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), scorer })).toBe('awaiting-human');
    expect(await measureAppliedSkill(skill, { repo: skills, readSnapshot: () => Buffer.from('OLD'), scorer })).toBe('awaiting-human');
    expect(scorer).toHaveBeenCalledTimes(2);
  });

  it('extension-c19: a recorded identical review outcome survives module restart and human rejection without automatic re-spend', async () => {
    await legacy('rewrite-needed'); const first = await import('../services/harvested_skill_evaluator');
    const rewriter = vi.fn(async () => 'OLD'); const scorer = vi.fn(async () => ({ score: 99, reason: 'Unneeded' }));
    await first.evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 });
    const [held] = await proposals.listProposedAsync(); await proposals.updateStatusAsync(held.id, 'rejected', undefined, held.revision);
    vi.resetModules(); const { setDb } = await import('../database/db'); setDb(db);
    const restarted = await import('../services/harvested_skill_evaluator');
    await restarted.evaluateHarvestedDrafts({ proposalsRepo: proposals, scorer, rewriter, judgeTimeoutMs: 10 });
    expect(rewriter).toHaveBeenCalledTimes(1); expect(scorer).not.toHaveBeenCalled();
  });

});
