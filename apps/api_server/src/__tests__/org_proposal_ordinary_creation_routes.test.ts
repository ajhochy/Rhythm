import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, lstatSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';

// Actual router/auth/P256/central writer/SQLite/files. Only engine transport and
// unrelated provider-backed measurement are inert in this controlled tier.
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false,
  reloadConfig: vi.fn(async () => true), listSkills: vi.fn(async () => []) } }));
let db: Database.Database, previous: Database.Database | null, root: string, managed: string, baseUrl: string;
let close: (() => Promise<void>) | undefined, human: OrgProposalRouteHuman;
let identity: { dev: number; ino: number; uid: number };
let owner: { id: number; headers: Record<string, string> }, other: typeof owner;
let proposals: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
let configs: import('../repositories/agent_configs_repository').AgentConfigsRepository;
beforeEach(async () => {
  vi.resetModules(); root = realpathSync(mkdtempSync(join(tmpdir(), 'ordinary-skill-http-'))); identity = lstatSync(root);
  managed = join(root, 'managed'); mkdirSync(managed, { mode: 0o700 });
  vi.stubEnv('HOME', root); expect(homedir()).toBe(root); vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR', managed);
  vi.stubEnv('MCP_ROLES_DIR', join(root, 'roles')); vi.stubEnv('AGENT_LOCAL', 'true');
  vi.stubEnv('VITEST', ''); vi.stubEnv('NODE_ENV', 'development'); vi.stubEnv('RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', '');
  const { runMigrations } = await import('../database/migrations'), { setDb } = await import('../database/db');
  db = new Database(':memory:'); runMigrations(db); previous = setDb(db);
  const { UsersRepository } = await import('../repositories/users_repository'), { SessionsRepository } = await import('../repositories/sessions_repository');
  const users = new UsersRepository(), sessions = new SessionsRepository(); human = await createOrgProposalRouteHuman();
  const actor = async (name: string) => { const user = users.create({ name, email: `${name}@fixture.invalid`, role: 'user' });
    return { id: user.id, headers: { Authorization: `Bearer ${(await sessions.createAsync(user.id)).token}`, ...human.capabilityHeader } }; };
  owner = await actor('ordinary-owner'); other = await actor('ordinary-other');
  proposals = new (await import('../repositories/agent_org_proposals_repository')).AgentOrgProposalsRepository();
  configs = new (await import('../repositories/agent_configs_repository')).AgentConfigsRepository();
  (await import('../services/org_proposal_appliers_wiring')).registerAllProposalAppliers();
  vi.spyOn(await import('../services/org_proposal_measure'), 'measureProposal').mockResolvedValue('skipped');
  ({ baseUrl, close } = await startTestServer((await import('../app')).createApp()));
});
afterEach(async () => {
  await close?.(); close = undefined; human?.restore(); (await import('../database/db')).setDb(previous); db?.close();
  const current = lstatSync(root);
  if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino || current.uid !== identity.uid ||
      !root.split('/').at(-1)?.startsWith('ordinary-skill-http-')) throw new Error('Owned ordinary HTTP fixture changed; retained');
  rmSync(root, { recursive: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules();
});
async function fixture(name = 'http-created-skill', roster: string | null | false = '["existing-skill"]') {
  const source = new (await import('../repositories/agent_sessions_repository')).AgentSessionsRepository().insert({
    agentKind: 'codex', taskId: null, cwd: root, ownerUserId: owner.id, name: 'Owned ordinary creation source' });
  const profile = roster === false ? null : configs.insert({ id: name, label: `Profile ${name}`, icon: 'sparkles', isAgent: true,
    systemPrompt: 'Use only the reviewed procedures.', allowedSkillsJson: roster, allowedMcpsJson: '[]', modelProvider: 'openai', modelId: 'gpt-4o-mini' });
  const profileFile = profile ? join(root, '.config', 'opencode', 'agents', `${profile.id}.md`) : null;
  if (profile) expect((await import('../services/opencode_agent_writer')).writeAgentProfileFile(profile)).toBe('written');
  const proposal = await proposals.createAsync({ kind: 'workflow-prompt-fix', risk: 'high', ownerUserId: owner.id,
    title: 'Create exact ordinary skill', rationale: 'Owned source diagnosis', targetRef: `skill:${name}`,
    changeJson: JSON.stringify({ source: 'org-optimizer-llm-diagnosis', rootCause: 'skill', sessionIds: [source.id],
      concreteFix: 'Record the public result and preserve its exact order.' }) });
  return { name, source, profile, profileFile, proposal, file: join(managed, name, 'SKILL.md') };
}
async function queue(status = 'proposed', headers = owner.headers) {
  const response = await fetch(`${baseUrl}/agent-org-proposals?status=${status}`, { headers }); expect(response.status).toBe(200);
  return await response.json() as Array<Record<string, any>>;
}
const post = (id: string, action: string, body: unknown, headers = owner.headers) => fetch(`${baseUrl}/agent-org-proposals/${id}/${action}`, {
  method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function create(f: Awaited<ReturnType<typeof fixture>>) {
  const signature = await human.displayedDecision(baseUrl, owner.headers, f.proposal.id);
  const response = await post(f.proposal.id, 'approve', signature); expect(response.status).toBe(200);
  const view = await response.json() as Record<string, any>, current = (await proposals.findByIdAsync(f.proposal.id))!;
  expect(current.status).toBe('applied'); return { signature, view, current };
}
function rawState() { return { proposals: db.prepare('SELECT * FROM agent_org_proposals ORDER BY id').all(),
  profiles: db.prepare('SELECT * FROM agent_configs ORDER BY id').all(), skills: db.prepare('SELECT * FROM agent_skills ORDER BY id').all() }; }

describe('ordinary skill creation and distinct profile access HTTP decisions', () => {
  it('OCH01 displays exact absent-to-literal body and the first signed creation changes no profile access', async () => {
    const f = await fixture(), profile = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(f.name), file = readFileSync(f.profileFile!);
    const row = (await queue()).find(item => item.id === f.proposal.id)!;
    expect(row.bodyReview).toMatchObject({ contentState: 'complete', action: 'create-skill', implicitProfileGrant: false,
      targets: [{ role: 'skill', before: { body: null, storedBody: null, status: 'not-created', managedFile: 'absent' },
        after: { body: '\nRecord the public result and preserve its exact order.\n', storedBody: 'Record the public result and preserve its exact order.\n',
          description: 'Created by workflow-prompt-fix (missing-skill diagnosis)', status: 'active', managedFile: 'present' } }] });
    expect(row.humanApprovalChallenge).toBeTruthy(); expect(row.beforeSnapshotJson).toBeNull(); expect(row.changeJson).toBeNull();
    const { view, current } = await create(f);
    expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(f.name)).toEqual(profile); expect(readFileSync(f.profileFile!)).toEqual(file);
    expect((await import('../services/org_proposal_measure')).measureProposal).not.toHaveBeenCalled(); expect(db.prepare('SELECT kind FROM agent_org_proposals').all()).toEqual([{ kind: 'workflow-prompt-fix' }]);
    expect(readFileSync(f.file, 'utf8')).toBe('---\nname: http-created-skill\ndescription: "Created by workflow-prompt-fix (missing-skill diagnosis)"\n---\n\nRecord the public result and preserve its exact order.\n');
    expect(view.bodyReview).toEqual(row.bodyReview); expect(view.humanApprovalChallenge).toBeNull();
    expect(view.createdSkillAccessReview).toEqual({ kind: 'created-skill-access-v1', proposalRevision: current.revision,
      skillName: f.name, profileId: f.name, profileLabel: f.profile!.label, access: 'review-available', catalog: 'pending' });
    expect(view.ordinarySkillCreationState).toBe('pending'); expect(JSON.stringify(view)).not.toContain(root);
    for (const key of ['changeJson', 'beforeSnapshotJson', 'provenanceJson', 'signalRef', 'dedupKey']) expect(view[key]).toBeNull();
  });
  it('OCH02 prepares only a proposed scope row and requires its own displayed P256 signature before changing actual permission', async () => {
    const f = await fixture(), { current, signature } = await create(f), before = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(f.name), bytes = readFileSync(f.profileFile!);
    const response = await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision }); expect(response.status).toBe(200);
    const prepared = await response.json() as Record<string, any>; expect(prepared.kind).toBe('prepared');
    expect(prepared.proposal).toMatchObject({ ownerUserId: owner.id, kind: 'broaden-scope', status: 'proposed' });
    expect(JSON.parse(prepared.proposal.changeJson)).toEqual({ agentConfigId: f.name, field: 'allowedSkillsJson', add: [f.name] });
    expect(prepared.proposal.humanApprovalChallenge).toBeTruthy(); expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(f.name)).toEqual(before);
    expect(readFileSync(f.profileFile!)).toEqual(bytes);
    expect((await post(prepared.proposal.id, 'approve', signature)).status).toBe(409);
    expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(f.name)).toEqual(before);
    const second = await human.displayedDecision(baseUrl, owner.headers, prepared.proposal.id);
    expect(second).toMatchObject(prepared.proposal.humanApprovalChallenge); expect(second.signature).not.toBe(signature.signature);
    expect((await post(prepared.proposal.id, 'approve', second)).status).toBe(200);
    expect(JSON.parse(configs.getById(f.name)!.allowedSkillsJson!)).toEqual(['existing-skill', f.name]);
    const projected = readFileSync(f.profileFile!); expect(projected).not.toEqual(bytes);
    const options = /^options: (.+)$/m.exec(projected.toString('utf8')); expect(options).not.toBeNull();
    expect(JSON.parse(options![1]).skillAllowlist).toEqual({ skills: ['existing-skill', f.name] });
    expect((await proposals.findByIdAsync(prepared.proposal.id))!.decidedByUserId).toBe(owner.id);
    expect((await post(prepared.proposal.id, 'approve', second)).status).toBe(409);
  });
  it('OCH03 preparation rejects missing capability, foreign owner and nonexact revision bodies without writes', async () => {
    const f = await fixture(), { current } = await create(f), before = rawState(), bytes = readFileSync(f.file);
    const noCapability = { Authorization: owner.headers.Authorization };
    expect((await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision }, noCapability)).status).toBe(403);
    expect((await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision }, other.headers)).status).toBe(404);
    for (const body of [{ proposalRevision: current.revision, ownerUserId: owner.id }, { proposalRevision: String(current.revision) }, {}])
      expect((await post(f.proposal.id, 'prepare-created-skill-grant', body)).status).toBe(400);
    expect((await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision + 1 })).status).toBe(409);
    expect(rawState()).toEqual(before); expect(readFileSync(f.file)).toEqual(bytes);
  });
  it('OCH04 a prepared signature cannot grant access after actual source-owner or created-file drift', async () => {
    for (const mode of ['source', 'skill'] as const) {
      const f = await fixture(`http-drift-${mode}`), { current } = await create(f);
      const response = await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision }); expect(response.status).toBe(200);
      const prepared = await response.json() as Record<string, any>, second = await human.displayedDecision(baseUrl, owner.headers, prepared.proposal.id);
      if (mode === 'source') db.prepare('UPDATE agent_sessions SET owner_user_id=? WHERE id=?').run(other.id, f.source.id);
      else writeFileSync(f.file, readFileSync(f.file, 'utf8') + 'Independent human edit.\n');
      const before = rawState(), bytes = readFileSync(f.file), profileBytes = readFileSync(f.profileFile!);
      const held = (await queue()).find(item => item.id === prepared.proposal.id)!;
      expect(held.humanApprovalChallenge).toBeNull(); expect(held.title).toBe('Skill access review unavailable');
      expect(held.changeJson).toBeNull(); expect(held.provenanceJson).toBeNull();
      const rejected = await post(prepared.proposal.id, 'approve', second); expect([400, 409]).toContain(rejected.status);
      expect(rawState()).toEqual(before); expect(readFileSync(f.file)).toEqual(bytes); expect(readFileSync(f.profileFile!)).toEqual(profileBytes);
      expect(JSON.parse(configs.getById(f.name)!.allowedSkillsJson!)).toEqual(['existing-skill']);
    }
  });
  it('OCH05 marked creation receipts with retired or invalid source proof never fall back to prospective private body/title display', async () => {
    const f = await fixture(), { current } = await create(f);
    db.prepare('UPDATE agent_sessions SET owner_user_id=? WHERE id=?').run(other.id, f.source.id);
    for (const status of ['applied', 'failed', 'proposed']) {
      db.prepare('UPDATE agent_org_proposals SET status=? WHERE id=?').run(status, f.proposal.id);
      const before = rawState(), row = (await queue(status)).find(item => item.id === f.proposal.id)!;
      expect(row).toBeTruthy(); expect(row.title).toBe('Body review unavailable'); expect(row.rationale).toBeNull();
      expect(row.targetRef).toBeNull(); expect(row.humanApprovalChallenge).toBeNull(); expect(row.bodyReview.contentState).toBe('invalid');
      expect(row.createdSkillAccessReview).toBeUndefined(); expect(row.ordinarySkillCreationState).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain('Owned source diagnosis'); expect(JSON.stringify(row)).not.toContain('Record the public result');
      expect(rawState()).toEqual(before);
    }
    // Even a changed discriminator cannot route marked custody into a different
    // prospective renderer and recover its old private title/rationale.
    db.prepare('UPDATE agent_org_proposals SET change_json=? WHERE id=?').run('{"generatedSkillReview":{}}', f.proposal.id);
    const mixed = (await queue()).find(item => item.id === f.proposal.id)!;
    expect(mixed.title).toBe('Body review unavailable'); expect(mixed.rationale).toBeNull();
    expect(mixed.humanApprovalChallenge).toBeNull(); expect(mixed.bodyReview.contentState).toBe('invalid');
    db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run('{"ordinarySkillCreationReceipt":', f.proposal.id);
    const malformed = (await queue()).find(item => item.id === f.proposal.id)!;
    expect(malformed.title).toBe('Body review unavailable'); expect(malformed.humanApprovalChallenge).toBeNull();
    expect(malformed.bodyReview.contentState).toBe('invalid'); expect(malformed.changeJson).toBeNull();
    expect((await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision })).status).toBe(409);
  });
  it('OCH06 no-profile and already-authorized preparation return metadata only without a new scope row', async () => {
    for (const [name, roster, kind] of [['http-no-profile', false, 'no-profile'], ['http-unrestricted', null, 'already-authorized']] as const) {
      const f = await fixture(name, roster), { current } = await create(f), before = rawState();
      const response = await post(f.proposal.id, 'prepare-created-skill-grant', { proposalRevision: current.revision }); expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ kind }); expect(rawState()).toEqual(before);
    }
  });
});
