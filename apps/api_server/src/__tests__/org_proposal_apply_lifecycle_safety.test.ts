import { createOrgProposalApplicationHuman, type OrgProposalApplicationHuman } from './helpers/org_proposal_application_human';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import {
  applyApprovedProposalAsync,
  registerProposalApplier,
  registerProposalValidator,
  resetProposalPluginsForTests,
} from '../services/org_proposal_apply_service';
import { registerAllProposalAppliers } from '../services/org_proposal_appliers_wiring';

let db: Database.Database;
let previousDb: Database.Database | null;

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  previousDb = setDb(db);
  resetProposalPluginsForTests();
  human = await createOrgProposalApplicationHuman(5);
});

afterEach(() => {
  human?.restore();
  resetProposalPluginsForTests();
  setDb(previousDb);
  db.close();
});

async function createApprovedProposal(
  proposals: AgentOrgProposalsRepository,
  input: { id: string; kind: string },
) {
  const proposal = await proposals.createAsync({
    id: input.id,
    kind: input.kind,
    risk: 'high',
    title: `${input.kind} stale claim`,
    changeJson: JSON.stringify({ fixture: input.id }),
  });
  return await proposals.updateStatusAsync(proposal.id, 'approved');
}

describe('non-scope pre-apply crash recovery', () => {
  it('durably quarantines inherited generic approved claims without touching scope or tool-install lifecycles', async () => {
    // Bug this catches: a crash after a generic pre-apply claim left an approved row permanently un-actionable.
    const proposals = new AgentOrgProposalsRepository();
    const generic = await createApprovedProposal(proposals, {
      id: 'generic-preapply-crash', kind: 'refine-task',
    });
    const scope = await createApprovedProposal(proposals, {
      id: 'scope-preapply-control', kind: 'prune-scope',
    });
    const toolInstall = await createApprovedProposal(proposals, {
      id: 'tool-install-preapply-control', kind: 'tool-install',
    });

    const reconciled = await proposals.reconcileStaleNonScopeApprovedClaimsAsync();
    const recovered = await proposals.findByIdAsync(generic!.id);

    expect(reconciled.map((proposal) => proposal.id)).toEqual([generic!.id]);
    expect(recovered).toMatchObject({
      status: 'reconciliation-required',
      reconciliationReason: expect.stringMatching(/startup.*pre-apply/i),
    });
    expect(recovered!.revision).toBeGreaterThan(generic!.revision);
    await expect(proposals.findByIdAsync(scope!.id)).resolves.toMatchObject({ status: 'approved' });
    await expect(proposals.findByIdAsync(toolInstall!.id)).resolves.toMatchObject({ status: 'approved' });
    await expect(approve({ proposal: generic!, decidedByUserId: 5 }))
      .rejects.toThrow(/authority|human/i);
  });
});

describe('expand-delegation no-op safety', () => {
  it('rejects an all-existing expansion before it can claim or rewrite the manager profile', async () => {
    // Bug this catches: an expand-delegation containing only existing delegates was silently applied as a no-op.
    registerAllProposalAppliers({ registerProposalApplier, registerProposalValidator });
    const configs = new AgentConfigsRepository();
    const existing = configs.insert({
      id: 'existing-delegate', label: 'Existing delegate', icon: 'agent', isAgent: true,
    });
    const manager = configs.insert({
      id: 'expand-manager', label: 'Expand manager', icon: 'manager', isAgent: true, isManager: true,
      allowedDelegatesJson: JSON.stringify([existing.id]),
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      id: 'expand-delegation-noop',
      kind: 'expand-delegation',
      risk: 'high',
      title: 'Expand manager delegation',
      changeJson: JSON.stringify({
        agentConfigId: manager.id,
        allowed_delegates_json: { add: [existing.id] },
      }),
    });

    const outcome = await approve({ proposal, decidedByUserId: 5 });

    expect(outcome).toMatchObject({ kind: 'conflict' });
    expect(configs.getById(manager.id)?.allowedDelegatesJson).toBe(JSON.stringify([existing.id]));
    await expect(proposals.findByIdAsync(proposal.id)).resolves.toMatchObject({ status: 'proposed' });
  });

  it('keeps a mixed expansion eligible when it adds at least one new delegate', async () => {
    // Bug this catches: no-op rejection accidentally blocked a valid expansion that included a genuinely new delegate.
    registerAllProposalAppliers({ registerProposalApplier, registerProposalValidator });
    const configs = new AgentConfigsRepository();
    const existing = configs.insert({
      id: 'mixed-existing-delegate', label: 'Existing delegate', icon: 'agent', isAgent: true,
    });
    const added = configs.insert({
      id: 'mixed-added-delegate', label: 'Added delegate', icon: 'agent', isAgent: true,
    });
    const manager = configs.insert({
      id: 'mixed-expand-manager', label: 'Mixed expand manager', icon: 'manager', isAgent: true, isManager: true,
      allowedDelegatesJson: JSON.stringify([existing.id]),
    });
    const proposal = await new AgentOrgProposalsRepository().createAsync({
      id: 'expand-delegation-mixed',
      kind: 'expand-delegation',
      risk: 'high',
      title: 'Expand mixed manager delegation',
      changeJson: JSON.stringify({
        agentConfigId: manager.id,
        allowed_delegates_json: { add: [existing.id, added.id] },
      }),
    });

    await expect(approve({ proposal, decidedByUserId: 5 }))
      .resolves.toMatchObject({ kind: 'applied' });
    expect(JSON.parse(configs.getById(manager.id)?.allowedDelegatesJson ?? '[]'))
      .toEqual([existing.id, added.id]);
  });
});

async function approve(input: Parameters<typeof applyApprovedProposalAsync>[0]) {
  return applyApprovedProposalAsync({ ...input, authority: await human.authority(input.proposal) });
}

let human: OrgProposalApplicationHuman;
