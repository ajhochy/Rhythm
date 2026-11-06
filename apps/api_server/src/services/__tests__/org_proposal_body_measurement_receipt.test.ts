import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { createBodyHumanFixture, type BodyHumanFixture } from '../../__tests__/helpers/body_human_fixture';
import { measureProposal } from '../org_proposal_measure';
import { revertProposal } from '../org_proposal_apply';
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false,
  reloadConfig: vi.fn(async () => true), listSkills: vi.fn(async () => []) } }));
let db: Database.Database, previous: ReturnType<typeof setDb>, h: BodyHumanFixture;
beforeEach(async () => { db = new Database(':memory:'); runMigrations(db); previous = setDb(db); h = await createBodyHumanFixture(); });
afterEach(() => { h.dispose(); setDb(previous); db.close(); vi.restoreAllMocks(); });
async function fixture(kind: 'workflow-prompt-fix' | 'refine-skill' = 'refine-skill') {
  const skill = new AgentSkillsRepository().create({ title: 'receipt-measure', body: 'DB BEFORE', description: 'DB description', status: 'active' });
  const dir = join(h.managed, skill.title); mkdirSync(dir); const file = join(dir, 'SKILL.md');
  const prior = `---\nname: receipt-measure\ncustom_metadata: exact\ndescription: File description\nsource_session: ${h.source.id}\n---\n\nFILE BEFORE  \n`;
  writeFileSync(file, prior);
  const changeJson = JSON.stringify(kind === 'refine-skill'
    ? { skillName: skill.title, priorBody: 'FILE BEFORE', revisedBody: 'AFTER\n' }
    : { affectedSkill: skill.title, concreteFix: 'Append precise instruction', diagnosis: 'Procedure is incomplete' });
  const p = await h.persist({ kind, risk: 'high', ownerUserId: h.actorId, title: 'Receipt-bound measurement', targetRef: `skill:${skill.id}`, changeJson });
  await h.apply(p); const current = (await h.proposals.findByIdAsync(p.id))!;
  expect(current.status).toBe('measuring');
  return { skill, file, prior, current, changeJson };
}
it('BM01 the real workflow applier preserves signed intent/header and scores receipt file preimage, not stale saved text', async () => {
  const f = await fixture('workflow-prompt-fix');
  expect(f.current.changeJson).toBe(f.changeJson);
  expect(readFileSync(f.file, 'utf8')).toContain('custom_metadata: exact\n');
  const calls: Array<{ body: string; description: string | null | undefined }> = [];
  const outcome = await measureProposal(f.current, { scoreSkillBody: async (purpose, body) => {
    calls.push({ body, description: purpose.description }); return { score: calls.length === 1 ? 40 : 80, reason: 'Known assessment' };
  } });
  expect(outcome).toBe('kept');
  expect(calls).toEqual([{ body: 'FILE BEFORE', description: 'File description' },
    { body: 'DB BEFORE\n\nAppend precise instruction\n', description: 'File description' }]);
  expect((await h.proposals.findByIdAsync(f.current.id))!.changeJson).toBe(f.changeJson);
});
it('BM02 a marked but invalid committed receipt cannot fall back to an otherwise scoreable original payload', async () => {
  const f = await fixture(); const snapshot = JSON.parse(f.current.beforeSnapshotJson!);
  snapshot.bodyReceipt = { version: 1, phase: 'committed', materialDigest: 'forged' };
  db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot), f.current.id);
  const current = (await h.proposals.findByIdAsync(f.current.id))!, before = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(current.id);
  const scorer = vi.fn(async () => ({ score: 80, reason: 'Do not call' }));
  expect(await measureProposal(current, { scoreSkillBody: scorer })).toBe('skipped');
  expect(scorer).not.toHaveBeenCalled();
  expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(current.id)).toEqual(before);
});
it.each([1, 2])('BM03 actual file drift after scorer call %i retires the evidence without a status or target write', async boundary => {
  const f = await fixture(); const before = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id);
  const skill = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id); let calls = 0;
  const humanBytes = '---\nname: receipt-measure\n---\nACTUAL HUMAN EDIT\n';
  expect(await measureProposal(f.current, { scoreSkillBody: async () => {
    calls++; if (calls === boundary) writeFileSync(f.file, humanBytes);
    return { score: calls === 1 ? 40 : 80, reason: 'Known assessment' };
  } })).toBe('skipped');
  expect(calls).toBe(boundary); expect(readFileSync(f.file, 'utf8')).toBe(humanBytes);
  expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id)).toEqual(before);
  expect(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id)).toEqual(skill);
});
it('BM04 losing evidence leaves content installed until a separate current signed human inverse', async () => {
  const f = await fixture(), applied = readFileSync(f.file);
  expect(await measureProposal(f.current, { scoreSkillBody: async () => ({ score: 50, reason: 'Known tie' }) })).toBe('awaiting-human');
  const held = (await h.proposals.findByIdAsync(f.current.id))!;
  expect(held).toMatchObject({ status: 'measuring', baselineScore: 50, postScore: 50 });
  expect(held.measureReason).toContain('[human-rollback-held]'); expect(readFileSync(f.file)).toEqual(applied);
  expect(new AgentSkillsRepository().getById(f.skill.id)!.body).toBe('AFTER\n');
  const rollbackAuthority = await h.human.rollbackAuthority(held);
  expect(await revertProposal(held, { rollbackAuthority })).toBe('reverted');
  expect(readFileSync(f.file, 'utf8')).toBe(f.prior);
  expect(new AgentSkillsRepository().getById(f.skill.id)!.body).toBe('DB BEFORE');
});

