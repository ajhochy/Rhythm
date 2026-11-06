import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import type { RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { canonicalHumanApprovalDecision, HUMAN_APPROVAL_CAPABILITY_HEADER } from '../security/human_approval_security';
import { authorizeOrgProposalHumanApplication, orgProposalHumanApprovalChallenge,
  openIsolatedOrgEvaluationDatabase, authorizeIsolatedOrgProposalApplication } from '../security/org_proposal_human_authority';
import { applyApprovedProposalAsync, registerProposalApplier, registerProposalValidator,
  resetProposalPluginsForTests, type ProposalApplier } from '../services/org_proposal_apply_service';
import { registerAllProposalAppliers, buildRealExternalAdoptionDeps } from '../services/org_proposal_appliers_wiring';
import * as projection from '../services/agent_profile_projection_service';
import { OpencodeClientService } from '../services/opencode_client_service';

// Inert engine/network boundary only. Actual authority, registry, generators,
// managed-file writers, projection and SQLite repositories are not substituted.
const boundary = vi.hoisted(() => ({
  catalog: async (): Promise<void> => {}, download: async (): Promise<void> => {},
  beforeEnsure: (): void => {}, adds: 0, reloads: 0,
  ensure: undefined as undefined | ((options: unknown) => Promise<unknown>),
}));
vi.mock('../services/opencode_engine', () => ({ opencodeClient: {
  isReady: true,
  listMcp: async () => { await boundary.catalog(); return { 'writer-mcp': { status: 'connected' } }; },
  listSkills: async () => [{ name: 'writer-skill' }],
  reloadConfig: async () => { boundary.reloads += 1; return true; },
  ensureCuratedMcps: async (options: unknown) => {
    boundary.beforeEnsure();
    if (!boundary.ensure) throw new Error('Inert ensure boundary was not installed');
    return boundary.ensure(options);
  },
} }));
vi.mock('../services/generators/external_discovery_search', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/generators/external_discovery_search')>(),
  downloadSkillBody: async () => { await boundary.download(); return 'Summarize the requested public facts in plain text.\n'; },
}));
const body = 'Summarize the requested public facts in plain text.\n';
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = key.publicKey.export({ format: 'jwk' });
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
const capability = 'synthetic-applier-context';
let root: string, worker: string, db: Database.Database, other: Database.Database | undefined;
let oldDb: Database.Database | null, oldEnv: NodeJS.ProcessEnv;
let oldConfig: Pick<typeof env, 'dbClient' | 'humanApprovalPublicKey' | 'humanApprovalCapabilitySha256'>;
let repo: AgentOrgProposalsRepository, callbacks: Map<string, ProposalApplier>;

function pausedWriterBoundary() {
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(r => { entered = r; });
  const continued = new Promise<void>(r => { release = r; });
  return { reached, release, pause: async () => { entered(); await continued; } };
}

