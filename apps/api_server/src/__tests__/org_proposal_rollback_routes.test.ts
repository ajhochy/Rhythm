import Database from 'better-sqlite3';
import { mkdtempSync, realpathSync, readFileSync, chmodSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';

// Actual HTTP/auth/router, ephemeral P-256 proof, SQLite and profile CAS.
// Only engine transport is inert; no server main, provider or credential store.
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => undefined) } }));
describe('signed human rollback HTTP composition', () => {
  let db: Database.Database; let previousDb: Database.Database | null;
  let baseUrl: string; let close: (() => Promise<void>) | undefined;
  let human: OrgProposalRouteHuman; let owner: number; let other: number;
  let ownerHeaders: Record<string, string>; let otherHeaders: Record<string, string>;
  let adminHeaders: Record<string, string>; let secondAdminHeaders: Record<string, string>;
  let repo: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
  let configs: import('../repositories/agent_configs_repository').AgentConfigsRepository;
  let root: string;
  beforeEach(async () => {
    vi.resetModules();
    expect(realpathSync(tmpdir()).startsWith('/private/tmp/')).toBe(true);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-http-'))); chmodSync(root, 0o700);
    vi.stubEnv('HOME', root); expect(homedir(), 'Requires --pool=forks').toBe(root);
    vi.stubEnv('AGENT_LOCAL', 'true'); vi.stubEnv('VITEST', ''); vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', '');
    const { runMigrations } = await import('../database/migrations'); const { setDb } = await import('../database/db');
    db = new Database(':memory:'); runMigrations(db); previousDb = setDb(db);
    const { UsersRepository } = await import('../repositories/users_repository');
    const { SessionsRepository } = await import('../repositories/sessions_repository');
    const users = new UsersRepository(); const sessions = new SessionsRepository();
    human = await createOrgProposalRouteHuman();
    const create = async (name: string, role: 'user' | 'admin') => {
      const user = users.create({ name, email: `${name}@fixture.invalid`, role });
      return { id: user.id, headers: { Authorization: `Bearer ${(await sessions.createAsync(user.id)).token}`, ...human.capabilityHeader } };
    };
    const a = await create('rollback-owner', 'user'); owner = a.id; ownerHeaders = a.headers;
    const b = await create('rollback-other', 'user'); other = b.id; otherHeaders = b.headers;
    adminHeaders = (await create('rollback-admin', 'admin')).headers;
    secondAdminHeaders = (await create('rollback-admin-two', 'admin')).headers;
    repo = new (await import('../repositories/agent_org_proposals_repository')).AgentOrgProposalsRepository();
    configs = new (await import('../repositories/agent_configs_repository')).AgentConfigsRepository();
    ({ baseUrl, close } = await startTestServer((await import('../app')).createApp()));
  });
  afterEach(async () => {
    await close?.(); close = undefined; human?.restore();
    (await import('../database/db')).setDb(previousDb); db?.close();
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules();
    // Parent retains the exact synthetic root; no recursive removal.
  });
  async function rollbackHttpFixture(ownerUserId: number | null = owner, status: 'active' | 'measuring' = 'active') {
    const config = configs.insert({ label: 'Reviewed rollback target', icon: 'shield', isAgent: true, systemPrompt: 'CURRENT instructions' });
    const writer = await import('../services/opencode_agent_writer');
    expect(writer.writeAgentProfileFile(config)).toBe('written');
    const file = join(root, '.config', 'opencode', 'agents', `${config.id}.md`);
    const proposal = await repo.createAsync({ kind: 'refine-config', risk: 'high', title: 'Restore reviewed instructions', status,
      ownerUserId, targetRef: `agent_config:${config.id}`,
      changeJson: JSON.stringify({ configPatch: { agentConfigId: config.id, field: 'system_prompt', value: 'CURRENT instructions' } }),
      beforeSnapshotJson: JSON.stringify({ agentConfigId: config.id, field: 'system_prompt', priorValue: 'PREVIOUS instructions', expectedAppliedValue: 'CURRENT instructions' }) });
    return { config, proposal, file };
  }
  const post = (id: string, body: unknown, headers = ownerHeaders) => fetch(`${baseUrl}/agent-org-proposals/${id}/revert`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  async function decision(id: string, status = 'active', headers = ownerHeaders) {
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=${encodeURIComponent(status)}`, { headers });
    expect(response.status).toBe(200);
    const rows = await response.json() as Array<Record<string, any>>;
    const displayed = rows.find(row => row.id === id);
    expect(displayed?.rollbackReview?.action).toBe('rollback');
    expect(displayed?.humanRollbackChallenge).toMatchObject({ proposalRevision: expect.any(Number), decisionNonce: expect.any(String), payloadDigest: expect.any(String) });
    return human.displayedDecision(baseUrl, headers, id, { status, rollback: true });
  }
  it('R-H01 displays exact raw-row rollback values and restores only after a signed owner decision', async () => {
    const f = await rollbackHttpFixture();
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=active`, { headers: ownerHeaders });
    expect(response.status).toBe(200); const rows = await response.json() as Array<Record<string, any>>;
    expect(rows[0].rollbackReview).toEqual({ action: 'rollback', targetType: 'agent_config', targetId: f.config.id,
      profileLabel: f.config.label, field: 'system_prompt', currentValue: 'CURRENT instructions', restoredValue: 'PREVIOUS instructions' });
    expect(rows[0].humanRollbackChallenge).not.toEqual(rows[0].humanApprovalChallenge);
    const signed = await decision(f.proposal.id);
    expect((await post(f.proposal.id, signed)).status).toBe(200);
    expect(configs.getById(f.config.id)?.systemPrompt).toBe('PREVIOUS instructions');
    expect(readFileSync(f.file, 'utf8')).toContain('PREVIOUS instructions');
    const saved = (await repo.findByIdAsync(f.proposal.id))!;
    expect(saved.status).toBe('reverted'); expect(JSON.parse(saved.provenanceJson!).humanRollback.actorUserId).toBe(owner);
    expect((await post(f.proposal.id, signed)).status).toBe(409);
  });
  it('R-H02 missing proof and approval-domain proof cannot authorize rollback', async () => {
    const f = await rollbackHttpFixture(); const before = readFileSync(f.file);
    expect((await post(f.proposal.id, {})).status).toBe(409);
    const approveProof = await human.displayedDecision(baseUrl, ownerHeaders, f.proposal.id, { status: 'active' });
    expect((await post(f.proposal.id, approveProof)).status).toBe(409);
    expect(configs.getById(f.config.id)?.systemPrompt).toBe('CURRENT instructions'); expect(readFileSync(f.file)).toEqual(before);
  });
  it('R-H03 foreign owners and ordinary global readers receive no rollback preview or authority', async () => {
    const own = await rollbackHttpFixture(); await rollbackHttpFixture(null);
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=active`, { headers: otherHeaders });
    expect(await response.json()).toEqual([]);
    expect((await post(own.proposal.id, await decision(own.proposal.id), otherHeaders)).status).toBe(404);
    expect((await repo.findByIdAsync(own.proposal.id))?.status).toBe('active');
    expect(other).not.toBe(owner);
  });
  it('R-H04 global rollback binds the real reviewing admin and cannot transfer to another admin', async () => {
    const f = await rollbackHttpFixture(null); const signed = await decision(f.proposal.id, 'active', adminHeaders);
    expect((await post(f.proposal.id, signed, ownerHeaders)).status).toBe(404);
    expect((await post(f.proposal.id, signed, secondAdminHeaders)).status).toBe(409);
    expect((await post(f.proposal.id, signed, adminHeaders)).status).toBe(200);
  });
  it.each(['target-edit', 'target-aba', 'proposal-edit', 'file-edit'] as const)('R-H05 stale displayed %s is refused without overwriting the newer state', async fault => {
    const f = await rollbackHttpFixture(); const signed = await decision(f.proposal.id);
    if (fault === 'target-edit' || fault === 'target-aba') configs.update(f.config.id, { systemPrompt: 'LATER instructions' });
    if (fault === 'target-aba') configs.update(f.config.id, { systemPrompt: 'CURRENT instructions' });
    if (fault === 'proposal-edit') db.prepare('UPDATE agent_org_proposals SET title=?, revision=revision+1 WHERE id=?').run('Newly edited proposal', f.proposal.id);
    if (fault === 'file-edit') appendFileSync(f.file, '\nHuman file edit\n');
    const target = configs.getById(f.config.id); const row = await repo.findByIdAsync(f.proposal.id); const bytes = readFileSync(f.file);
    expect((await post(f.proposal.id, signed)).status).toBe(409);
    expect(configs.getById(f.config.id)).toEqual(target); expect(await repo.findByIdAsync(f.proposal.id)).toEqual(row); expect(readFileSync(f.file)).toEqual(bytes);
  });
  it('R-H06 unsupported historical preimages are visibly unavailable and never return revert success', async () => {
    const f = await rollbackHttpFixture();
    db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run('{}', f.proposal.id);
    const rows = await (await fetch(`${baseUrl}/agent-org-proposals?status=active`, { headers: ownerHeaders })).json() as Array<Record<string, any>>;
    expect(rows[0].rollbackReview).toBeNull(); expect(rows[0].humanRollbackChallenge).toBeNull();
    expect(rows[0].rollbackUnavailableMessage).toBeTruthy();
    expect((await post(f.proposal.id, {})).status).toBe(409); expect(configs.getById(f.config.id)?.systemPrompt).toBe('CURRENT instructions');
  });
  it('R-H07 a held measuring proposal can be explicitly reviewed and restored by its human owner', async () => {
    const f = await rollbackHttpFixture(owner, 'measuring');
    expect((await post(f.proposal.id, await decision(f.proposal.id, 'measuring'))).status).toBe(200);
    expect((await repo.findByIdAsync(f.proposal.id))?.status).toBe('reverted');
  });
  it('R-H08 actual projection failure returns conflict and preserves the applied pair for fresh review', async () => {
    const f = await rollbackHttpFixture(); const signed = await decision(f.proposal.id); const bytes = readFileSync(f.file);
    vi.spyOn(await import('../services/opencode_agent_writer'), 'compareAndSetAgentProfileProjection').mockReturnValue({ status: 'blocked' });
    expect((await post(f.proposal.id, signed)).status).toBe(409);
    expect(configs.getById(f.config.id)?.systemPrompt).toBe('CURRENT instructions');
    expect((await repo.findByIdAsync(f.proposal.id))?.status).toBe('active'); expect(readFileSync(f.file)).toEqual(bytes);
  });

  async function taskHttpFixture(field: 'prompt' | 'scheduledTime' = 'prompt') {
    // This HTTP tier verifies real human decisions, target writes and inverses.
    // Paid behavioral scoring/replay is a separate sandbox qualification gate.
    vi.spyOn(await import('../services/org_proposal_measure'), 'measureProposal').mockResolvedValue('skipped');
    (await import('../services/org_proposal_appliers_wiring')).registerAllProposalAppliers();
    const { AgentScheduledTasksRepository } = await import('../repositories/agent_scheduled_tasks_repository');
    const tasks = new AgentScheduledTasksRepository();
    const task = await tasks.createAsync({ name: 'Signed HTTP task', createdByUserId: owner,
      scheduleType: 'daily', scheduledTime: '07:00', timezone: 'UTC', prompt: 'Before <instructions>' });
    const value = field === 'prompt' ? 'After <instructions>' : '09:00';
    const proposal = await repo.createAsync({ kind: 'refine-task', risk: 'high', title: 'HTTP task change',
      ownerUserId: owner, targetRef: `scheduled_task:${task.id}`,
      changeJson: JSON.stringify({ taskPatch: { scheduledTaskId: task.id, field, value } }) });
    const signed = await human.displayedDecision(baseUrl, ownerHeaders, proposal.id);
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`, {
      method: 'POST', headers: { ...ownerHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(signed) });
    expect(response.status).toBe(200);
    expect((await tasks.findByIdAsync(task.id))?.[field]).toBe(value);
    const current = (await repo.findByIdAsync(proposal.id))!; expect(current.status).toBe('measuring');
    return { task, tasks, proposal: current, field, value };
  }
  it.each(['prompt','scheduledTime'] as const)('R-H09 exact %s task preview drives a fresh signed HTTP inverse', async field => {
    const f = await taskHttpFixture(field);
    const rows = await (await fetch(`${baseUrl}/agent-org-proposals?status=measuring`,{headers:ownerHeaders})).json() as Array<Record<string,any>>;
    const shown = rows.find(row=>row.id===f.proposal.id)!;
    expect(shown.rollbackReview).toMatchObject({action:'rollback',targetType:'scheduled_task',targetId:f.task.id,
      profileLabel:f.task.name,field,currentValue:f.value,restoredValue:field==='prompt'?'Before <instructions>':'07:00'});
    if(field==='scheduledTime'){
      expect(shown.rollbackReview.currentNextRunAt).toBe((await f.tasks.findByIdAsync(f.task.id))?.nextRunAt);
      expect(shown.rollbackReview.restoredNextRunAt).toMatch(/^\d{4}-\d\d-\d\dT07:00:00\.000Z$/);
    }
    const signed=await decision(f.proposal.id,'measuring');
    expect((await post(f.proposal.id,signed)).status).toBe(200);
    const restored=await f.tasks.findByIdAsync(f.task.id);expect(restored?.[field]).toBe(field==='prompt'?'Before <instructions>':'07:00');
    if(field==='scheduledTime')expect(restored?.nextRunAt).toBe(shown.rollbackReview.restoredNextRunAt);
    expect((await repo.findByIdAsync(f.proposal.id))?.status).toBe('reverted');
    expect((await post(f.proposal.id,signed)).status).toBe(409);
  });
  it.each(['creator','queued','legacy'] as const)('R-H10 %s task drift removes actionable authority and refuses the held HTTP signature',async fault=>{
    const f=await taskHttpFixture();const signed=await decision(f.proposal.id,'measuring');
    if(fault==='creator')db.prepare('UPDATE agent_scheduled_tasks SET created_by_user_id=? WHERE id=?').run(other,f.task.id);
    if(fault==='queued')await f.tasks.queueNowAsync(f.task.id);
    if(fault==='legacy')db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=? WHERE id=?').run('{}',f.proposal.id);
    const before=db.prepare('SELECT * FROM agent_scheduled_tasks WHERE id=?').get(f.task.id);
    const beforeProposal=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.proposal.id);
    const rows=await(await fetch(`${baseUrl}/agent-org-proposals?status=measuring`,{headers:ownerHeaders})).json() as Array<Record<string,any>>;
    const held=rows.find(row=>row.id===f.proposal.id)!;expect(held.rollbackReview).toBeNull();expect(held.humanRollbackChallenge).toBeNull();expect(held.rollbackUnavailableMessage).toBeTruthy();
    expect((await post(f.proposal.id,signed)).status).toBe(409);
    expect(db.prepare('SELECT * FROM agent_scheduled_tasks WHERE id=?').get(f.task.id)).toEqual(before);
    expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.proposal.id)).toEqual(beforeProposal);
  });
});