it('BM05 same-ID serialized DB switch at the first score retires both evidence destinations', async () => {
  const f = await fixture(), fileBefore = readFileSync(f.file);
  const rows = (connection: Database.Database) => ({
    proposal: connection.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id),
    skill: connection.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id),
    experiments: connection.prepare('SELECT * FROM agent_org_experiments ORDER BY id').all(),
  });
  const before = rows(db); let copy: Database.Database | undefined, calls = 0;
  try {
    const outcome = await measureProposal(f.current, { scoreSkillBody: async () => {
      calls++;
      if (calls === 1) { copy = new Database(db.serialize()); setDb(copy); }
      return { score: calls === 1 ? 40 : 80, reason: 'Controlled known assessment' };
    } });
    expect(copy).toBeDefined(); expect(outcome).toBe('skipped'); expect(calls).toBe(1);
    expect(rows(db)).toEqual(before); expect(rows(copy!)).toEqual(before);
    expect(readFileSync(f.file)).toEqual(fileBefore);
  } finally { setDb(db); copy?.close(); }
});
it('BM06 a real successful-transition SQL trigger editing the file rolls back evidence and preserves the human edit', async () => {
  const f = await fixture();
  const before = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id);
  const skill = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id);
  const experiments = db.prepare('SELECT * FROM agent_org_experiments ORDER BY id').all();
  const humanBytes = '---\nname: receipt-measure\n---\nHUMAN EDIT DURING EVIDENCE SQL\n';
  let reached = 0, calls = 0;
  db.function('edit_body_at_active_evidence', () => { reached++; writeFileSync(f.file, humanBytes); return 0; });
  db.exec(`CREATE TRIGGER edit_body_active AFTER UPDATE OF status ON agent_org_proposals
    WHEN OLD.status='measuring' AND NEW.status='active'
    BEGIN SELECT edit_body_at_active_evidence(); END`);
  const outcome = await measureProposal(f.current, { scoreSkillBody: async () => ({
    score: ++calls === 1 ? 40 : 80, reason: 'Controlled known assessment',
  }) });
  expect(reached).toBe(1); expect(calls).toBe(2); expect(outcome).toBe('skipped');
  expect(readFileSync(f.file, 'utf8')).toBe(humanBytes);
  expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id)).toEqual(before);
  expect(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id)).toEqual(skill);
  expect(db.prepare('SELECT * FROM agent_org_experiments ORDER BY id').all()).toEqual(experiments);
});
it('BM07 a durable row edit while the first scorer is suspended stays intact and prevents the post scorer', async () => {
  const f = await fixture(), bytes = readFileSync(f.file);
  const skill = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id);
  let entered!: () => void, resume!: (value: { score: number; reason: string }) => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const result = new Promise<{ score: number; reason: string }>(resolve => { resume = resolve; });
  const scorer = vi.fn(() => { entered(); return result; });
  const pending = measureProposal(f.current, { scoreSkillBody: scorer });
  try {
    await Promise.race([reached, pending]); expect(scorer).toHaveBeenCalledTimes(1);
    db.prepare("UPDATE agent_org_proposals SET title='Independent reviewed row edit',revision=revision+1 WHERE id=?").run(f.current.id);
    const humanRow = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id);
    resume({ score: 40, reason: 'Late known assessment' });
    expect(await pending).toBe('skipped'); expect(scorer).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.current.id)).toEqual(humanRow);
    expect(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id)).toEqual(skill);
    expect(readFileSync(f.file)).toEqual(bytes);
  } finally { resume({ score: 40, reason: 'Owned fixture settlement' }); await pending; }
});
