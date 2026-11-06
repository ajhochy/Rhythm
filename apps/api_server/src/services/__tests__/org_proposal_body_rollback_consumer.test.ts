/** Actual forward writer receipt + P256 rollback grant; no verifier/token/writer doubles. */
import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { createBodyHumanFixture, type BodyHumanFixture } from '../../__tests__/helpers/body_human_fixture';
import { applyExactOrgProposalBody, revertExactOrgProposalBody } from '../org_proposal_body_writer';
import { revertProposal } from '../org_proposal_apply';
import { consumeOrgProposalBodyRollbackAuthority, consumeOrgProposalRollbackAuthority,
  consumeOrgProposalTaskRollbackAuthority, orgProposalRollbackView,
  type OrgProposalRollbackAuthority } from '../../security/org_proposal_rollback_authority';
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false,
  reloadConfig: vi.fn(async () => true) } }));
let db: Database.Database, previous: ReturnType<typeof setDb>, h: BodyHumanFixture;
beforeEach(async () => {
  db = new Database(':memory:'); db.pragma('foreign_keys = ON'); runMigrations(db); previous = setDb(db);
  h = await createBodyHumanFixture();
  h.registerProposalApplier('refine-skill', applyExactOrgProposalBody);
});
afterEach(() => { h.dispose(); setDb(previous); db.close(); vi.restoreAllMocks(); });
async function fixture() {
  const skill = new AgentSkillsRepository().create({ title: 'rollback-consumer', body: 'DB SIDE PRIOR\n', status: 'active' });
  const dir = join(h.managed, skill.title), file = join(dir, 'SKILL.md'); mkdirSync(dir, { mode: 0o700 });
  const prior = `---\nname: rollback-consumer\ndescription: Exact reviewed header\nsource_session: ${h.source.id}\n---\n\nBEFORE\n`;
  writeFileSync(file, prior, { mode: 0o600 });
  const proposal = await h.persist({ kind: 'refine-skill', risk: 'high', ownerUserId: h.actorId, title: 'Exact body rollback consumer',
    targetRef: `skill:${skill.id}`, changeJson: JSON.stringify({ skillName: skill.title, priorBody: 'BEFORE', revisedBody: 'AFTER\n' }) });
  const result = await h.apply(proposal);
  expect(JSON.parse(result.beforeSnapshotJson!).bodyReceipt).toMatchObject({ version: 1, phase: 'committed' });
  const measuring = (await h.proposals.findByIdAsync(proposal.id))!; expect(measuring.status).toBe('measuring');
  return { skill, file, prior, measuring };
}
function rows(id: string, skillId: string) {
  return { proposal: db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(id),
    skill: db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skillId) };
}
describe('opaque body rollback consumer and public dispatch', () => {
  it.each(['missing', 'forged', 'application'] as const)('BR01 actual body writer refuses %s grant with exact rows/file untouched', async mode => {
    const f = await fixture(); let authority: unknown;
    if (mode === 'forged') authority = Object.freeze({ kind: 'org-proposal-rollback-authority' });
    if (mode === 'application') {
      const next = await h.persist({ kind: 'refine-skill', risk: 'high', ownerUserId: h.actorId, title: 'Different valid body application domain',
        targetRef: `skill:${f.skill.id}`, changeJson: JSON.stringify({ skillName: f.skill.title, priorBody: 'AFTER', revisedBody: 'OTHER\n' }) });
      authority = await h.human.authority(next); // Genuine different opaque domain, not a token-shaped fake.
    }
    const before = rows(f.measuring.id, f.skill.id), bytes = readFileSync(f.file);
    await expect(revertExactOrgProposalBody(f.measuring, { rollbackAuthority: authority as OrgProposalRollbackAuthority }))
      .rejects.toThrow('Current human rollback authority is required');
    expect(rows(f.measuring.id, f.skill.id)).toEqual(before); expect(readFileSync(f.file)).toEqual(bytes);
  });
  it('BR02 public signed rollback restores exact header/body and distinct DB preimage, then blocks consumed replay', async () => {
    const f = await fixture(), authority = await h.human.rollbackAuthority(f.measuring);
    expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('reverted');
    expect(readFileSync(f.file, 'utf8')).toBe(f.prior);
    expect(new AgentSkillsRepository().getById(f.skill.id)?.body).toBe('DB SIDE PRIOR\n');
    const landed = rows(f.measuring.id, f.skill.id), bytes = readFileSync(f.file);
    expect(landed.proposal).toMatchObject({ status: 'reverted', revision: Number(f.measuring.revision) + 1,
      measure_reason: 'Exact human-approved body rollback' });
    expect(await revertProposal(f.measuring, { rollbackAuthority: authority })).toBe('human-approval-required');
    expect(rows(f.measuring.id, f.skill.id)).toEqual(landed); expect(readFileSync(f.file)).toEqual(bytes);
  });
  it('BR03 returned capture edits cannot mint a second body restore or mutate the actual persisted receipt', async () => {
    const f = await fixture(), authority = await h.human.rollbackAuthority(f.measuring);
    const before = rows(f.measuring.id, f.skill.id), bytes = readFileSync(f.file);
    const grant = consumeOrgProposalBodyRollbackAuthority(authority, f.measuring);
    grant.capture.restoredTargets[0].row.body = 'UNREVIEWED';
    grant.capture.restoredTargets[0].fileBytesBase64 = Buffer.from('UNREVIEWED FILE').toString('base64');
    // The copied capture is not a new authority, and the consumed original
    // cannot be passed to the writer again. This is not a raw-file CAS test.
    await expect(revertExactOrgProposalBody(f.measuring, { rollbackAuthority: authority }))
      .rejects.toThrow('Current human rollback authority is required');
    expect(rows(f.measuring.id, f.skill.id)).toEqual(before); expect(readFileSync(f.file)).toEqual(bytes);
  });
  it.each(['profile', 'task'] as const)('BR04 a genuine body grant cannot enter the %s consumer', async domain => {
    const f = await fixture(), authority = await h.human.rollbackAuthority(f.measuring);
    const before = rows(f.measuring.id, f.skill.id), bytes = readFileSync(f.file);
    const consume = domain === 'profile' ? consumeOrgProposalRollbackAuthority : consumeOrgProposalTaskRollbackAuthority;
    expect(() => consume(authority, f.measuring)).toThrow(domain === 'profile' ? 'rollback-profile-adapter-mismatch' : 'rollback-task-adapter-mismatch');
    expect(rows(f.measuring.id, f.skill.id)).toEqual(before); expect(readFileSync(f.file)).toEqual(bytes);
  });
  it('BR05 an unversioned legacy snapshot cannot produce a body rollback challenge', async () => {
    const f = await fixture(); const legacy = JSON.parse(f.measuring.beforeSnapshotJson!); delete legacy.bodyReceipt;
    db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run(JSON.stringify(legacy), f.measuring.id);
    const current = (await h.proposals.findByIdAsync(f.measuring.id))!;
    expect(orgProposalRollbackView(current, { id: h.actorId, role: 'admin' })).toMatchObject({
      rollbackReview: null, humanRollbackChallenge: null, rollbackUnavailableReason: 'rollback-unverifiable-body-receipt' });
    const before = rows(current.id, f.skill.id), bytes = readFileSync(f.file);
    expect(await revertProposal(current)).toBe('human-approval-required');
    expect(rows(current.id, f.skill.id)).toEqual(before); expect(readFileSync(f.file)).toEqual(bytes);
  });
});
