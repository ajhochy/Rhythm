/** Actual signed authority, raw applier, SQLite/file commit and controller projection.
 * Only the engine transport is inert; this is not real-engine runtime proof. */
import Database from 'better-sqlite3';
import { load as loadYaml } from 'js-yaml';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOrgProposalApplicationHuman, type OrgProposalApplicationHuman } from './helpers/org_proposal_application_human';
import type { RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
const engine = vi.hoisted(() => ({ hasOwnedEngine: true, catalogGeneration: 7, reloadSkillsSnapshot: vi.fn(),
  isReady: true, reloadSkills: vi.fn(async () => []), reloadConfig: vi.fn(async () => false) }));
vi.mock('../services/opencode_engine', () => ({ opencodeClient: engine, opencodeSessionMap: new Map() }));
let root: string; let db: Database.Database; let owner: number; let source: string;
let human: OrgProposalApplicationHuman;
let priorDb: ReturnType<typeof import('../database/db')['setDb']>;
let repo: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
const name = 'catalog-reviewed-skill';
const OLD = 'Exact prior instructions.\n'; const NEXT = 'Exact reviewed instructions.\n';
const target = () => join(root, 'skills', name, 'SKILL.md');
const draft = () => join(root, 'skills', 'drafts', name, 'SKILL.md');
const sha = (body: string) => createHash('sha256').update(body).digest('hex');
function receipt(id: string) {
  const raw = db.prepare('SELECT status,revision,before_snapshot_json FROM agent_org_proposals WHERE id=?').get(id) as {status: string; revision: number; before_snapshot_json: string};
  return { raw, publication: JSON.parse(raw.before_snapshot_json).generatedSkillPublication };
}
async function exactCatalog() {
  const { stripFrontmatterBlock } = await import('../services/skill_frontmatter');
  const text = existsSync(target()) ? readFileSync(target(), 'utf8') : null;
  const metadata = text === null ? null : loadYaml(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)![1]) as { description?: string };
  return { generation: engine.catalogGeneration, directory: homedir(), skills: text === null ? []
    : [{ name, location: target(), content: stripFrontmatterBlock(text), description: metadata?.description }] };
}
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); vi.stubEnv('AGENT_LOCAL', 'true');
  root = mkdtempSync(join(realpathSync(tmpdir()), 'rhythm-generated-catalog-'));
  mkdirSync(join(root, 'skills')); vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR', join(root, 'skills'));
  const { runMigrations } = await import('../database/migrations');
  const { setDb } = await import('../database/db'); db = new Database(':memory:'); runMigrations(db); priorDb = setDb(db);
  const { UsersRepository } = await import('../repositories/users_repository');
  const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
  owner = new UsersRepository().create({ name: 'Review owner', email: 'catalog-owner@example.invalid', role: 'admin' }).id;
  source = new AgentSessionsRepository().insert({ agentKind: 'codex', taskId: null, ownerUserId: owner, cwd: root, name: 'Owned catalog source' }).id;
  const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository'); repo = new AgentOrgProposalsRepository(db);
  const { registerAllProposalAppliers } = await import('../services/org_proposal_appliers_wiring'); registerAllProposalAppliers();
  human = await createOrgProposalApplicationHuman(owner);
  engine.hasOwnedEngine = true; engine.catalogGeneration = 7; engine.reloadSkillsSnapshot.mockImplementation(exactCatalog);
});
afterEach(async () => {
  human?.restore(); const { setDb } = await import('../database/db'); setDb(priorDb ?? null); db?.close();
  vi.unstubAllEnvs(); vi.resetModules();
  if (root && root.startsWith(join(realpathSync(tmpdir()), 'rhythm-generated-catalog-'))) rmSync(root, { recursive: true, force: true });
});
async function proposal(intent: 'create' | 'refine' | 'disable-legacy' = 'create', description?: string) {
  const { writeManagedSkill, writeDraftManagedSkill } = await import('../services/rhythm_managed_skills');
  if (intent === 'refine') writeManagedSkill({ name, body: OLD });
  if (intent === 'disable-legacy') writeDraftManagedSkill({ name, body: OLD, confidence: 0.9, sourceSessionId: source });
  const { captureGeneratedSkillReview } = await import('../services/generated_skill_review');
  const review = captureGeneratedSkillReview({ intent, skillName: name, sourceSessionId: source, sourceOwnerUserId: owner, body: NEXT, description });
  return repo.createAsync({ kind: intent === 'refine' ? 'refine-skill' : 'workflow-prompt-fix', risk: 'high', ownerUserId: owner,
    title: `Review ${intent}`, targetRef: `skill:${name}`, changeJson: JSON.stringify(intent === 'refine'
      ? { skillName: name, priorBody: OLD.trim(), revisedBody: NEXT, generatedSkillReview: review }
      : { rootCause: 'skill', skillName: name, ...(intent === 'create' ? { concreteFix: NEXT } : {}), generatedSkillReview: review }),
    provenanceJson: JSON.stringify({ source: 'automatic-skill-review', humanReviewRequired: true, sourceSessionId: source }) });
}
async function apply(p: RevisionedAgentOrgProposal) {
  const { applyApprovedProposalAsync } = await import('../services/org_proposal_apply_service');
  return applyApprovedProposalAsync({ proposal: p, decidedByUserId: owner, authority: await human.authority(p), proposalsRepo: repo,
    finalizePostApply: async () => null, measure: async () => { throw new Error('No measurement allowed'); } });
}
async function projected(id: string) {
  const { OrgProposalsController } = await import('../controllers/org_proposals_controller');
  let rows: Array<Record<string, unknown>> = []; let error: unknown;
  await new OrgProposalsController().list({ query: { status: 'applied' }, auth: { user: { id: owner, role: 'admin' } } } as never,
    { json(value: typeof rows) { rows = value; } } as never, value => { error = value; });
  if (error) throw error; return rows.find(row => row.id === id)!;
}
describe('postcommit exact generated skill engine observation', () => {
  it.each(['create', 'refine'] as const)('R01 confirms %s only after its actual file and pending receipt commit', async intent => {
    const p = await proposal(intent); let observed = false;
    engine.reloadSkillsSnapshot.mockImplementation(async () => {
      const { raw, publication } = receipt(p.id); expect(raw.status).toBe('applied');
      expect(publication.outcome).toBe('committed'); expect(publication.projection).toBe('pending-engine-reload');
      expect(existsSync(target())).toBe(true); observed = true;
      const snapshot = await exactCatalog(); expect(snapshot.skills[0].description).toBeUndefined(); return snapshot;
    });
    expect((await apply(p)).kind).toBe('applied'); expect(observed).toBe(true);
    const { publication } = receipt(p.id);
    expect(publication.projection).toBe('engine-catalog-confirmed');
    expect(publication.catalog).toMatchObject({ generation: 7, directory: homedir(), name, location: target(), contentSha256: sha(NEXT), absent: false });
    expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1); expect(engine.reloadSkills).not.toHaveBeenCalled(); expect(engine.reloadConfig).not.toHaveBeenCalled();
    const view = await projected(p.id); expect(view.generatedSkillState).toBe('catalog-confirmed');
    expect(view.changeJson).toBeNull(); expect(view.beforeSnapshotJson).toBeNull(); expect(view.provenanceJson).toBeNull(); expect(view.humanApprovalChallenge).toBeNull();
    expect(JSON.stringify(view)).not.toContain(root);
  });
  it('R09 confirms the exact present description together with body and location', async () => {
    const p = await proposal('create', 'Reviewed catalog description');
    engine.reloadSkillsSnapshot.mockImplementation(async () => {
      const snapshot = await exactCatalog(); expect(snapshot.skills[0].description).toBe('Reviewed catalog description'); return snapshot;
    });
    expect((await apply(p)).kind).toBe('applied'); expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
    expect(receipt(p.id).publication.projection).toBe('engine-catalog-confirmed');
  });
  it('R02 confirms disable only with a successful empty catalog and exact retained archive', async () => {
    const p = await proposal('disable-legacy'); const original = readFileSync(draft());
    expect((await apply(p)).kind).toBe('applied');
    const { publication } = receipt(p.id); expect(publication.projection).toBe('engine-catalog-confirmed');
    expect(publication.catalog).toMatchObject({ name, absent: true, location: null, contentSha256: null });
    expect(readFileSync(join(root, 'skills', publication.archiveRelativePath))).toEqual(original);
    expect(existsSync(target())).toBe(false); expect(existsSync(draft())).toBe(false);
  });
  it.each(['transport', 'empty', 'body', 'location', 'duplicate', 'generation', 'wrong-description', 'missing-description'] as const)('R03 %s leaves the committed target and pending receipt intact', async fault => {
    const p = await proposal('create', fault.endsWith('description') ? 'Reviewed catalog description' : undefined); let committed: string | undefined;
    engine.reloadSkillsSnapshot.mockImplementation(async () => {
      committed = readFileSync(target(), 'utf8');
      if (fault === 'transport') throw new Error('synthetic reload unavailable');
      const value = await exactCatalog();
      if (fault === 'empty') value.skills = [];
      if (fault === 'body') value.skills[0].content += 'stale';
      if (fault === 'location') value.skills[0].location = join(root, 'other', 'SKILL.md');
      if (fault === 'duplicate') value.skills.push({ ...value.skills[0], name: name.toUpperCase() });
      if (fault === 'generation') value.generation++;
      if (fault === 'wrong-description') value.skills[0].description = 'Stale catalog description';
      if (fault === 'missing-description') delete value.skills[0].description;
      return value;
    });
    expect((await apply(p)).kind).toBe('applied'); expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
    expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
    expect(readFileSync(target(), 'utf8')).toBe(committed);
    expect((await projected(p.id)).generatedSkillState).toBe('committed-pending-reload');
  });
  it('R04 disable transport failure cannot masquerade as a verified empty catalog', async () => {
    const p = await proposal('disable-legacy'); engine.reloadSkillsSnapshot.mockRejectedValue(new Error('synthetic failed response'));
    expect((await apply(p)).kind).toBe('applied'); expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
    expect(receipt(p.id).publication.projection).toBe('pending-engine-reload'); expect(existsSync(draft())).toBe(false);
  });
  it.each(['file', 'sidecar', 'source-owner', 'proposal'] as const)('R05 a %s change during reload cannot gain confirmation or be overwritten', async fault => {
    const p = await proposal();
    engine.reloadSkillsSnapshot.mockImplementation(async () => {
      const snapshot = await exactCatalog();
      if (fault === 'file') writeFileSync(target(), 'Independent human replacement.');
      if (fault === 'sidecar') db.prepare('UPDATE agent_skills SET description=? WHERE title=?').run('Independent metadata', name);
      if (fault === 'source-owner') db.prepare('UPDATE agent_sessions SET owner_user_id=NULL WHERE id=?').run(source);
      if (fault === 'proposal') db.prepare('UPDATE agent_org_proposals SET revision=revision+1 WHERE id=?').run(p.id);
      return snapshot;
    });
    expect((await apply(p)).kind).toBe('applied'); expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
    expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
    if (fault === 'file') expect(readFileSync(target(), 'utf8')).toBe('Independent human replacement.');
    if (fault === 'sidecar') expect(db.prepare('SELECT description FROM agent_skills WHERE title=?').get(name)).toEqual({ description: 'Independent metadata' });
    if (fault === 'source-owner') expect(db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(source)).toEqual({ owner_user_id: null });
  });
  it('R06 a SQL trigger that changes the confirmation postimage rolls back only the receipt update', async () => {
    const p = await proposal();
    engine.reloadSkillsSnapshot.mockImplementation(async () => {
      db.exec(`CREATE TRIGGER catalog_receipt_drift AFTER UPDATE OF before_snapshot_json ON agent_org_proposals WHEN NEW.id='${p.id}' BEGIN UPDATE agent_org_proposals SET owner_user_id=NULL WHERE id=NEW.id; END;`);
      return exactCatalog();
    });
    expect((await apply(p)).kind).toBe('applied'); expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
    expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
    expect((await repo.findByIdAsync(p.id))!.ownerUserId).toBe(owner); expect(existsSync(target())).toBe(true);
  });
  it.each(['database', 'verifier'] as const)('R08 retired %s cannot write a confirmed receipt or compensate the committed file', async fault => {
    const p = await proposal(); const { setDb } = await import('../database/db');
    const { env } = await import('../config/env'); const publicKey = env.humanApprovalPublicKey;
    const replacement = new Database(':memory:'); let committed: string | undefined;
    engine.reloadSkillsSnapshot.mockImplementation(async () => {
      const snapshot = await exactCatalog(); committed = readFileSync(target(), 'utf8');
      if (fault === 'database') setDb(replacement); else env.humanApprovalPublicKey = 'retired-synthetic-verifier';
      return snapshot;
    });
    try {
      await expect(apply(p)).rejects.toThrow(); expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
      expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
      expect(readFileSync(target(), 'utf8')).toBe(committed);
    } finally { setDb(db); env.humanApprovalPublicKey = publicKey; replacement.close(); }
  });
  it('R07 unavailable owned engine leaves pending without sending even a reload', async () => {
    engine.hasOwnedEngine = false; const p = await proposal();
    expect((await apply(p)).kind).toBe('applied'); expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
    expect(engine.reloadSkillsSnapshot).not.toHaveBeenCalled();
  });

  it('R10 claim status trigger changing unreviewed target material cannot acquire catalog confirmation', async () => {
    const p = await proposal();
    db.exec(`CREATE TRIGGER change_pending_target AFTER UPDATE OF status ON agent_org_proposals
      WHEN NEW.id='${p.id}' AND OLD.status='approved' AND NEW.status='applied'
      BEGIN UPDATE agent_org_proposals SET target_ref='skill:independent-target' WHERE id=NEW.id; END`);
    expect((await apply(p)).kind).toBe('applied');
    expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
    expect(db.prepare('SELECT target_ref FROM agent_org_proposals WHERE id=?').get(p.id)).toEqual({target_ref:'skill:independent-target'});
    expect(engine.reloadSkillsSnapshot).not.toHaveBeenCalled();
    const { stripFrontmatterBlock } = await import('../services/skill_frontmatter');
    expect(stripFrontmatterBlock(readFileSync(target(),'utf8'))).toBe(NEXT);
  });

  it('R11 engine retirement inside actual receipt SQL rolls back only confirmation and retains committed target', async () => {
    const p = await proposal();
    db.function('retire_observed_engine', () => { engine.hasOwnedEngine=false; engine.catalogGeneration++; return 0; });
    db.exec(`CREATE TRIGGER retire_receipt_engine AFTER UPDATE OF before_snapshot_json ON agent_org_proposals
      WHEN NEW.id='${p.id}' AND NEW.before_snapshot_json LIKE '%engine-catalog-confirmed%'
      BEGIN SELECT retire_observed_engine(); END`);
    expect((await apply(p)).kind).toBe('applied');
    expect(receipt(p.id).publication.projection).toBe('pending-engine-reload');
    expect(engine.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);
    expect(engine.hasOwnedEngine).toBe(false);
    const { stripFrontmatterBlock } = await import('../services/skill_frontmatter');
    expect(stripFrontmatterBlock(readFileSync(target(),'utf8'))).toBe(NEXT);
  });

});
