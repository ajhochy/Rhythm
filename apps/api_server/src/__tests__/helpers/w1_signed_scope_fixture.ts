import { expect } from 'vitest';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';
import type { ProposalApplier } from '../../services/org_proposal_apply_service';
import { createOrgProposalApplicationHuman } from './org_proposal_application_human';

export async function createW1SignedScopeFixture() {
  if (!resolve(tmpdir()).startsWith('/private/tmp/')) throw new Error('Requires parent-owned private TMPDIR');
  const names = ['HOME', 'NODE_ENV', 'VITEST', 'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST',
    'RHYTHM_OPENCODE_CONFIG_PATH', 'OPENCODE_CONFIG_DIR', 'MCP_ROLES_DIR',
    'RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_ORG_INSTRUCTIONS_FILE'];
  const prior = new Map(names.map(name => [name, process.env[name]]));
  const home = mkdtempSync(join(tmpdir(), 'w1-signed-scope-')); chmodSync(home, 0o700);
  process.env.HOME = home; process.env.NODE_ENV = 'development'; process.env.VITEST = 'false';
  for (const name of names.slice(3)) delete process.env[name];
  expect(homedir(), 'Actual canonical rollback fixtures require api-forks').toBe(home);
  const human = await createOrgProposalApplicationHuman(1, 'admin');
  return { home, human, restore() {
    human.restore();
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    // Retain exact synthetic home for parent custody; no recursive cleanup.
  } };
}

export async function prepareW1RollbackFile(proposal: RevisionedAgentOrgProposal, home: string): Promise<string | null> {
  const st = lstatSync(home);
  if (homedir() !== home || !st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700)
    throw new Error('Owned native HOME retired');
  let snapshot: Record<string, any> | null;
  try { snapshot = JSON.parse(proposal.beforeSnapshotJson ?? 'null'); } catch { return null; }
  const id = snapshot?.target?.id ?? snapshot?.agentConfigId;
  if (typeof id !== 'string') return null;
  const { AgentConfigsRepository } = await import('../../repositories/agent_configs_repository');
  const config = new AgentConfigsRepository().getById(id); if (!config) return null;
  const writer = await import('../../services/opencode_agent_writer');
  const file = writer.readAgentProfileProjectionSnapshot(id);
  if (!file.file) {
    mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
    writeFileSync(file.path, writer.renderAgentProfileContents(config, null, writer.agentProfileRenderInputs(config)), { flag: 'wx', mode: 0o600 });
  }
  return file.path;
}

export async function refuseW1RollbackReview(proposal: RevisionedAgentOrgProposal, home: string, reason: RegExp) {
  if (homedir() !== home) throw new Error('Owned native HOME retired');
  const { orgProposalRollbackView } = await import('../../security/org_proposal_rollback_authority');
  const { revertProposal } = await import('../../services/org_proposal_apply');
  const view = orgProposalRollbackView(proposal, { id: 1, role: 'admin' });
  expect(view.rollbackReview).toBeNull(); expect(view.humanRollbackChallenge).toBeNull();
  expect(view.rollbackUnavailableReason).toMatch(reason);
  expect(await revertProposal(proposal)).toBe('human-approval-required');
}

export async function rejectW1SignedApply(proposal: RevisionedAgentOrgProposal,
  human: Awaited<ReturnType<typeof createOrgProposalApplicationHuman>>, reason?: RegExp) {
  const service = await import('../../services/org_proposal_apply_service');
  const validation = await service.validateProposalChange(proposal);
  expect(validation.valid).toBe(false);
  if (validation.valid || !validation.reason) throw new Error('Malformed fixture must have an actual semantic refusal');
  if (reason) expect(validation.reason).toMatch(reason);
  const outcome = await service.applyApprovedProposalAsync({ proposal, authority: await human.authority(proposal), decidedByUserId: human.actorId });
  expect(outcome).toMatchObject({ kind: 'conflict', reason: validation.reason });
  await expect(service.applyProposal(proposal)).rejects.toThrow(/authority/i);
}

export async function prepareW1Scope(proposal: RevisionedAgentOrgProposal) {
  if (!['prune-scope', 'tighten-scope', 'refine-scope', 'broaden-scope'].includes(proposal.kind)) throw new Error('Pure scope fixture only');
  const { registerAllProposalAppliers } = await import('../../services/org_proposal_appliers_wiring');
  let callback: ProposalApplier | undefined;
  registerAllProposalAppliers({ registerProposalValidator() {}, registerProposalApplier(kind, candidate) {
    if (kind === proposal.kind) callback = candidate;
  } });
  if (!callback) throw new Error('Actual pure scope callback missing');
  return callback(proposal);
}