beforeEach(() => {
  if (!resolve(tmpdir()).startsWith('/private/tmp/')) throw new Error('Requires parent-owned private TMPDIR');
  oldEnv = { ...process.env }; oldConfig = { dbClient: env.dbClient,
    humanApprovalPublicKey: env.humanApprovalPublicKey, humanApprovalCapabilitySha256: env.humanApprovalCapabilitySha256 };
  root = mkdtempSync(join(tmpdir(), 'writer-context-')); chmodSync(root, 0o700);
  worker = join(root, 'worker');
  mkdirSync(join(worker, 'home', '.config', 'opencode'), { recursive: true, mode: 0o700 });
  mkdirSync(join(worker, 'workspace'), { mode: 0o700 });
  writeFileSync(join(worker, 'home', '.config', 'opencode', 'opencode.json'), '{}\n', { mode: 0o600 });
  const source = new Database(join(root, 'source.db')); runMigrations(source);
  source.prepare('INSERT INTO users (id,name,email) VALUES (7,?,?)').run('Writer fixture', 'writer@fixture.invalid');
  source.close(); copyFileSync(join(root, 'source.db'), join(worker, 'rhythm.db')); chmodSync(join(worker, 'rhythm.db'), 0o600);
  Object.assign(process.env, { RHYTHM_EVALUATION_WORKER: '1', DB_CLIENT: 'sqlite', DB_PATH: join(worker, 'rhythm.db'),
    HOME: join(worker, 'home'), OPENCODE_CONFIG_DIR: join(worker, 'home', '.config', 'opencode'),
    RHYTHM_OPENCODE_CONFIG_PATH: join(worker, 'home', '.config', 'opencode', 'opencode.json'),
    RHYTHM_OPTIMIZER_MODE: 'shadow', TMPDIR: join(worker, 'tmp'), XDG_CONFIG_HOME: join(worker, 'home', '.config'),
    XDG_DATA_HOME: join(worker, 'home', '.local', 'share'), XDG_CACHE_HOME: join(worker, 'home', '.cache'),
    OPENCODE_DB: join(worker, 'opencode.db'), MCP_ROLES_DIR: join(worker, 'mcp-roles') });
  for (const name of ['RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_LEGACY_MANAGED_SKILLS_DIR', 'RHYTHM_MANAGED_COMMANDS_DIR',
    'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_EVALUATION_WORKER_ROOT', 'RHYTHM_EVALUATION_NPM_ROOT',
    'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'XDG_STATE_HOME', 'OPENCODE_TEST_HOME', 'RHYTHM_API_LOG_PATH',
    'RHYTHM_ORG_INSTRUCTIONS_FILE', 'MEMORY_VAULT_PATH', 'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT',
    'LIVE_ARTIFACT_STORAGE_DIR', 'ARTIFACT_STORAGE_ROOT', 'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE',
    'RHYTHM_DECISION_ROUTER_FILE']) delete process.env[name];
  Object.assign(env, { dbClient: 'sqlite', humanApprovalPublicKey: publicKey,
    humanApprovalCapabilitySha256: createHash('sha256').update(capability).digest('hex') });
  // Fork workers share the native environment used by real node:os file roots.
  // A thread-local HOME string alone is not an admitted filesystem boundary.
  expect(homedir(), 'Actual writer controls require --pool=forks and native HOME equality').toBe(join(worker, 'home'));
  db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); oldDb = setDb(db);
  // Actual file writers are enabled only AFTER private copied-root admission.
  // The parent port guard and closed engine/download seams remain in force.
  delete process.env.VITEST; process.env.NODE_ENV = 'development';
  repo = new AgentOrgProposalsRepository(); callbacks = new Map(); resetProposalPluginsForTests();
  boundary.catalog = async () => {}; boundary.download = async () => {}; boundary.beforeEnsure = () => {};
  boundary.adds = 0; boundary.reloads = 0;
  // Actual ensure method, with only the transport object and deletion-store read inert.
  boundary.ensure = options => OpencodeClientService.prototype.ensureCuratedMcps.call({
    readMcpDeletions: () => new Set(), markMcpPresent: () => {},
    requireClient: () => ({ mcp: { add: async () => { boundary.adds += 1; } } }),
  } as unknown as OpencodeClientService, options as Parameters<OpencodeClientService['ensureCuratedMcps']>[0]);
  registerAllProposalAppliers({ registerProposalValidator,
    registerProposalApplier(kind, callback) { callbacks.set(kind, callback); registerProposalApplier(kind, callback); } });
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network in closed writer controls'); }));
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); resetProposalPluginsForTests(); setDb(oldDb); db.close(); other?.close(); other = undefined;
  for (const name of Object.keys(process.env)) if (!(name in oldEnv)) delete process.env[name];
  Object.assign(process.env, oldEnv); Object.assign(env, oldConfig);
  // All new synthetic roots retained for parent custody. No recursive deletion.
});

async function makeWriterFixture(kind: 'create-agent' | 'external-adoption' | 'refine-config', mcp = false) {
  const configs = new AgentConfigsRepository();
  const profile = configs.insert({ id: 'writer-profile', label: 'Writer profile', icon: 'sparkles',
    isAgent: true, systemPrompt: 'Original profile prompt', allowedSkillsJson: '[]', allowedMcpsJson: '[]' });
  const change = kind === 'create-agent' ? { agentSlug: 'writer-created', label: 'Writer created',
    systemPrompt: 'Describe the requested public facts.', allowedMcpsJson: '[]', allowedSkillsJson: '[]' }
    : kind === 'refine-config' ? { configPatch: { agentConfigId: profile.id, field: 'system_prompt', value: 'Reviewed profile prompt' } }
    : mcp ? { candidateKind: 'mcp', serverName: 'writer-mcp', installCommand: 'synthetic-command', agentConfigId: profile.id }
    : { candidateKind: 'skill', skillName: 'writer-skill', agentConfigId: profile.id,
      downloadUrl: `https://raw.githubusercontent.com/fixture/public/${'a'.repeat(40)}/SKILL.md`,
      contentSha256: createHash('sha256').update(body).digest('hex') };
  return repo.createAsync({ kind, ownerUserId: 7, title: 'Writer handoff fixture', risk: 'high',
    targetRef: kind === 'create-agent' ? 'agent_config:writer-created' : `agent_config:${profile.id}`,
    changeJson: JSON.stringify(change), provenanceJson: '{"securityNote":"Synthetic public control"}' });
}
async function applyWriter(proposal: RevisionedAgentOrgProposal, isolated = false) {
  const challenge = orgProposalHumanApprovalChallenge(proposal, { approverUserId: 7 });
  const signature = sign('sha256', Buffer.from(canonicalHumanApprovalDecision({ approvalId: proposal.id,
    status: 'approved', ...challenge })), key.privateKey).toString('base64');
  const req = { auth: { user: { id: 7, role: 'user' } }, header: (name: string) =>
    name === HUMAN_APPROVAL_CAPABILITY_HEADER ? capability : undefined } as unknown as Request;
  const authority = isolated ? authorizeIsolatedOrgProposalApplication(db, proposal)
    : await authorizeOrgProposalHumanApplication(req, proposal, { ...challenge, signature });
  return applyApprovedProposalAsync({ proposal, decidedByUserId: isolated ? 0 : 7, authority,
    finalizePostApply: async () => null, measure: async () => 'skipped' });
}
function retireWriterContext(mode: 'current' | 'verifier' | 'database' | 'worker-root') {
  if (mode === 'verifier') env.humanApprovalPublicKey = 'retired-synthetic-verifier';
  if (mode === 'database') { other = new Database(':memory:'); runMigrations(other); setDb(other); }
  if (mode === 'worker-root') process.env.MCP_ROLES_DIR = join(root, 'other-roles');
}

