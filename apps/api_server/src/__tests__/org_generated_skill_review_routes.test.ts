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


async function displayed(id: string, status = 'proposed') {
  const response = await fetch(`${baseUrl}/agent-org-proposals?status=${status}`, { headers });
  expect(response.status).toBe(200);
  return (await response.json() as Array<Record<string, any>>).find(row => row.id === id)!;
}
function closed(row: Record<string, any>) {
  for (const key of ['changeJson', 'beforeSnapshotJson', 'provenanceJson', 'signalRef', 'dedupKey']) expect(row[key]).toBeNull();
  expect(JSON.stringify(row)).not.toContain(root);
  expect(JSON.stringify(row)).not.toContain('bytesBase64');
  expect(JSON.stringify(row)).not.toContain('expectedSidecarJson');
}
describe('generated skill closed human review HTTP composition', () => {
  it.each<Intent>(['create', 'refine', 'promote-legacy', 'replace-legacy', 'disable-legacy'])('G-H01 exact %s preview and post-decision receipt remain closed', async intent => {
    const proposal = await candidate(intent); const row = await displayed(proposal.id);
    expect(row.generatedSkillReview).toMatchObject({ kind: 'generated-skill-review-v1', contentState: 'complete', action: intent,
      skillName: name, priorBody: intent === 'create' ? null : FILE_BODY,
      reviewedBody: intent === 'disable-legacy' ? null : intent === 'promote-legacy' ? OLD : NEW,
      resultingStatus: intent === 'disable-legacy' ? 'disabled' : 'active' });
    expect(row.generatedSkillState).toBe('awaiting-human-review'); closed(row);
    expect(row.humanApprovalChallenge).toBeTruthy();
    const signed = await human.displayedDecision(baseUrl, headers, proposal.id);
    const result = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(signed),
    });
    expect(result.status).toBe(200); const body = await result.json() as Record<string, any>;
    closed(body); expect(body.generatedSkillState).toBe('committed-pending-reload');
    expect(body.generatedSkillReview.reviewedBody).toBe(row.generatedSkillReview.reviewedBody);
    expect(body.humanApprovalChallenge).toBeNull(); profileUnchanged();
    const stored = await proposals.findByIdAsync(proposal.id);
    expect(JSON.parse(stored!.beforeSnapshotJson!).generatedSkillPublication.projection).toBe('pending-engine-reload');
    expect((await displayed(proposal.id, 'applied')).generatedSkillState).toBe('committed-pending-reload');
    expect((await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(signed),
    })).status).toBe(409);
  });
  it.each(['missing-output', 'oversized', 'malformed'] as const)('G-H02 %s content has no actionable challenge and cannot apply', async fault => {
    const proposal = await candidate('create'); const change = JSON.parse(proposal.changeJson!);
    if (fault === 'missing-output') change.generatedSkillReview.reviewedFileBase64 = null;
    if (fault === 'oversized') {
      const body = 'x'.repeat(12001); change.concreteFix = body;
      change.generatedSkillReview = (await import('../services/generated_skill_review')).captureGeneratedSkillReview({
        intent: 'create', skillName: name, sourceSessionId: sourceId, sourceOwnerUserId: ownerId, body });
    }
    db.prepare('UPDATE agent_org_proposals SET change_json=? WHERE id=?').run(fault === 'malformed' ? '{' : JSON.stringify(change), proposal.id);
    const row = await displayed(proposal.id); closed(row);
    expect(row.generatedSkillReview.contentState).toBe(fault === 'oversized' ? 'expansion-required' : 'invalid');
    expect(row.humanApprovalChallenge).toBeNull(); expect(row.humanApprovalConditionalChallenge).toBeNull();
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(response.status).toBe(409); expect(allSkillFiles()).toEqual([]);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });
  it('G-H03 exact displayed bytes bind approval; target edit and raw proposal revision retire the old decision', async () => {
    const proposal = await candidate('refine'); const row = await displayed(proposal.id);
    expect(row.generatedSkillReview?.contentState).toBe('complete');
    const signed = await human.displayedDecision(baseUrl, headers, proposal.id);
    const current = readFileSync(managed(), 'utf8'); writeFileSync(managed(), current + '\nLater human edit\n');
    db.prepare('UPDATE agent_org_proposals SET revision=revision+1 WHERE id=?').run(proposal.id);
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(signed),
    });
    expect(response.status).toBe(409); expect(readFileSync(managed(), 'utf8')).toBe(current + '\nLater human edit\n');
  });
  it('G-H04 owner filtering precedes generated text projection and approval remains owner-bound', async () => {
    const proposal = await candidate('create');
    const { UsersRepository } = await import('../repositories/users_repository');
    const { SessionsRepository } = await import('../repositories/sessions_repository');
    const other = new UsersRepository().create({ name: 'Other', email: 'other-generated@fixture.invalid', role: 'user' });
    const foreign = { Authorization: `Bearer ${(await new SessionsRepository().createAsync(other.id)).token}`, ...human.capabilityHeader };
    expect(await (await fetch(`${baseUrl}/agent-org-proposals?status=proposed`, { headers: foreign })).json()).toEqual([]);
    expect((await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
      method: 'POST', headers: { ...foreign, 'Content-Type': 'application/json' }, body: '{}',
    })).status).toBe(404); expect(allSkillFiles()).toEqual([]);
  });
  it('G-H05 rejection also returns closed content and does not expose captured custody', async () => {
    const proposal = await candidate('create'); const result = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/reject`, {
      method: 'POST', headers,
    });
    expect(result.status).toBe(200); const row = await result.json() as Record<string, any>;
    closed(row); expect(row.generatedSkillReview.contentState).toBe('complete');
    expect(row.humanApprovalChallenge).toBeNull(); expect(allSkillFiles()).toEqual([]);
  });
});
