/** Source/HTTP contracts only; real-engine discovery remains a separate sandbox gate. */
import Database from 'better-sqlite3';
import express from 'express';
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';

type Intent = 'create' | 'refine' | 'promote-legacy' | 'replace-legacy' | 'disable-legacy';
let root: string;
let db: Database.Database;
let close: (() => Promise<void>) | undefined;
let baseUrl: string;
let human: OrgProposalRouteHuman;
let headers: Record<string, string>;
let ownerId: number;
let sourceId: string;
let proposals: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
let previousDb: ReturnType<typeof import('../database/db')['setDb']>;
const name = 'review-fixture-skill';
const OLD = 'Keep the existing exact instructions.\n';
const NEW = 'Use the exact reviewed replacement.\n';
// Existing managed/draft renderers place one blank line after the YAML fence.
const FILE_BODY = '\n' + OLD;
const managed = () => join(root, 'skills', name, 'SKILL.md');
const draft = () => join(root, 'skills', 'drafts', name, 'SKILL.md');

vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => undefined) } }));

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('AGENT_LOCAL', 'true');
  root = mkdtempSync(join(realpathSync(tmpdir()), 'rhythm-generated-publication-'));
  mkdirSync(join(root, 'skills'));
  vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR', join(root, 'skills'));
  // The file/SQLite contracts must never start a model or engine operation.
  vi.doMock('../services/org_proposal_measure', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../services/org_proposal_measure')>()),
    measureProposal: vi.fn().mockResolvedValue(undefined),
  }));
  const { runMigrations } = await import('../database/migrations');
  const { setDb } = await import('../database/db');
  db = new Database(':memory:');
  runMigrations(db);
  previousDb = setDb(db);
  const { UsersRepository } = await import('../repositories/users_repository');
  const { SessionsRepository } = await import('../repositories/sessions_repository');
  const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
  const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
  const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository');
  ownerId = new UsersRepository().create({ name: 'Generated skill reviewer', email: 'generated-reviewer@example.invalid', role: 'admin' }).id;
  const session = await new SessionsRepository().createAsync(ownerId);
  human = await createOrgProposalRouteHuman();
  headers = { Authorization: `Bearer ${session.token}`, ...human.capabilityHeader };
  const config = new AgentConfigsRepository().insert({ id: name, label: 'Same name must not grant', icon: 'shield', allowedSkillsJson: '["existing-only"]' });
  sourceId = new AgentSessionsRepository().insert({ agentKind: 'codex', taskId: null, profileId: config.id as never, ownerUserId: ownerId, cwd: root, name: 'Synthetic generated skill source' }).id;
  proposals = new AgentOrgProposalsRepository(db);
  const { registerAllProposalAppliers } = await import('../services/org_proposal_appliers_wiring');
  registerAllProposalAppliers();
  const { default: router } = await import('../routes/org_proposals_routes');
  const { errorHandler } = await import('../middleware/error_handler');
  const app = express();
  app.use(express.json());
  app.use('/agent-org-proposals', router);
  app.use(errorHandler);
  ({ baseUrl, close } = await startTestServer(app));
});

afterEach(async () => {
  await close?.();
  human?.restore();
  const { setDb } = await import('../database/db');
  setDb(previousDb ?? null);
  db?.close();
  vi.doUnmock('../services/org_proposal_measure');
  vi.unstubAllEnvs();
  vi.resetModules();
  // Parent retains this exact synthetic root; no recursive cleanup.
});

async function candidate(intent: Intent) {
  const files = await import('../services/rhythm_managed_skills');
  if (intent === 'refine') files.writeManagedSkill({ name, body: OLD });
  if (intent.endsWith('-legacy')) files.writeDraftManagedSkill({ name, body: OLD, confidence: 0.9, sourceSessionId: sourceId });
  // This read-only builder is staged before RED. Only the applier routing is withheld.
  const { captureGeneratedSkillReview } = await import('../services/generated_skill_review');
  const marker = captureGeneratedSkillReview({ intent, skillName: name, sourceSessionId: sourceId,
    sourceOwnerUserId: ownerId, body: intent === 'promote-legacy' ? OLD : NEW });
  const change = intent === 'refine'
    ? { skillName: name, priorBody: OLD.trim(), revisedBody: NEW, generatedSkillReview: marker }
    : { rootCause: 'skill', skillName: name, ...(intent === 'disable-legacy' ? {} : { concreteFix: intent === 'promote-legacy' ? OLD : NEW }), generatedSkillReview: marker };
  return proposals.createAsync({ kind: intent === 'refine' ? 'refine-skill' : 'workflow-prompt-fix', risk: 'high',
    ownerUserId: ownerId, targetRef: `skill:${name}`, title: `Review ${intent}`,
    changeJson: JSON.stringify(change), provenanceJson: JSON.stringify({ source: 'automatic-skill-review',
      humanReviewRequired: true, sourceSessionId: sourceId }) });
}
async function approve(proposal: Awaited<ReturnType<typeof candidate>>) {
  const decision = await human.displayedDecision(baseUrl, headers, proposal.id);
  return fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(decision),
  });
}
function profileUnchanged() {
  expect(db.prepare('SELECT allowed_skills_json FROM agent_configs WHERE id=?').get(name)).toEqual({ allowed_skills_json: '["existing-only"]' });
}
function allSkillFiles(dir = join(root, 'skills')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? allSkillFiles(join(dir, entry.name)) : entry.name === 'SKILL.md' ? [join(dir, entry.name)] : []);
}



