import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrations';
import { setDb } from '../../database/db';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { createOrgProposalApplicationHuman, type OrgProposalApplicationHuman } from '../../__tests__/helpers/org_proposal_application_human';
import { applyApprovedProposalAsync, resetProposalPluginsForTests } from '../org_proposal_apply_service';
import { registerAllProposalAppliers } from '../org_proposal_appliers_wiring';

const { projection } = vi.hoisted(() => ({ projection: vi.fn() }));
vi.mock('../agent_profile_projection_service', async importOriginal => ({
  ...await importOriginal<typeof import('../agent_profile_projection_service')>(),
  projectAgentProfileAfterWrite: projection,
}));
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => true) } }));
let db: Database.Database;
let previousDb: ReturnType<typeof setDb>;
let proposals: AgentOrgProposalsRepository;
let configs: AgentConfigsRepository;
let human: OrgProposalApplicationHuman;
beforeEach(async () => {
  const home = mkdtempSync(join(tmpdir(), 'scalar-hold-race-human-'));
  vi.stubEnv('HOME', home); expect(homedir()).toBe(home);
  db = new Database(':memory:'); db.pragma('foreign_keys = ON'); runMigrations(db); previousDb = setDb(db);
  for (const id of [1, 2]) db.prepare('INSERT INTO users(id,name,email) VALUES(?,?,?)').run(id, `Synthetic scalar human ${id}`, `scalar-human-${id}@fixture.invalid`);
  proposals = new AgentOrgProposalsRepository(db); configs = new AgentConfigsRepository();
  human = await createOrgProposalApplicationHuman(1, 'admin');
  resetProposalPluginsForTests(); registerAllProposalAppliers(); projection.mockReset();
});
afterEach(() => { human.restore(); setDb(previousDb); db.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const raw = (id: string) => db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(id) as Record<string, unknown>;
async function seed(id: string) {
  configs.insert({ id, label: 'Exact scalar hold target', icon: 'x', isAgent: true, systemPrompt: 'OLD' });
  return proposals.createAsync({ id: `proposal-${id}`, ownerUserId: 1, kind: 'refine-config', risk: 'high', title: 'Exact signed scalar hold',
    targetRef: `agent_config:${id}`, changeJson: JSON.stringify({ configPatch: { agentConfigId: id, field: 'system_prompt', value: 'NEW' } }) });
}
async function apply(proposal: Awaited<ReturnType<typeof seed>>) {
  const finalize = vi.fn(async () => { throw new Error('Held operation must not enroll'); });
  const measure = vi.fn(async () => { throw new Error('Held operation must not measure'); });
  const outcome = await applyApprovedProposalAsync({ proposal, decidedByUserId: 1, authority: await human.authority(proposal), proposalsRepo: proposals,
    finalizePostApply: finalize, measure });
  expect(finalize).not.toHaveBeenCalled(); expect(measure).not.toHaveBeenCalled();
  expect(configs.getById(proposal.targetRef!.slice('agent_config:'.length))?.systemPrompt).toBe('NEW');
  return outcome;
}
describe('actual signed scalar projection hold custody', () => {
  it('permits only a passive outcome revision rebase and keeps exact snapshot/actor', async () => {
    const proposal = await seed('passive-rebase');
    projection.mockImplementation((config: { revision: number }) => {
      expect(db.prepare("UPDATE agent_org_proposals SET outcome_status='verified',revision=revision+1,updated_at=? WHERE id=? AND status='approved'")
        .run('2026-11-05T00:00:00.000Z', proposal.id).changes).toBe(1);
      return { kind: 'blocked', revision: config.revision };
    });
    expect(await apply(proposal)).toMatchObject({ kind: 'reconciliation-required', durable: true });
    const held = (await proposals.findByIdAsync(proposal.id))!;
    expect(held).toMatchObject({ status: 'reconciliation-required', ownerUserId: 1, decidedByUserId: 1, outcomeStatus: 'verified', changeJson: proposal.changeJson });
    expect(JSON.parse(held.beforeSnapshotJson!)).toEqual({ agentConfigId: 'passive-rebase', field: 'system_prompt', priorValue: 'OLD', expectedAppliedValue: 'NEW' });
    expect(held.reconciliationReason).toMatch(/projection/i);
  });
  it('does not overwrite changed owner/decision material merely because status remains approved', async () => {
    const proposal = await seed('material-retired'); let competing!: Record<string, unknown>;
    projection.mockImplementation((config: { revision: number }) => {
      db.prepare("UPDATE agent_org_proposals SET owner_user_id=2,change_json=?,revision=revision+1 WHERE id=? AND status='approved'")
        .run('{"competing":"different reviewed decision"}', proposal.id);
      competing = raw(proposal.id); return { kind: 'blocked', revision: config.revision };
    });
    expect(await apply(proposal)).toMatchObject({ kind: 'reconciliation-required', durable: false });
    expect(raw(proposal.id)).toEqual(competing);
    expect(competing.status).toBe('approved'); expect(competing.before_snapshot_json).toBeNull();
  });
  it('rolls back only the held receipt when an actual SQL trigger changes its postimage', async () => {
    const proposal = await seed('trigger-retired'); let beforeHold!: Record<string, unknown>;
    projection.mockImplementation((config: { revision: number }) => { beforeHold = raw(proposal.id); return { kind: 'blocked', revision: config.revision }; });
    db.exec("CREATE TRIGGER alter_held_receipt AFTER UPDATE OF status ON agent_org_proposals WHEN NEW.status='reconciliation-required' BEGIN UPDATE agent_org_proposals SET owner_user_id=2,change_json='{\"competing\":\"trigger edit\"}' WHERE id=NEW.id; END");
    expect(await apply(proposal)).toMatchObject({ kind: 'reconciliation-required', durable: false });
    expect(raw(proposal.id)).toEqual(beforeHold);
    expect(beforeHold.status).toBe('approved'); expect(beforeHold.before_snapshot_json).toBeNull();
  });
});
