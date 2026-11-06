import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { PostApplyEventsRepository } from '../repositories/post_apply_events_repository';
import { canonicalHumanApprovalDecision, HUMAN_APPROVAL_CAPABILITY_HEADER } from '../security/human_approval_security';
import { orgProposalRollbackChallenge, orgProposalRollbackView, authorizeOrgProposalRollback, consumeOrgProposalRollbackAuthority,
  type OrgProposalRollbackAuthority } from '../security/org_proposal_rollback_authority';
import { revertProposal, createScopeStateV2Snapshot, createScopeDeltaV2Snapshot, compareAndSetConfigField } from '../services/org_proposal_apply';
import { measureProposal } from '../services/org_proposal_measure';
import { writeAgentProfileFile } from '../services/opencode_agent_writer';
import { runAutoRevertAsync } from '../services/auto_revert_service';
import type { RevisionedAgentOrgProposal } from '../models/agent_org_proposal';

vi.mock('../services/opencode_engine', () => ({ opencodeClient: { reloadConfig: vi.fn(async () => undefined), isReady: false } }));
// Regression caught: model judgment, old actor metadata or raw restore entry
// must not overwrite a later human edit or authorize a new behavior change.
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = key.publicKey.export({ format: 'jwk' });
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
const capability = 'synthetic-human-rollback-contract';
let db: Database.Database;
let previousDb: Database.Database | null;
let previousSecurity: { humanApprovalCapabilitySha256: string; humanApprovalPublicKey: string };
let root: string;
let repo: AgentOrgProposalsRepository;
let configs: AgentConfigsRepository;
let profile: string;
let file: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-contract-')));
  vi.stubEnv('HOME', root); vi.stubEnv('RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', '');
  vi.stubEnv('VITEST', ''); vi.stubEnv('NODE_ENV', 'development');
  mkdirSync(join(root, '.config', 'opencode', 'agents'), { recursive: true });
  db = new Database(':memory:'); runMigrations(db); previousDb = setDb(db);
  for (const id of [7, 8]) db.prepare('INSERT INTO users(id,name,email) VALUES(?,?,?)').run(id, `User ${id}`, `user-${id}@fixture.invalid`);
  repo = new AgentOrgProposalsRepository(); configs = new AgentConfigsRepository();
  profile = configs.insert({ label: 'Rollback target', icon: 'x', systemPrompt: 'NEW' }).id;
  file = join(root, '.config', 'opencode', 'agents', `${profile}.md`);
  expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
  previousSecurity = { humanApprovalCapabilitySha256: env.humanApprovalCapabilitySha256, humanApprovalPublicKey: env.humanApprovalPublicKey };
  Object.assign(env, { humanApprovalCapabilitySha256: createHash('sha256').update(capability).digest('hex'), humanApprovalPublicKey: publicKey });


});
afterEach(() => { Object.assign(env, previousSecurity); setDb(previousDb); db.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

async function proposal(ownerUserId: number | null = 7) {
  return repo.createAsync({ kind: 'refine-config', risk: 'high', status: 'measuring', title: 'Rollback review', ownerUserId,
    targetRef: `agent_config:${profile}`, changeJson: JSON.stringify({ configPatch: { agentConfigId: profile, field: 'system_prompt', value: 'NEW' } }),
    beforeSnapshotJson: JSON.stringify({ agentConfigId: profile, field: 'system_prompt', priorValue: 'OLD', expectedAppliedValue: 'NEW' }) });
}
function request(actor = 7, role = 'user'): Request {
  return { auth: { user: { id: actor, role } }, header: (name: string) => name === HUMAN_APPROVAL_CAPABILITY_HEADER ? capability : undefined } as unknown as Request;
}
function signed(p: RevisionedAgentOrgProposal, actor = 7, role = 'user') {
  const challenge = orgProposalRollbackChallenge(p, { id: actor, role });
  const signature = sign('sha256', Buffer.from(canonicalHumanApprovalDecision({ approvalId: p.id, status: 'approved', ...challenge })), key.privateKey).toString('base64');
  return { req: request(actor, role), body: { ...challenge, signature } };
}
async function authority(p: RevisionedAgentOrgProposal, actor = 7, role = 'user') {
  const { req, body } = signed(p, actor, role); return authorizeOrgProposalRollback(req, p, body);
}
async function restore(p: RevisionedAgentOrgProposal, token?: OrgProposalRollbackAuthority) {
  return revertProposal(p, { rollbackAuthority: token });
}

describe('explicit action-bound human rollback', () => {
  it('rollback-c1: direct unattended restore holds without changing proposal, target or file', async () => {
    const p = await proposal(); const before = configs.getById(profile); const bytes = readFileSync(file);
    expect(await restore(p)).toBe('human-approval-required');
    expect(configs.getById(profile)).toEqual(before); expect(readFileSync(file)).toEqual(bytes);
    expect((await repo.findByIdAsync(p.id))?.status).toBe('measuring');
  });
  it('rollback-c2: a forged serializable authority cannot restore', async () => {
    const p = await proposal(); expect(await restore(p, { kind: 'org-proposal-rollback-authority' } as OrgProposalRollbackAuthority)).toBe('human-approval-required');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c3: exact signed owner can restore scalar once through actual SQLite and profile writer', async () => {
    const p = await proposal(); const token = await authority(p);
    expect(await restore(p, token)).toBe('reverted');
    expect(configs.getById(profile)?.systemPrompt).toBe('OLD'); expect(readFileSync(file, 'utf8')).toContain('OLD');
    expect((await repo.findByIdAsync(p.id))?.status).toBe('reverted');
    expect(await restore(p, token)).toBe('human-approval-required');
  });
  it('rollback-c4: foreign authenticated human cannot mint owner rollback authority', async () => {
    const p = await proposal(); const data = signed(p);
    await expect(authorizeOrgProposalRollback(request(8), p, data.body)).rejects.toThrow();
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c5: ownerless rollback needs explicit signed admin authority', async () => {
    const p = await proposal(null); expect(() => signed(p)).toThrow();
    expect(await restore(p, await authority(p, 7, 'admin'))).toBe('reverted');
  });
  it('rollback-c6: old decidedBy and a numeric system actor are not current human authority', async () => {
    const p = await proposal(); db.prepare('UPDATE agent_org_proposals SET decided_by_user_id=0 WHERE id=?').run(p.id);
    expect(await restore((await repo.findByIdAsync(p.id))!)).toBe('human-approval-required');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c7: server-derived approver is signed and cannot be substituted for global rows', async () => {
    const p = await proposal(null); const data = signed(p, 7, 'admin');
    await expect(authorizeOrgProposalRollback(request(8, 'admin'), p, data.body)).rejects.toThrow();
  });
  it('rollback-c8: a displayed preimage or proposal revision change requires a new human gesture', async () => {
    const p = await proposal(); const data = signed(p);
    db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=?, revision=revision+1 WHERE id=?').run(JSON.stringify({ agentConfigId: profile, field: 'system_prompt', priorValue: 'OTHER', expectedAppliedValue: 'NEW' }), p.id);
    await expect(authorizeOrgProposalRollback(data.req, (await repo.findByIdAsync(p.id))!, data.body)).rejects.toThrow();
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c9: an intervening operator target edit cannot be overwritten', async () => {
    const p = await proposal(); const token = await authority(p); configs.update(profile, { systemPrompt: 'HUMAN' });
    expect(await restore(p, token)).toBe('conflict'); expect(configs.getById(profile)?.systemPrompt).toBe('HUMAN');
    expect((await repo.findByIdAsync(p.id))?.status).toBe('measuring');
  });
  it('rollback-c10: target ABA is refused even when current bytes again equal the applied value', async () => {
    const p = await proposal(); const token = await authority(p); configs.update(profile, { systemPrompt: 'HUMAN' }); configs.update(profile, { systemPrompt: 'NEW' });
    expect(await restore(p, token)).toBe('conflict'); expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c11: an independently edited profile file is not overwritten by rollback', async () => {
    const p = await proposal(); const token = await authority(p); writeFileSync(file, 'HUMAN FILE\n');
    expect(await restore(p, token)).toBe('conflict'); expect(readFileSync(file, 'utf8')).toBe('HUMAN FILE\n');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c12: changed database context after the asynchronous authorization boundary refuses before writes', async () => {
    const p = await proposal(); const token = await authority(p); const other = new Database(':memory:'); setDb(other);
    try { expect(await restore(p, token)).toBe('conflict'); } finally { setDb(db); other.close(); }
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c13: missing capability cannot mint a rollback token despite a valid signature', async () => {
    const p = await proposal(); const data = signed(p); data.req.header = (() => undefined) as never;
    await expect(authorizeOrgProposalRollback(data.req, p, data.body)).rejects.toThrow();
  });
  it('rollback-c14: legacy scalar snapshot without a current postimage is unsupported and cannot restore', async () => {
    const p = await proposal(); db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run(JSON.stringify({ agentConfigId: profile, field: 'system_prompt', priorValue: 'OLD' }), p.id);
    const legacy = (await repo.findByIdAsync(p.id))!;
    expect(() => orgProposalRollbackChallenge(legacy, { id: 7, role: 'user' })).toThrow();
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c15: generic file/skill/external snapshots never receive a scalar restore exception', async () => {
    const p = await repo.createAsync({ kind: 'external-adoption', risk: 'high', status: 'measuring', title: 'Legacy file rollback', ownerUserId: 7,
      changeJson: JSON.stringify({ candidateKind: 'skill', skillName: 'human-replaced', adoptedSkillName: 'human-replaced',
        downloadUrl: 'https://raw.githubusercontent.com/fixture/skills/1111111111111111111111111111111111111111/SKILL.md',
        configPatch: { agentConfigId: profile }, sessionIds: [], evidence: [] }),
      beforeSnapshotJson: JSON.stringify({ externalAdoption: true, skillWasAbsent: true, adoptedSkillName: 'human-replaced', agentConfigId: profile, priorAllowedSkillsJson: '[]' }) });
    expect(() => orgProposalRollbackChallenge(p, { id: 7, role: 'user' })).toThrow(/unsupported/);
    expect(await restore(p)).toBe('human-approval-required');
  });
  it('rollback-c16: automatic regression measurement retains scores and a visible hold without restoring', async () => {
    const p = await repo.createAsync({ kind: 'refine-skill', risk: 'low', status: 'measuring', title: 'Measured body', ownerUserId: 7,
      changeJson: JSON.stringify({ skillName: 'sample', priorBody: 'OLD', revisedBody: 'NEW' }), beforeSnapshotJson: '{}' });
    const scorer = vi.fn(async (_purpose: unknown, body: string) => ({ score: body === 'OLD' ? 90 : 20, reason: 'Synthetic comparison' }));
    expect(await measureProposal(p, { scoreSkillBody: scorer })).toBe('awaiting-human');
    const current = (await repo.findByIdAsync(p.id))!;
    expect(current.status).toBe('measuring'); expect(current.baselineScore).toBe(90); expect(current.postScore).toBe(20);
    expect(current.measureReason).toContain('human-rollback-held');
    await measureProposal(current, { scoreSkillBody: scorer }); expect(scorer).toHaveBeenCalledTimes(2);
  });
  it('rollback-c17: exhausted automatic restore remains tripped and records an exact held reason', async () => {
    const p = await proposal(); const events = new PostApplyEventsRepository();
    await events.createAsync({ proposalId: p.id, profileId: profile, changeType: 'prompt', preChangeSnapshotJson: '{}', monitoringWindowStart: '2026-11-05T00:00:00Z', monitoringWindowEnd: '2099-01-01T00:00:00Z' });
    const event = (await events.updateStatusAsync(p.id, { guardrailStatus: 'tripped', repairAttemptCount: 3 }))!;
    const result = await runAutoRevertAsync(event, { proposalsRepo: repo, configsRepo: configs, eventsRepo: events });
    expect(result.outcome).toBe('awaiting-human'); expect(result.event.guardrailStatus).toBe('tripped');
    expect(result.event.alertPayloadJson).toContain('human-approval-required');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW'); expect((await repo.findByIdAsync(p.id))?.status).toBe('measuring');
  });
  it('rollback-c18: a strict scope-state grant restores exact prior allowlist bytes', async () => {
    const prior = '["skill-a"]'; const applied = '["skill-a","skill-b"]'; configs.update(profile, { allowedSkillsJson: applied }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const changeJson = JSON.stringify({ agentConfigId: profile, field: 'allowedSkillsJson', add: ['skill-b'] });
    const snapshot = createScopeStateV2Snapshot(profile, 'allowedSkillsJson', prior, applied, changeJson, 'broaden-scope');
    const p = await repo.createAsync({ kind: 'broaden-scope', risk: 'high', status: 'measuring', title: 'Scope rollback', ownerUserId: 7,
      targetRef: `agent_config:${profile}`, changeJson, beforeSnapshotJson: JSON.stringify(snapshot) });
    expect(await restore(p, await authority(p))).toBe('reverted'); expect(configs.getById(profile)?.allowedSkillsJson).toBe(prior);
  });
  it('rollback-c19: strict core scope rollback requires the same human action and preserves exact prior state', async () => {
    const prior = '{"read":"deny"}'; const applied = '{"read":"allow"}'; configs.update(profile, { corePermissionsJson: applied }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const changeJson = JSON.stringify({ scopePatch: { agentConfigId: profile, field: 'corePermissionsJson', set: { read: 'allow' } } });
    const snapshot = createScopeStateV2Snapshot(profile, 'corePermissionsJson', prior, applied, changeJson, 'refine-scope');
    const p = await repo.createAsync({ kind: 'refine-scope', risk: 'high', status: 'active', title: 'Core rollback', ownerUserId: 7,
      targetRef: `agent_config:${profile}`, changeJson, beforeSnapshotJson: JSON.stringify(snapshot) });
    expect(await restore(p, await authority(p))).toBe('reverted'); expect(configs.getById(profile)?.corePermissionsJson).toBe(prior);
  });
  it('rollback-c20: strict scope-delta rollback restores only its verified exact postimage', async () => {
    const prior = '["gitnexus","rhythm"]'; configs.update(profile, { allowedMcpsJson: '["rhythm"]' }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const changeJson = JSON.stringify({ agentConfigId: profile, field: 'allowedMcpsJson', remove: ['gitnexus'] });
    const snapshot = createScopeDeltaV2Snapshot(profile, 'allowedMcpsJson', prior, ['gitnexus'], 'prune-scope', changeJson);
    const p = await repo.createAsync({ kind: 'prune-scope', risk: 'low', status: 'measuring', title: 'Delta rollback', ownerUserId: 7,
      targetRef: `agent_config:${profile}`, changeJson, beforeSnapshotJson: JSON.stringify(snapshot) });
    expect(await restore(p, await authority(p))).toBe('reverted'); expect(configs.getById(profile)?.allowedMcpsJson).toBe(prior);
  });
  it('rollback-c21: the scalar model pair restores together under one exact target revision', async () => {
    configs.update(profile, { modelProvider: 'synthetic', modelId: 'new-model' }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const p = await repo.createAsync({ kind: 'refine-config', risk: 'high', status: 'measuring', title: 'Model rollback', ownerUserId: 7,
      targetRef: `agent_config:${profile}`, changeJson: JSON.stringify({ configPatch: { agentConfigId: profile, field: 'model', value: 'synthetic/new-model' } }),
      beforeSnapshotJson: JSON.stringify({ agentConfigId: profile, field: 'model', priorValue: 'synthetic/old-model', expectedAppliedValue: 'synthetic/new-model' }) });
    expect(await restore(p, await authority(p))).toBe('reverted');
    expect(configs.getById(profile)).toMatchObject({ modelProvider: 'synthetic', modelId: 'old-model' });
  });
  it('rollback-c22: proposal material changed after token mint leaves the target untouched', async () => {
    const p = await proposal(); const token = await authority(p);
    db.prepare('UPDATE agent_org_proposals SET provenance_json=?,revision=revision+1 WHERE id=?').run('{"source":"new-proof"}', p.id);
    expect(await restore(p, token)).toBe('conflict'); expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c23: an unsigned repair-chain override cannot widen a human rollback grant', async () => {
    const p = await proposal(); const token = await authority(p);
    expect(await revertProposal(p, { rollbackAuthority: token }, undefined, { expectedCurrentValue: 'NEW' })).toBe('unsupported-rollback-adapter');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c24: passive improved measurement remains available without any restore authority', async () => {
    const p = await repo.createAsync({ kind: 'refine-skill', risk: 'low', status: 'measuring', title: 'Improved body', ownerUserId: 7,
      changeJson: JSON.stringify({ skillName: 'sample', priorBody: 'OLD', revisedBody: 'NEW' }), beforeSnapshotJson: '{}' });
    expect(await measureProposal(p, { scoreSkillBody: async (_purpose, body) => ({ score: body === 'OLD' ? 20 : 90, reason: 'Synthetic comparison' }) })).toBe('kept');
    expect((await repo.findByIdAsync(p.id))?.status).toBe('active'); expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });

  it('rollback-c25: the closed preview shows exact bounded current/restored values and no filesystem path', async () => {
    const p = await proposal(); const view = orgProposalRollbackView(p, { id: 7, role: 'user' });
    expect(view.rollbackReview).toEqual({ action: 'rollback', targetType: 'agent_config', targetId: profile,
      profileLabel: 'Rollback target', field: 'system_prompt', currentValue: 'NEW', restoredValue: 'OLD' });
    expect(view.humanRollbackChallenge).toMatchObject({ proposalRevision: p.revision });
    expect(Object.keys(view.rollbackReview!)).toEqual(['action', 'targetType', 'targetId', 'profileLabel', 'field', 'currentValue', 'restoredValue']);
    expect(JSON.stringify(view.rollbackReview)).not.toContain(root);
  });
  it('rollback-c26: an owned-A proposal cannot read or restore an explicitly private-B target', async () => {
    const p = await proposal(); db.exec('ALTER TABLE agent_configs ADD COLUMN owner_user_id INTEGER; ALTER TABLE agent_configs ADD COLUMN visibility TEXT');
    db.prepare("UPDATE agent_configs SET owner_user_id=8,visibility='private' WHERE id=?").run(profile);
    const view = orgProposalRollbackView(p, { id: 7, role: 'user' });
    expect(view.rollbackReview).toBeNull(); expect(view.humanRollbackChallenge).toBeNull();
    expect(view.rollbackUnavailableReason).toBe('rollback-target-not-readable');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });
  it('rollback-c27: an oversized value needs a review expansion adapter and never receives an unseen-value challenge', async () => {
    const p = await proposal(); const body = 'X'.repeat(32769);
    configs.update(profile, { systemPrompt: body }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    db.prepare('UPDATE agent_org_proposals SET change_json=?,before_snapshot_json=?,revision=revision+1 WHERE id=?')
      .run(JSON.stringify({ configPatch: { agentConfigId: profile, field: 'system_prompt', value: body } }), JSON.stringify({ agentConfigId: profile, field: 'system_prompt', priorValue: 'OLD', expectedAppliedValue: body }), p.id);
    const current = (await repo.findByIdAsync(p.id))!; const view = orgProposalRollbackView(current, { id: 7, role: 'user' });
    expect(view.rollbackReview).toBeNull(); expect(view.humanRollbackChallenge).toBeNull();
    expect(view.rollbackUnavailableReason).toBe('rollback-preview-expansion-required');
  });

  it('rollback-c28: blocked projection compensates only the exact committed pair and preserves the manual retry path', async () => {
    const p = await proposal(); const token = await authority(p);
    const projection = await import('../services/opencode_agent_writer');
    vi.spyOn(projection, 'compareAndSetAgentProfileProjection').mockImplementationOnce(() => ({ status: 'blocked' }));
    expect(await restore(p, token)).toBe('conflict');
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW'); expect((await repo.findByIdAsync(p.id))?.status).toBe('measuring');
    expect(readFileSync(file, 'utf8')).toContain('NEW');
  });
  it('rollback-c29: compensation never overwrites an operator edit made after the restore pair committed', async () => {
    const p = await proposal(); const token = await authority(p);
    const projection = await import('../services/opencode_agent_writer');
    vi.spyOn(projection, 'compareAndSetAgentProfileProjection').mockImplementationOnce(() => {
      configs.update(profile, { systemPrompt: 'HUMAN' }); return { status: 'blocked' };
    });
    expect(await restore(p, token)).toBe('reconciliation-required');
    expect(configs.getById(profile)?.systemPrompt).toBe('HUMAN');
    expect((await repo.findByIdAsync(p.id))?.status).toBe('reconciliation-required');
  });

  it('rollback-c30: durable rollback audit records the authenticated signer and ignores body actor suggestions', async () => {
    const p = await proposal(); const data = signed(p);
    const token = await authorizeOrgProposalRollback(data.req, p, { ...data.body, actorUserId: 8, decidedByUserId: 0 });
    expect(await restore(p, token)).toBe('reverted');
    expect(JSON.parse((await repo.findByIdAsync(p.id))!.provenanceJson!).humanRollback).toMatchObject({ actorUserId: 7, decisionDigest: data.body.payloadDigest });
  });
  it('rollback-c31: changing HOME after authorization cannot redirect the profile restore', async () => {
    const p = await proposal(); const token = await authority(p); mkdirSync(join(root, 'other-home')); vi.stubEnv('HOME', join(root, 'other-home'));
    expect(await restore(p, token)).toBe('conflict'); expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
    expect(readFileSync(file, 'utf8')).toContain('NEW');
  });
  it('rollback-c32: two valid signatures for one exact state have only one winning restore', async () => {
    const p = await proposal(); const first = await authority(p); const second = await authority(p); const revision = configs.getById(profile)!.revision;
    expect(await Promise.all([restore(p, first), restore(p, second)])).toEqual(['reverted', 'conflict']);
    expect(configs.getById(profile)?.revision).toBe(revision + 1); expect(configs.getById(profile)?.systemPrompt).toBe('OLD');
  });

  it('rollback-c33: null prompt preimage cannot claim an effective restore when the writer would preserve NEW', async () => {
    const p = await proposal(); db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=?,revision=revision+1 WHERE id=?')
      .run(JSON.stringify({ agentConfigId: profile, field: 'system_prompt', priorValue: null, expectedAppliedValue: 'NEW' }), p.id);
    const view = orgProposalRollbackView((await repo.findByIdAsync(p.id))!, { id: 7, role: 'user' });
    expect(view.humanRollbackChallenge).toBeNull(); expect(view.rollbackUnavailableReason).toBe('rollback-empty-preimage-adapter-required');
  });
  it('rollback-c34: a divergent profile body before display receives no misleading DB-only current-value preview', async () => {
    const p = await proposal(); writeFileSync(file, 'HUMAN FILE\n');
    const view = orgProposalRollbackView(p, { id: 7, role: 'user' });
    expect(view.rollbackReview).toBeNull(); expect(view.humanRollbackChallenge).toBeNull();
    expect(view.rollbackUnavailableReason).toBe('rollback-profile-projection-divergent'); expect(readFileSync(file, 'utf8')).toBe('HUMAN FILE\n');
  });

  it('rollback-c35: divergent managed frontmatter before review cannot be hidden by a matching DB prompt', async () => {
    const p = await proposal(); writeFileSync(file, readFileSync(file, 'utf8').replace('mode: all', 'mode: subagent'));
    const view = orgProposalRollbackView(p, { id: 7, role: 'user' });
    expect(view.humanRollbackChallenge).toBeNull(); expect(view.rollbackUnavailableReason).toBe('rollback-profile-projection-divergent');
  });
  it('rollback-c36: a healthy canonical manager retains its preamble while exact prompt rollback succeeds', async () => {
    configs.update(profile, { isManager: true }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const p = await proposal(); expect(await restore(p, await authority(p))).toBe('reverted');
    expect(configs.getById(profile)?.systemPrompt).toBe('OLD'); expect(readFileSync(file, 'utf8')).toContain('Routing');
    expect(readFileSync(file, 'utf8')).toContain('OLD');
  });
  it('rollback-c37: a post-claim human file edit is refused at the real CAS handoff without overwriting it', async () => {
    const p = await proposal(); const token = await authority(p); const writer = await import('../services/opencode_agent_writer');
    const original = writer.compareAndSetAgentProfileProjection;
    vi.spyOn(writer, 'compareAndSetAgentProfileProjection').mockImplementationOnce((...args) => {
      writeFileSync(file, 'POST-CLAIM HUMAN\n'); return original(...args);
    });
    expect(await restore(p, token)).toBe('reconciliation-required');
    expect(readFileSync(file, 'utf8')).toBe('POST-CLAIM HUMAN\n');
    expect((await repo.findByIdAsync(p.id))?.status).toBe('reconciliation-required');
  });

  it('rollback-c38: mutating a returned plan cannot change the private signed projection authority', async () => {
    const p = await proposal(); const token = await authority(p); const plan = consumeOrgProposalRollbackAuthority(token, p);
    // Synthetic exact postclaim image, matching the real transaction, so a
    // missing deep-copy boundary would reach the actual writer rather than
    // fail for an unrelated not-yet-claimed status.
    db.transaction(() => {
      expect(compareAndSetConfigField(configs, profile, 'system_prompt', 'NEW', plan.targetRevision, 'OLD')).not.toBeNull();
      db.prepare("UPDATE agent_org_proposals SET status='reverted',revision=revision+1,measure_reason=?,provenance_json=?,updated_at=? WHERE id=?")
        .run('Exact human-approved rollback', plan.auditProvenanceJson, new Date().toISOString(), p.id);
    })();
    const writer = await import('../services/opencode_agent_writer'); const fakeConfig = { ...configs.getById(profile)!, systemPrompt: 'UNREVIEWED' };
    plan.projection.contents = writer.renderAgentProfileContents(fakeConfig, Buffer.from(plan.projection.snapshot.file!.bytesBase64, 'base64').toString('utf8'), writer.agentProfileRenderInputs(fakeConfig));
    expect(writer.compareAndSetAgentProfileProjection(fakeConfig, plan.projection.snapshot, plan.projection.contents, token).status).toBe('conflict');
    expect(readFileSync(file, 'utf8')).toContain('NEW'); expect(readFileSync(file, 'utf8')).not.toContain('UNREVIEWED');
  });

  it('rollback-c39: accepted options-position compatibility never relaxes a previously signed exact snapshot', async () => {
    configs.update(profile, { allowedSkillsJson: '["fixture-skill"]' }); expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const p = await proposal(); const token = await authority(p); const before = readFileSync(file, 'utf8');
    expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written'); const after = readFileSync(file, 'utf8');
    const { agentProfileProjectionBytesEquivalent } = await import('../services/opencode_agent_writer');
    expect(after).not.toBe(before); expect(agentProfileProjectionBytesEquivalent(before, after)).toBe(true);
    expect(await restore(p, token)).toBe('conflict'); expect(readFileSync(file, 'utf8')).toBe(after);
    expect(configs.getById(profile)?.systemPrompt).toBe('NEW');
  });

  it('rollback-c40: a verified null core-permission preimage restores inheritance and exact reviewed file bytes', async () => {
    const applied = '{"read":"allow"}';
    configs.update(profile, { corePermissionsJson: applied });
    expect(writeAgentProfileFile(configs.getById(profile)!)).toBe('written');
    const writer = await import('../services/opencode_agent_writer');
    const restored = { ...configs.getById(profile)!, corePermissionsJson: null };
    const expected = writer.renderAgentProfileContents(restored, readFileSync(file, 'utf8'), writer.agentProfileRenderInputs(restored));
    const changeJson = JSON.stringify({ scopePatch: { agentConfigId: profile, field: 'corePermissionsJson', set: { read: 'allow' } } });
    const snapshot = createScopeStateV2Snapshot(profile, 'corePermissionsJson', null, applied, changeJson, 'refine-scope');
    const p = await repo.createAsync({ kind: 'refine-scope', risk: 'high', status: 'active', title: 'Restore inherited core defaults', ownerUserId: 7,
      targetRef: `agent_config:${profile}`, changeJson, beforeSnapshotJson: JSON.stringify(snapshot) });
    const view = orgProposalRollbackView(p, { id: 7, role: 'user' });
    expect(view.rollbackReview).toMatchObject({ field: 'corePermissionsJson', currentValue: applied, restoredValue: null });
    expect(view.humanRollbackChallenge).not.toBeNull();
    expect(await restore(p, await authority(p))).toBe('reverted');
    expect(configs.getById(profile)?.corePermissionsJson).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe(expected);
    expect((await repo.findByIdAsync(p.id))?.status).toBe('reverted');
  });

});
