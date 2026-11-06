import { mkdtempSync, mkdirSync, lstatSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentOrgProposalInput, RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';
import type { ProposalApplier, ProposalApplyResult } from '../../services/org_proposal_apply_service';
import { createOrgProposalApplicationHuman } from './org_proposal_application_human';

/** Service-test fixture only. Real P-256 proof and central durable claim; no
 * verifier/context mocks and no public raw-applier bypass. Run with forks:
 * node:os native HOME must agree with the isolated writer HOME.
 */
export async function createHumanApplierFixture() {
  const { getDb } = await import('../../database/db');
  const { UsersRepository } = await import('../../repositories/users_repository');
  const { AgentOrgProposalsRepository } = await import('../../repositories/agent_org_proposals_repository');
  const service = await import('../../services/org_proposal_apply_service');
  const previousHome = process.env.HOME;
  const root = mkdtempSync(join(tmpdir(), 'org-human-applier-fixture-'));
  const rootIdentity = lstatSync(root);
  const home = join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  process.env.HOME = home;
  if (homedir() !== home) {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    throw new Error('Actual writer fixture requires native HOME equality; select api-forks');
  }
  const user = new UsersRepository().create({ name: 'Explicit fixture reviewer', email: `reviewer-${randomUUID()}@example.invalid` });
  getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user.id);
  const human = await createOrgProposalApplicationHuman(user.id, 'admin');
  const results = new Map<string, ProposalApplyResult>();
  const proposals = new AgentOrgProposalsRepository();

  function captureApplier(kind: string, applier: ProposalApplier): void {
    service.registerProposalApplier(kind, async (claimed) => {
      const actual = await applier(claimed);
      results.set(claimed.id, actual);
      return actual;
    });
  }
  async function runSignedApplier(proposal: RevisionedAgentOrgProposal): Promise<ProposalApplyResult> {
    results.delete(proposal.id);
    const authority = await human.authority(proposal);
    const outcome = await service.applyApprovedProposalAsync({
      proposal, authority, decidedByUserId: human.actorId,
      // This tier tests the actual target writer and metadata, not a new model
      // measurement. No synthetic lifecycle result replaces the writer result.
      finalizePostApply: async () => null,
      measure: async () => 'skipped',
    });
    if (outcome.kind !== 'applied') {
      throw new Error('reason' in outcome ? String(outcome.reason) : `Actual approval outcome: ${outcome.kind}`);
    }
    const actual = results.get(proposal.id);
    if (!actual) throw new Error('Actual registered applier did not return a result');
    return actual;
  }
  async function persistProposal(input: AgentOrgProposalInput): Promise<RevisionedAgentOrgProposal> {
    return proposals.createAsync({ ...input, status: 'proposed' });
  }
  return {
    root, home, human, proposals, actorId: human.actorId,
    registerProposalApplier: captureApplier,
    registerProposalValidator: service.registerProposalValidator,
    apply: runSignedApplier, persist: persistProposal,
    async registerAll() {
      const { registerAllProposalAppliers } = await import('../../services/org_proposal_appliers_wiring');
      registerAllProposalAppliers({ registerProposalApplier: captureApplier,
        registerProposalValidator: service.registerProposalValidator });
    },
    dispose() {
      human.restore();
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      const now = lstatSync(root);
      if (now.dev !== rootIdentity.dev || now.ino !== rootIdentity.ino || !now.isDirectory() || now.isSymbolicLink())
        throw new Error('Owned writer fixture root identity changed; retained');
      rmSync(root, { recursive: true });
    },
  };
}

export type HumanApplierFixture = Awaited<ReturnType<typeof createHumanApplierFixture>>;
