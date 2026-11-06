import Database from 'better-sqlite3';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { env } from '../../config/env';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { writeAgentProfileFile } from '../opencode_agent_writer';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { AgentCookbookRepository } from '../../repositories/agent_cookbook_repository';
import type { RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';
import { OrgProposalsController } from '../../controllers/org_proposals_controller';
import { canonicalHumanApprovalDecision, HUMAN_APPROVAL_CAPABILITY_HEADER } from '../../security/human_approval_security';
import { orgProposalHumanApprovalChallenge, authorizeOrgProposalHumanApplication } from '../../security/org_proposal_human_authority';
import { orgProposalRollbackView } from '../../security/org_proposal_rollback_authority';
import { applyApprovedProposalAsync } from '../org_proposal_apply_service';
import { writeManagedSkill } from '../rhythm_managed_skills';
import { createBodyHumanFixture, type BodyHumanFixture } from '../../__tests__/helpers/body_human_fixture';
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false,
  reloadConfig: vi.fn(async () => true), reloadSkills: vi.fn(async () => []), listSkills: vi.fn(async () => []) } }));
let db: Database.Database, previous: ReturnType<typeof setDb>, h: BodyHumanFixture;
let signingKey: KeyObject, capability: string;
beforeEach(async () => {
  db = new Database(':memory:'); runMigrations(db); previous = setDb(db); h = await createBodyHumanFixture();
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), jwk = key.publicKey.export({ format: 'jwk' });
  signingKey = key.privateKey; capability = randomBytes(32).toString('base64url');
  Object.assign(env, { humanApprovalCapabilitySha256: createHash('sha256').update(capability).digest('hex'),
    humanApprovalPublicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64') });
});
afterEach(() => { vi.useRealTimers(); h.dispose(); setDb(previous); db.close(); vi.restoreAllMocks(); });
function request(proposal: RevisionedAgentOrgProposal, rollback = false): Request {
  const challenge = rollback
    ? orgProposalRollbackView(proposal, { id: h.actorId, role: 'admin' }).humanRollbackChallenge
    : orgProposalHumanApprovalChallenge(proposal, { approverUserId: h.actorId });
  expect(challenge).not.toBeNull();
  if (!challenge) throw new Error('Actual displayed rollback challenge unavailable');
  const signature = sign('sha256', Buffer.from(canonicalHumanApprovalDecision({ approvalId: proposal.id,
    status: 'approved', decisionNonce: challenge.decisionNonce, payloadDigest: challenge.payloadDigest })), signingKey).toString('base64');
  return { params: { id: proposal.id }, auth: { user: { id: h.actorId, role: 'admin' } },
    header: (name: string) => name === HUMAN_APPROVAL_CAPABILITY_HEADER ? capability : undefined,
    body: { ...challenge, signature } } as unknown as Request;
}
async function forward(proposal: RevisionedAgentOrgProposal): Promise<RevisionedAgentOrgProposal> {
  const req = request(proposal), authority = await authorizeOrgProposalHumanApplication(req, proposal, req.body);
  const measurement = vi.fn(async () => 'skipped' as const);
  const result = await applyApprovedProposalAsync({ proposal, authority, decidedByUserId: h.actorId,
    finalizePostApply: async () => null, measure: measurement });
  expect(result.kind).toBe('applied'); expect(measurement).not.toHaveBeenCalled();
  const current = (await h.proposals.findByIdAsync(proposal.id))!;
  expect(current.status).toBe('applied'); expect(current.beforeSnapshotJson).toContain('bodyReceipt');
  return current;
}
async function invoke(req: Request) {
  const json = vi.fn(); let failure: unknown;
  await new OrgProposalsController().revert(req, { json } as unknown as Response, error => { failure = error; });
  return { json, failure };
}
async function recipe() {
  const recipes = new AgentCookbookRepository(), prior = '["Original step"]', revised = '["Reviewed step"]';
  const target = await recipes.createAsync({ title: 'Exact applied recipe', ownerUserId: h.actorId, stepsJson: prior });
  const proposal = await h.persist({ kind: 'refine-recipe', risk: 'high', ownerUserId: h.actorId,
    title: 'Review recipe', targetRef: `recipe:${target.id}`,
    changeJson: JSON.stringify({ recipeId: target.id, priorStepsJson: prior, revisedStepsJson: revised }) });
  const applied = await forward(proposal); return { recipes, target, prior, revised, applied };
}
it('AB01 an actual nonmeasurable recipe is reviewed and signed through controller inverse directly from applied', async () => {
  const f = await recipe(); expect((await f.recipes.findByIdAsync(f.target.id))!.stepsJson).toBe(f.revised);
  const result = await invoke(request(f.applied, true));
  expect(result.failure).toBeUndefined(); expect(result.json).toHaveBeenCalledOnce();
  expect(result.json.mock.calls[0][0].status).toBe('reverted');
  expect((await f.recipes.findByIdAsync(f.target.id))!.stepsJson).toBe(f.prior);
  expect((await h.proposals.findByIdAsync(f.applied.id))!.status).toBe('reverted');
});
it('AB02 explicit nonmeasurable consolidation restores both actual files and rows directly from applied', async () => {
  const skills = new AgentSkillsRepository(), a = skills.create({ title: 'applied-survivor', body: 'A before', status: 'active' }),
    b = skills.create({ title: 'applied-retired', body: 'B before', status: 'published' });
  writeManagedSkill({ name: a.title, body: a.body! }); writeManagedSkill({ name: b.title, body: b.body! });
  const fileA = join(h.managed, a.title, 'SKILL.md'), fileB = join(h.managed, b.title, 'SKILL.md');
  const bytesA = readFileSync(fileA), bytesB = readFileSync(fileB);
  const p = await h.persist({ kind: 'consolidate-skill', risk: 'high', ownerUserId: h.actorId,
    title: 'Review explicit consolidation', targetRef: `skill:${a.id}`,
    changeJson: JSON.stringify({ survivorSkillId: a.id, retiredSkillId: b.id, priorSurvivorBody: a.body, priorRetiredBody: b.body, revisedBody: 'Exact merged body' }) });
  const applied = await forward(p); expect(skills.getById(b.id)!.status).toBe('retired');
  const result = await invoke(request(applied, true)); expect(result.failure).toBeUndefined();
  expect(result.json.mock.calls[0][0].status).toBe('reverted');
  expect(readFileSync(fileA)).toEqual(bytesA); expect(readFileSync(fileB)).toEqual(bytesB);
  expect(skills.getById(a.id)).toMatchObject({ body: a.body, status: a.status });
  expect(skills.getById(b.id)).toMatchObject({ body: b.body, status: b.status });
});
it.each(['missing', 'forged'] as const)('AB03 an applied %s receipt stays unavailable without any target or proposal write', async mode => {
  const f = await recipe();
  const snapshot = mode === 'missing' ? JSON.stringify({ recipeId: f.target.id, priorStepsJson: f.prior })
    : JSON.stringify({ bodyReceipt: { version: 1, phase: 'committed', materialDigest: 'forged' } });
  db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run(snapshot, f.applied.id);
  const current = (await h.proposals.findByIdAsync(f.applied.id))!, raw = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(current.id),
    target = db.prepare('SELECT * FROM agent_cookbook WHERE id=?').get(f.target.id);
  expect(orgProposalRollbackView(current, { id: h.actorId, role: 'admin' }).humanRollbackChallenge).toBeNull();
  const result = await invoke({ params: { id: current.id }, auth: { user: { id: h.actorId, role: 'admin' } }, body: {} } as unknown as Request);
  expect(result.failure).toMatchObject({ statusCode: 409 }); expect(result.json).not.toHaveBeenCalled();
  expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(current.id)).toEqual(raw);
  expect(db.prepare('SELECT * FROM agent_cookbook WHERE id=?').get(f.target.id)).toEqual(target);
});
it('AB04 applied non-body proposals do not acquire rollback support from the status extension', async () => {
  const priorEnv = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
  // The actual fixture already admits a private native HOME. Enable only the
  // real local profile writer here; the engine transport remains inert.
  delete process.env.VITEST; process.env.NODE_ENV = 'development';
  try {
    const configs = new AgentConfigsRepository(), prior = 'Original scalar prompt', revised = 'Reviewed scalar prompt';
    const profile = configs.insert({ label: 'Exact scalar status control', icon: 'sparkles', isAgent: true,
      systemPrompt: prior, modelProvider: 'openai', modelId: 'gpt-4o-mini',
      allowedSkillsJson: '[]', allowedMcpsJson: '[]' });
    expect(writeAgentProfileFile(profile)).toBe('written');
    const path = join(h.home, '.config', 'opencode', 'agents', `${profile.id}.md`), originalBytes = readFileSync(path);
    expect(originalBytes.toString('utf8')).toContain(prior);
    const p = await h.persist({ kind: 'refine-config', risk: 'high', ownerUserId: h.actorId,
      title: 'Review exact scalar', targetRef: `profile:${profile.id}`,
      changeJson: JSON.stringify({ configPatch: { agentConfigId: profile.id, field: 'system_prompt', value: revised } }) });
    const req = request(p), authority = await authorizeOrgProposalHumanApplication(req, p, req.body);
    const measurement = vi.fn(async () => 'skipped' as const);
    const applied = await applyApprovedProposalAsync({ proposal: p, authority, decidedByUserId: h.actorId,
      finalizePostApply: async () => null, measure: measurement });
    expect(applied.kind).toBe('applied'); expect(measurement).toHaveBeenCalledOnce();
    const measuring = (await h.proposals.findByIdAsync(p.id))!;
    expect(measuring.status).toBe('measuring');
    expect(JSON.parse(measuring.beforeSnapshotJson!)).toEqual({ agentConfigId: profile.id,
      field: 'system_prompt', priorValue: prior, expectedAppliedValue: revised });
    expect(configs.getById(profile.id)!.systemPrompt).toBe(revised);
    const bytes = readFileSync(path); expect(bytes.toString('utf8')).toContain(revised); expect(bytes).not.toEqual(originalBytes);
    expect(orgProposalRollbackView(measuring, { id: h.actorId, role: 'admin' }).humanRollbackChallenge).not.toBeNull();

    // Negative state fixture only: the real forward writer above reached
    // measuring. Change no reviewed material or target to test the status gate.
    const rawMeasuring = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id);
    expect(db.prepare("UPDATE agent_org_proposals SET status='applied', revision=revision+1 WHERE id=? AND status='measuring' AND revision=?")
      .run(p.id, measuring.revision).changes).toBe(1);
    const current = (await h.proposals.findByIdAsync(p.id))!, raw = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id),
      target = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(profile.id);
    expect(raw).toEqual({ ...(rawMeasuring as Record<string, unknown>), status: 'applied', revision: measuring.revision + 1 });
    expect(orgProposalRollbackView(current, { id: h.actorId, role: 'admin' }).humanRollbackChallenge).toBeNull();
    const result = await invoke({ params: { id: current.id }, auth: { user: { id: h.actorId, role: 'admin' } }, body: {} } as unknown as Request);
    expect(result.failure).toMatchObject({ statusCode: 409 }); expect(result.json).not.toHaveBeenCalled();
    expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id)).toEqual(raw);
    expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(profile.id)).toEqual(target);
    expect(readFileSync(path)).toEqual(bytes);
  } finally {
    if (priorEnv.VITEST === undefined) delete process.env.VITEST; else process.env.VITEST = priorEnv.VITEST;
    if (priorEnv.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = priorEnv.NODE_ENV;
  }
});
it('AB05 actual recipe edit and exact content restoration require a fresh full-current-row signature', async () => {
  const f = await recipe(), oldRequest = request(f.applied, true);
  const original = (await f.recipes.findByIdAsync(f.target.id))!;
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.parse(original.updatedAt) + 1000));
  await f.recipes.updateAsync(f.target.id, { stepsJson: '["Independent human step"]' });
  const first = await invoke(oldRequest); expect(first.failure).toMatchObject({ statusCode: 409 });
  expect((await f.recipes.findByIdAsync(f.target.id))!.stepsJson).toBe('["Independent human step"]');
  vi.setSystemTime(new Date(Date.parse(original.updatedAt) + 2000));
  await f.recipes.updateAsync(f.target.id, { stepsJson: f.revised });
  const restored = (await f.recipes.findByIdAsync(f.target.id))!; expect(restored.updatedAt).not.toBe(original.updatedAt);
  const stale = await invoke(oldRequest); expect(stale.failure).toMatchObject({ statusCode: 409 });
  expect((await f.recipes.findByIdAsync(f.target.id))!.stepsJson).toBe(f.revised);
  const fresh = await invoke(request(f.applied, true)); expect(fresh.failure).toBeUndefined();
  expect((await f.recipes.findByIdAsync(f.target.id))!.stepsJson).toBe(f.prior);
  expect((await h.proposals.findByIdAsync(f.applied.id))!.status).toBe('reverted');
});
it('AB06 a recipe title change is not admitted as a timestamp-only successor', async () => {
  const f = await recipe(); await f.recipes.updateAsync(f.target.id, { title: 'Independent renamed recipe' });
  const raw = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.applied.id),
    target = db.prepare('SELECT * FROM agent_cookbook WHERE id=?').get(f.target.id);
  expect(orgProposalRollbackView(f.applied, { id: h.actorId, role: 'admin' }).humanRollbackChallenge).toBeNull();
  const result = await invoke({ params: { id: f.applied.id }, auth: { user: { id: h.actorId, role: 'admin' } }, body: {} } as unknown as Request);
  expect(result.failure).toMatchObject({ statusCode: 409 }); expect(result.json).not.toHaveBeenCalled();
  expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.applied.id)).toEqual(raw);
  expect(db.prepare('SELECT * FROM agent_cookbook WHERE id=?').get(f.target.id)).toEqual(target);
});