async function recommendation() {
  (await import('../services/rhythm_managed_skills')).writeDraftManagedSkill({ name, body: OLD, confidence: 0.9, sourceSessionId: sourceId });
  return proposals.createAsync({ kind: 'refine-skill', risk: 'high', ownerUserId: ownerId, targetRef: `skill:${name}`,
    title: 'Review legacy recommendation', changeJson: JSON.stringify({ skillName: name, priorBody: OLD.trim(), revisedBody: NEW,
      description: null, generatedSkillReview: { version: 1, intent: 'refine', expectedPriorBody: OLD.trim() } }),
    provenanceJson: JSON.stringify({ source: 'automatic-skill-review', humanReviewRequired: true,
      sourceSessionId: sourceId, generatedBy: 'bounded-harvest-review' }) });
}
async function prepare(id: string, revision: number, action: string, extra = {}) {
  return fetch(`${baseUrl}/agent-org-proposals/${id}/prepare-generated-skill`, { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ proposalRevision: revision, action, ...extra }) });
}
describe('explicit legacy generated skill preparation', () => {
  it('L-H06 a mixed tool/generated marker cannot recover a conditional signing challenge', async () => {
    const held = await recommendation();
    db.prepare("UPDATE agent_org_proposals SET kind='tool-install',status='sandbox-vetted' WHERE id=?").run(held.id);
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=sandbox-vetted`, { headers });
    expect(response.status).toBe(200); const rows = await response.json() as Array<Record<string, any>>;
    expect(rows[0].generatedSkillReview.contentState).toBe('invalid');
    expect(rows[0].humanApprovalChallenge).toBeNull(); expect(rows[0].humanApprovalConditionalChallenge).toBeNull();
  });

  it('L-H00 two concurrent preparations consume exactly one proposed revision without publishing', async () => {
    const held = await recommendation(); const before = readFileSync(draft());
    const responses = await Promise.all([prepare(held.id, held.revision!, 'promote-legacy'), prepare(held.id, held.revision!, 'disable-legacy')]);
    expect(responses.map(result => result.status).sort()).toEqual([200, 409]);
    expect((await proposals.findByIdAsync(held.id))?.revision).toBe(held.revision! + 1);
    expect(readFileSync(draft())).toEqual(before); expect(existsSync(managed())).toBe(false);
  });

  it.each(['promote-legacy', 'replace-legacy', 'disable-legacy'])('L-H01 %s prepares exact review, then requires a separate signed approval', async action => {
    const held = await recommendation(); const before = readFileSync(draft());
    const listed = await (await fetch(`${baseUrl}/agent-org-proposals?status=proposed`, { headers })).json() as Array<Record<string, any>>;
    expect(listed[0].humanApprovalChallenge).toBeNull();
    expect(listed[0].legacySkillPreparation).toMatchObject({ proposalRevision: held.revision, skillName: name, priorBody: OLD.trim(), candidateBody: NEW });
    const response = await prepare(held.id, held.revision!, action, action === 'replace-legacy' ? { replacementBody: 'Explicit replacement\n' } : {});
    expect(response.status).toBe(200); const review = await response.json() as Record<string, any>;
    expect(review.status).toBe('proposed'); expect(review.generatedSkillReview.contentState).toBe('complete');
    expect(review.generatedSkillReview.action).toBe(action); expect(review.humanApprovalChallenge.proposalRevision).toBe(held.revision! + 1);
    expect(review.generatedSkillReview.priorBody).toBe(FILE_BODY);
    expect(review.generatedSkillReview.reviewedBody).toBe(action === 'disable-legacy' ? null : action === 'promote-legacy' ? FILE_BODY : 'Explicit replacement\n');
    expect(review.changeJson).toBeNull(); expect(review.provenanceJson).toBeNull(); expect(review.legacySkillPreparation).toBeNull();
    expect(readFileSync(draft())).toEqual(before); expect(existsSync(managed())).toBe(false); profileUnchanged();
    expect((await prepare(held.id, held.revision!, action, action === 'replace-legacy' ? { replacementBody: 'Explicit replacement\n' } : {})).status).toBe(409);
    const decision = await human.displayedDecision(baseUrl, headers, held.id);
    const applied = await fetch(`${baseUrl}/agent-org-proposals/${held.id}/approve`, { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(decision) });
    expect(applied.status).toBe(200); expect((await applied.json() as Record<string, any>).generatedSkillState).toBe('committed-pending-reload');
    expect(existsSync(draft())).toBe(false); profileUnchanged();
  });
  it.each(['target-body', 'description', 'source-owner', 'proposal-revision', 'proposal-status'] as const)('L-H02 stale %s refuses preparation without writes', async fault => {
    const held = await recommendation();
    if (fault === 'target-body') writeFileSync(draft(), readFileSync(draft(), 'utf8') + '\nNewer edit\n');
    if (fault === 'description') writeFileSync(draft(), readFileSync(draft(), 'utf8').replace('---\n', '---\ndescription: "Newer description"\n'));
    if (fault === 'source-owner') db.prepare('UPDATE agent_sessions SET owner_user_id=NULL WHERE id=?').run(sourceId);
    if (fault === 'proposal-revision') db.prepare('UPDATE agent_org_proposals SET revision=revision+1 WHERE id=?').run(held.id);
    if (fault === 'proposal-status') db.prepare("UPDATE agent_org_proposals SET status='rejected',revision=revision+1 WHERE id=?").run(held.id);
    const row = await proposals.findByIdAsync(held.id); const bytes = readFileSync(draft());
    expect((await prepare(held.id, held.revision!, 'promote-legacy')).status).toBe(409);
    expect(await proposals.findByIdAsync(held.id)).toEqual(row); expect(readFileSync(draft())).toEqual(bytes); expect(existsSync(managed())).toBe(false);
  });
  it('L-H03 no implicit action, empty replacement, oversized replacement or hidden body fields may prepare', async () => {
    const held = await recommendation();
    for (const [action, extra] of [['guess', {}], ['replace-legacy', {}], ['replace-legacy', { replacementBody: '' }],
      ['replace-legacy', { replacementBody: 'x'.repeat(12001) }], ['promote-legacy', { replacementBody: NEW }], ['disable-legacy', { ownerUserId: ownerId }]] as const) {
      expect((await prepare(held.id, held.revision!, action, extra)).status).toBe(400);
    }
    expect((await proposals.findByIdAsync(held.id))?.revision).toBe(held.revision); expect(existsSync(managed())).toBe(false);
  });
  it('L-H04 desktop capability and exact owner are required; global NULL is not inferred from a source session', async () => {
    const held = await recommendation(); const body = JSON.stringify({ proposalRevision: held.revision, action: 'promote-legacy' });
    expect((await fetch(`${baseUrl}/agent-org-proposals/${held.id}/prepare-generated-skill`, { method: 'POST',
      headers: { Authorization: headers.Authorization, 'Content-Type': 'application/json' }, body })).status).toBe(403);
    db.prepare('UPDATE agent_org_proposals SET owner_user_id=NULL WHERE id=?').run(held.id);
    expect((await prepare(held.id, held.revision!, 'promote-legacy')).status).toBe(404);
    expect(existsSync(managed())).toBe(false);
  });
  it.each(['file', 'sidecar'] as const)('L-H05 prepared %s CAS retires a later signed approval', async fault => {
    const held = await recommendation(); const response = await prepare(held.id, held.revision!, 'disable-legacy');
    expect(response.status).toBe(200); const signed = await human.displayedDecision(baseUrl, headers, held.id);
    if (fault === 'file') writeFileSync(draft(), readFileSync(draft(), 'utf8') + '\nIndependent edit after preparation\n');
    else db.prepare("INSERT INTO agent_skills(id,title,body,status,confidence,uses,version,created_at,updated_at) VALUES ('human-sidecar',?,?,'active',1,0,1,'now','now')").run(name, 'Human sidecar');
    const before = readFileSync(draft());
    const applied = await fetch(`${baseUrl}/agent-org-proposals/${held.id}/approve`, { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(signed) });
    expect(applied.status).toBe(409); expect(readFileSync(draft())).toEqual(before); expect(existsSync(managed())).toBe(false);
  });
  it.each(['promote-legacy', 'replace-legacy', 'disable-legacy'])('L-H07 rewrite-needed %s prepares exact bytes without changing the legacy target', async action => {
    const held = await recommendation();
    const original = readFileSync(draft(), 'utf8');
    expect(original).toContain('status: draft');
    writeFileSync(draft(), original.replace('status: draft', 'status: rewrite-needed'));
    const before = readFileSync(draft());
    const response = await prepare(held.id, held.revision!, action, action === 'replace-legacy' ? { replacementBody: NEW } : {});
    expect(response.status).toBe(200); const review = await response.json() as Record<string, any>;
    expect(review.generatedSkillReview).toMatchObject({ contentState: 'complete', action, priorBody: FILE_BODY,
      reviewedBody: action === 'disable-legacy' ? null : action === 'promote-legacy' ? FILE_BODY : NEW });
    expect(review.humanApprovalChallenge.proposalRevision).toBe(held.revision! + 1);
    expect(readFileSync(draft())).toEqual(before); expect(existsSync(managed())).toBe(false); profileUnchanged();
    const stored = JSON.parse((await proposals.findByIdAsync(held.id))!.changeJson!).generatedSkillReview;
    expect(Buffer.from(stored.expectedFile.bytesBase64, 'base64')).toEqual(before);
  });
  it.each(['active', 'disabled', 'unrecognized'])('L-H08 non-held legacy status %s cannot prepare', async status => {
    const held = await recommendation();
    writeFileSync(draft(), readFileSync(draft(), 'utf8').replace('status: draft', `status: ${status}`));
    const before = readFileSync(draft()); const row = await proposals.findByIdAsync(held.id);
    expect((await prepare(held.id, held.revision!, 'promote-legacy')).status).toBe(409);
    expect(await proposals.findByIdAsync(held.id)).toEqual(row); expect(readFileSync(draft())).toEqual(before);
    expect(existsSync(managed())).toBe(false); profileUnchanged();
  });
  it.each(['owner', 'status', 'revision', 'material', 'source-owner', 'source-file', 'sidecar', 'db-context'] as const)(
    'L-H09 actual AFTER UPDATE %s drift rolls back preparation and preserves independent file edits', async fault => {
      const held = await recommendation(); const original = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(held.id);
      const before = readFileSync(draft()); const independent = Buffer.concat([before, Buffer.from('\nIndependent edit during SQL handoff\n')]);
      const beforeSource = db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(sourceId);
      const beforeSidecar = db.prepare('SELECT * FROM agent_skills WHERE title=?').all(name);
      const { setDb } = await import('../database/db'); let replacementDb: Database.Database | undefined;
      const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const target = quote(held.id);
      const sql = fault === 'owner' ? `UPDATE agent_org_proposals SET owner_user_id=NULL WHERE id=${target};`
        : fault === 'status' ? `UPDATE agent_org_proposals SET status='rejected' WHERE id=${target};`
        : fault === 'revision' ? `UPDATE agent_org_proposals SET revision=revision+5 WHERE id=${target};`
        : fault === 'material' ? `UPDATE agent_org_proposals SET change_json='{}' WHERE id=${target};`
        : fault === 'source-owner' ? `UPDATE agent_sessions SET owner_user_id=NULL WHERE id=${quote(sourceId)};`
        : fault === 'sidecar' ? `INSERT INTO agent_skills(id,title,body,status,confidence,uses,version,created_at,updated_at) VALUES ('trigger-sidecar',${quote(name)},'Independent metadata','active',1,0,1,'now','now');`
        : 'SELECT change_preparation_boundary();';
      if (fault === 'source-file' || fault === 'db-context') db.function('change_preparation_boundary', () => {
        if (fault === 'source-file') writeFileSync(draft(), independent);
        else { replacementDb = new Database(':memory:'); setDb(replacementDb); }
        return 0;
      });
      db.exec(`CREATE TRIGGER preparation_drift AFTER UPDATE ON agent_org_proposals
        WHEN OLD.id=${target} AND OLD.kind='refine-skill' AND NEW.kind='workflow-prompt-fix' BEGIN ${sql} END;`);
      let status: number;
      try { status = (await prepare(held.id, held.revision!, 'promote-legacy')).status; }
      finally { setDb(db); replacementDb?.close(); }
      expect(status!).toBe(409);
      expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(held.id)).toEqual(original);
      expect(db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(sourceId)).toEqual(beforeSource);
      expect(db.prepare('SELECT * FROM agent_skills WHERE title=?').all(name)).toEqual(beforeSidecar);
      expect(readFileSync(draft())).toEqual(fault === 'source-file' ? independent : before);
      expect(existsSync(managed())).toBe(false); profileUnchanged();
    });

});
