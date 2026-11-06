import { createOrgProposalApplicationHuman, type OrgProposalApplicationHuman } from './helpers/org_proposal_application_human';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AppError } from '../errors/app_error';
import { writeOutcomeStatus } from '../services/org_proposal_experiment_service';
import {
  applyApprovedProposalAsync,
  registerProposalApplier,
  registerProposalValidator,
  resetProposalPluginsForTests,
} from '../services/org_proposal_apply_service';

let db: Database.Database;
let previousDb: Database.Database | null;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

async function createProposal(repo: AgentOrgProposalsRepository, id: string) {
  return repo.createAsync({
    id,
    kind: 'outcome-race-fixture',
    risk: 'low',
    status: 'proposed',
    title: 'Outcome race fixture',
    changeJson: JSON.stringify({ target: id }),
  });
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  previousDb = setDb(db);
  resetProposalPluginsForTests();
  human = await createOrgProposalApplicationHuman(7);
  registerProposalValidator('outcome-race-fixture', () => ({ valid: true }));
});

afterEach(() => {
  human?.restore();
  resetProposalPluginsForTests();
  setDb(previousDb);
  db.close();
});

describe('non-scope proposal outcome races', () => {
  it('keeps a target-mutating claim terminal when an experiment outcome lands before finalization', async () => {
    // Bug this catches: an outcome revision bump left a target-mutating non-scope proposal stranded in approved.
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await createProposal(proposals, 'outcome-race-applied');
    const targetId = 'outcome-race-target';
    const targetMutated = deferred();
    const continueApply = deferred();
    registerProposalApplier('outcome-race-fixture', async () => {
      new AgentConfigsRepository().insert({ id: targetId, label: 'Outcome race target', icon: 'bolt' });
      targetMutated.resolve();
      await continueApply.promise;
      return { measurable: false };
    });

    const applying = approve({
      proposal,
      decidedByUserId: 7,
      proposalsRepo: proposals,
      finalizePostApply: async () => null,
    });
    await targetMutated.promise;
    expect(await writeOutcomeStatus(proposal.id, 'verified', proposals)).toBe(true);
    continueApply.resolve();

    await expect(applying).resolves.toMatchObject({ kind: 'applied' });
    expect(new AgentConfigsRepository().getById(targetId)?.label).toBe('Outcome race target');
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({
      status: 'applied', outcomeStatus: 'verified', revision: 3,
    });
  });

  it('releases a claimed proposal to failed when an experiment outcome lands before an applier error', async () => {
    // Bug this catches: an outcome revision bump made a failed non-scope apply leave its proposal stranded in approved.
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await createProposal(proposals, 'outcome-race-failed');
    const applierEntered = deferred();
    const continueApply = deferred();
    registerProposalApplier('outcome-race-fixture', async () => {
      applierEntered.resolve();
      await continueApply.promise;
      throw new Error('fixture applier failed');
    });

    const applying = approve({
      proposal,
      decidedByUserId: 7,
      proposalsRepo: proposals,
      finalizePostApply: async () => null,
    });
    await applierEntered.promise;
    expect(await writeOutcomeStatus(proposal.id, 'inconclusive', proposals)).toBe(true);
    continueApply.resolve();

    await expect(applying).rejects.toThrow('fixture applier failed');
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({
      status: 'failed', outcomeStatus: 'inconclusive', revision: 3,
    });
  });

  it('never releases an unresolved claim to failed when its reconciliation marker must rebase after an outcome revision', async () => {
    // Bug this catches: the generic error recovery downgraded reconciliation-required claims to retryable failed.
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await createProposal(proposals, 'outcome-race-reconciliation-required');
    registerProposalApplier('outcome-race-fixture', async () => {
      const claimed = await proposals.findByIdAsync(proposal.id);
      await proposals.setOutcomeStatusAtRevisionAsync({
        proposalId: proposal.id,
        expectedRevision: claimed!.revision,
        outcomeStatus: 'inconclusive',
      });
      throw AppError.reconciliationRequired('fixture target state cannot be proved');
    });

    await expect(approve({
      proposal,
      decidedByUserId: 7,
      proposalsRepo: proposals,
      finalizePostApply: async () => null,
    })).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({
      status: 'reconciliation-required',
      outcomeStatus: 'inconclusive',
      reconciliationReason: 'fixture target state cannot be proved',
    });
  });
});

async function approve(input: Parameters<typeof applyApprovedProposalAsync>[0]) {
  return applyApprovedProposalAsync({ ...input, authority: await human.authority(input.proposal) });
}

let human: OrgProposalApplicationHuman;