describe('O9 actual writer handoffs retain exact application context', () => {
  for (const kind of ['create-agent', 'external-adoption'] as const) {
    it.each(['current', 'verifier', 'database', 'worker-root'] as const)(`C01/02 ${kind} %s after actual preparation`, async mode => {
      const proposal = await makeWriterFixture(kind); const pause = pausedWriterBoundary(); let catalogs = 0;
      if (kind === 'create-agent') boundary.catalog = async () => { if (++catalogs === 3) await pause.pause(); };
      else boundary.download = pause.pause;
      const pending = applyWriter(proposal, mode === 'worker-root').then(value => ({ value, error: null }), error => ({ value: null, error }));
      await pause.reached;
      expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').pluck().get(proposal.id)).toBe('approved');
      retireWriterContext(mode); pause.release(); const result = await pending;
      const configRoot = join(worker, 'home', '.config', 'opencode');
      if (mode === 'current') {
        expect(result.error).toBeNull(); expect(result.value?.kind).toBe('applied');
        if (kind === 'create-agent') {
          expect(db.prepare('SELECT id FROM agent_configs WHERE id=?').pluck().get('writer-created')).toBe('writer-created');
          expect(existsSync(join(worker, 'mcp-roles', 'writer-created.mcp.json'))).toBe(true);
          expect(readFileSync(join(configRoot, 'agents', 'writer-created.md'), 'utf8')).toContain('Describe the requested public facts.');
        } else {
          expect(readFileSync(join(configRoot, 'skills', 'writer-skill', 'SKILL.md'), 'utf8')).toContain(body.trim());
          expect(db.prepare('SELECT allowed_skills_json FROM agent_configs WHERE id=?').pluck().get('writer-profile')).toBe('["writer-skill"]');
        }
      } else {
        expect(db.prepare('SELECT id FROM agent_configs WHERE id=?').get('writer-created')).toBeUndefined();
        expect(existsSync(join(worker, 'mcp-roles', 'writer-created.mcp.json'))).toBe(false);
        expect(existsSync(join(configRoot, 'skills', 'writer-skill', 'SKILL.md'))).toBe(false);
        expect(db.prepare('SELECT allowed_skills_json FROM agent_configs WHERE id=?').pluck().get('writer-profile')).toBe('[]');
        if (other) expect(other.prepare('SELECT count(*) FROM agent_configs WHERE id=?').pluck().get('writer-created')).toBe(0);
        expect(result.error).toBeInstanceOf(Error);
        expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').pluck().get(proposal.id)).toBe('approved');
      }
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  }

  it('C03 captured live scalar callback has no authority outside the claimed scope', async () => {
    const proposal = await makeWriterFixture('refine-config');
    await expect(Promise.resolve().then(() => callbacks.get('refine-config')!(proposal))).rejects.toThrow(/context|authority/i);
    expect(new AgentConfigsRepository().getById('writer-profile')!.systemPrompt).toBe('Original profile prompt');
  });
  it('C04 exact signed scalar apply still persists and projects', async () => {
    const proposal = await makeWriterFixture('refine-config');
    expect((await applyWriter(proposal)).kind).toBe('applied');
    expect(new AgentConfigsRepository().getById('writer-profile')!.systemPrompt).toBe('Reviewed profile prompt');
    expect(readFileSync(join(worker, 'home', '.config', 'opencode', 'agents', 'writer-profile.md'), 'utf8')).toContain('Reviewed profile prompt');
  });
  it('C05 detached actual scalar callback loses scope after its parent settles', async () => {
    const proposal = await makeWriterFixture('refine-config'); const callback = callbacks.get('refine-config')!;
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let detached!: Promise<unknown>;
    registerProposalApplier('refine-config', claimed => { detached = gate.then(() => callback(claimed)); return { measurable: false }; });
    expect((await applyWriter(proposal)).kind).toBe('applied');
    const settled = detached.then(() => null, error => error); release();
    expect(await settled).toBeInstanceOf(Error);
    expect(new AgentConfigsRepository().getById('writer-profile')!.systemPrompt).toBe('Original profile prompt');
  });
  it.each([false, true])('C06 failed projection retirement=%s preserves compensation authority', async retired => {
    const proposal = await makeWriterFixture('create-agent');
    vi.spyOn(projection, 'projectAgentProfileAfterWrite').mockImplementation(config => {
      const revision = config.revision;
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
        throw new Error('Projection fixture requires an actual non-negative config revision');
      if (retired) retireWriterContext('verifier'); return { kind: 'failed', revision };
    });
    await expect(applyWriter(proposal)).rejects.toThrow();
    expect(!!db.prepare('SELECT id FROM agent_configs WHERE id=?').get('writer-created')).toBe(retired);
    expect(existsSync(join(worker, 'mcp-roles', 'writer-created.mcp.json'))).toBe(retired);
    expect(boundary.reloads).toBe(retired ? 0 : 1);
    if (retired) expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').pluck().get(proposal.id)).toBe('approved');
  });
  it.each([false, true])('C07 actual curated ensure post-await retirement=%s fences config writes', async retired => {
    const proposal = await makeWriterFixture('external-adoption', true);
    if (retired) boundary.beforeEnsure = () => queueMicrotask(() => retireWriterContext('verifier'));
    const outcome = await applyWriter(proposal).then(value => ({ value, error: null }), error => ({ value: null, error }));
    const config = JSON.parse(readFileSync(join(worker, 'home', '.config', 'opencode', 'opencode.json'), 'utf8'));
    expect(!!config.mcp?.['writer-mcp']).toBe(!retired); expect(boundary.adds).toBe(retired ? 0 : 1);
    expect(db.prepare('SELECT allowed_mcps_json FROM agent_configs WHERE id=?').pluck().get('writer-profile')).toBe(retired ? '[]' : '["writer-mcp"]');
    if (retired) expect(outcome.error).toBeInstanceOf(Error); else expect(outcome.value?.kind).toBe('applied');
  });
  it.each([false, true])('C08 actual scheduled-task lookup retirement=%s fences target CAS', async retired => {
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({ name: 'Writer task', scheduleType: 'manual', prompt: 'Original task', createdByUserId: 7 });
    const proposal = await repo.createAsync({ kind: 'refine-task', ownerUserId: 7, title: 'Task context', risk: 'high',
      changeJson: JSON.stringify({ taskPatch: { scheduledTaskId: task.id, field: 'prompt', value: 'Reviewed task' } }) });
    const original = AgentScheduledTasksRepository.prototype.findByIdAsync; let calls = 0; const pause = pausedWriterBoundary();
    vi.spyOn(AgentScheduledTasksRepository.prototype, 'findByIdAsync').mockImplementation(async function(this: AgentScheduledTasksRepository, id) {
      const value = await original.call(this, id); if (++calls === 3) await pause.pause(); return value;
    });
    const pending = applyWriter(proposal).then(value => ({ value, error: null }), error => ({ value: null, error }));
    await pause.reached; if (retired) retireWriterContext('verifier'); pause.release(); const result = await pending;
    expect(db.prepare('SELECT prompt FROM agent_scheduled_tasks WHERE id=?').pluck().get(task.id)).toBe(retired ? 'Original task' : 'Reviewed task');
    if (retired) expect(result.error).toBeInstanceOf(Error); else expect(result.value?.kind).toBe('applied');
  });
  it('C09 pure scopePair preparation remains callable without granting a target write', async () => {
    const original = await makeWriterFixture('refine-config');
    const proposal = { ...original, kind: 'broaden-scope', changeJson: JSON.stringify({ agentConfigId: 'writer-profile',
      field: 'allowedSkillsJson', add: ['writer-skill'] }) };
    const before = new AgentConfigsRepository().getById('writer-profile');
    const result = await callbacks.get('broaden-scope')!(proposal);
    expect(result.scopePair).toMatchObject({ targetId: 'writer-profile', priorValue: '[]', nextValue: '["writer-skill"]' });
    expect(new AgentConfigsRepository().getById('writer-profile')).toEqual(before);
    expect(existsSync(join(worker, 'home', '.config', 'opencode', 'agents', 'writer-profile.md'))).toBe(false);
  });
  it('C11 context retirement after an accepted scalar write retains the approved claim', async () => {
    const proposal = await makeWriterFixture('refine-config'); const callback = callbacks.get('refine-config')!;
    const pause = pausedWriterBoundary();
    registerProposalApplier('refine-config', async claimed => {
      const result = await callback(claimed); await pause.pause(); return result;
    });
    const pending = applyWriter(proposal).then(value => ({ value, error: null }), error => ({ value: null, error }));
    await pause.reached;
    expect(new AgentConfigsRepository().getById('writer-profile')!.systemPrompt).toBe('Reviewed profile prompt');
    retireWriterContext('verifier'); pause.release(); const result = await pending;
    expect(result.error).toBeInstanceOf(Error);
    expect(db.prepare('SELECT status FROM agent_org_proposals WHERE id=?').pluck().get(proposal.id)).toBe('approved');
    expect(db.prepare('SELECT system_prompt FROM agent_configs WHERE id=?').pluck().get('writer-profile')).toBe('Reviewed profile prompt');
  });
  it('C10 direct real external installer cannot write without the private applier scope', async () => {
    let downloads = 0; boundary.download = async () => { downloads += 1; };
    await expect(buildRealExternalAdoptionDeps().installSkill({ skillName: 'writer-skill',
      downloadUrl: `https://raw.githubusercontent.com/fixture/public/${'a'.repeat(40)}/SKILL.md`,
      contentSha256: createHash('sha256').update(body).digest('hex') })).rejects.toThrow(/context|authority/i);
    expect(downloads).toBe(0); expect(existsSync(join(worker, 'home', '.config', 'opencode', 'skills', 'writer-skill'))).toBe(false);
  });

  for (const kind of ['create-agent', 'external-adoption'] as const) {
    it.each(['status', 'revision', 'material'] as const)(`C12 ${kind} refuses durable %s replacement before write`, async changed => {
      const proposal = await makeWriterFixture(kind); const pause = pausedWriterBoundary(); let catalogs = 0;
      if (kind === 'create-agent') boundary.catalog = async () => { if (++catalogs === 3) await pause.pause(); };
      else boundary.download = pause.pause;
      const pending = applyWriter(proposal).then(value => ({ value, error: null }), error => ({ value: null, error }));
      await pause.reached;
      if (changed === 'status') db.prepare("UPDATE agent_org_proposals SET status='failed',revision=revision+1 WHERE id=?").run(proposal.id);
      if (changed === 'revision') db.prepare('UPDATE agent_org_proposals SET revision=revision+1 WHERE id=?').run(proposal.id);
      if (changed === 'material') db.prepare("UPDATE agent_org_proposals SET rationale='replaced after claim',revision=revision+1 WHERE id=?").run(proposal.id);
      pause.release(); const result = await pending;
      expect(db.prepare('SELECT id FROM agent_configs WHERE id=?').get('writer-created')).toBeUndefined();
      expect(existsSync(join(worker, 'mcp-roles', 'writer-created.mcp.json'))).toBe(false);
      expect(existsSync(join(worker, 'home', '.config', 'opencode', 'skills', 'writer-skill'))).toBe(false);
      expect(db.prepare('SELECT allowed_skills_json FROM agent_configs WHERE id=?').pluck().get('writer-profile')).toBe('[]');
      expect(result.error).toBeInstanceOf(Error);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  }
  it('C13 passive outcome revision after the completed scalar write still finalizes truthfully', async () => {
    const proposal = await makeWriterFixture('refine-config'); const callback = callbacks.get('refine-config')!;
    registerProposalApplier('refine-config', async claimed => {
      const result = await callback(claimed);
      db.prepare("UPDATE agent_org_proposals SET outcome_status='inconclusive',revision=revision+1 WHERE id=?").run(claimed.id);
      return result;
    });
    expect((await applyWriter(proposal)).kind).toBe('applied');
    expect(new AgentConfigsRepository().getById('writer-profile')!.systemPrompt).toBe('Reviewed profile prompt');
    expect(await repo.findByIdAsync(proposal.id)).toMatchObject({ status: 'measuring', outcomeStatus: 'inconclusive' });
  });
});
