import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHumanApplierFixture } from './org_proposal_human_applier_fixture';
import type { RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';
import { revertProposal } from '../../services/org_proposal_apply';

/** Writer-tier real signatures/SQLite only. Caller owns DB and inert engine
 * transport; no verifier, authority, writer or lifecycle result is replaced.
 */
export async function createTaskPolicyHumanFixture() {
  const names = ['VITEST', 'NODE_ENV', 'MCP_ROLES_DIR', 'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST',
    'RHYTHM_OPENCODE_CONFIG_PATH', 'OPENCODE_CONFIG_DIR', 'RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_ORG_INSTRUCTIONS_FILE'];
  const previous = new Map(names.map(name => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  const h = await createHumanApplierFixture();
  process.env.VITEST = 'false'; process.env.NODE_ENV = 'development';
  process.env.MCP_ROLES_DIR = join(h.home, 'roles'); mkdirSync(process.env.MCP_ROLES_DIR);
  await h.registerAll();
  async function stage(proposal: RevisionedAgentOrgProposal) {
    const result = await h.apply(proposal);
    const staged = await h.proposals.findByIdAsync(proposal.id);
    if (!staged || staged.status !== 'measuring') throw new Error('Actual signed task approval did not reach measuring');
    return { result, measuring: staged };
  }
  async function rollback(proposal: RevisionedAgentOrgProposal) {
    return revertProposal(proposal, { rollbackAuthority: await h.human.rollbackAuthority(proposal) });
  }
  return { ...h, stage, rollback, dispose() {
    h.dispose();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  } };
}
export type TaskPolicyHumanFixture = Awaited<ReturnType<typeof createTaskPolicyHumanFixture>>;
