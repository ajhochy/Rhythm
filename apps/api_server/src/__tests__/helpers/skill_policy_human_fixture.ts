import { mkdtempSync, mkdirSync, lstatSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDb } from '../../database/db';
import { UsersRepository } from '../../repositories/users_repository';
import { AgentSessionsRepository } from '../../repositories/agent_sessions_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { writeManagedSkill } from '../../services/rhythm_managed_skills';
import { captureGeneratedSkillReview } from '../../services/generated_skill_review';
import { applyApprovedProposalAsync, resetProposalPluginsForTests } from '../../services/org_proposal_apply_service';
import { registerAllProposalAppliers } from '../../services/org_proposal_appliers_wiring';
import { createOrgProposalApplicationHuman } from './org_proposal_application_human';

/** Actual synthetic owner, native HOME, SQLite, file writer and ephemeral P256.
 * Callers close only the singleton engine transport; no authority/write mocks.
 */
export async function createSkillPolicyHumanFixture() {
 const prior = { HOME: process.env.HOME, skills: process.env.RHYTHM_MANAGED_SKILLS_DIR };
 const root = mkdtempSync(join(tmpdir(), 'skill-policy-human-')); const identity = lstatSync(root);
 const home = join(root, 'home'); mkdirSync(home, { mode: 0o700 });
 process.env.HOME = home; if (homedir() !== home) throw new Error('Select native-HOME api-forks');
 const managed = join(root, 'managed'); mkdirSync(managed, { mode: 0o700 }); process.env.RHYTHM_MANAGED_SKILLS_DIR = managed;
 const owner = new UsersRepository().create({ name: 'Synthetic skill reviewer', email: `skill-${randomUUID()}@fixture.invalid` });
 getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(owner.id);
 const source = new AgentSessionsRepository().insert({ agentKind: 'codex', taskId: null, ownerUserId: owner.id, cwd: root, name: 'Owned skill source' });
 const human = await createOrgProposalApplicationHuman(owner.id, 'admin');
 const repo = new AgentSkillsRepository(); const proposals = new AgentOrgProposalsRepository();
 resetProposalPluginsForTests(); registerAllProposalAppliers();
 function seed(name: string, body: string, description?: string) {
   const location = writeManagedSkill({ name, body, description });
   if (!repo.findByName(name)) repo.create({ title: name, body, description, confidence: 0.7, status: 'active' });
   return location;
 }
 async function publish(name: string, body: string) {
   const old = repo.findByName(name); const intent = old ? 'refine' : 'create';
   const marker = captureGeneratedSkillReview({ intent, skillName: name, body, sourceSessionId: source.id, sourceOwnerUserId: owner.id });
   const change = old ? { skillName: name, priorBody: marker.expectedPriorBody, revisedBody: body, description: marker.description, generatedSkillReview: marker }
     : { rootCause: 'skill', skillName: name, concreteFix: body, generatedSkillReview: marker };
   const proposal = await proposals.createAsync({ kind: old ? 'refine-skill' : 'workflow-prompt-fix', risk: 'high', ownerUserId: owner.id,
     title: `Exact human ${intent}`, targetRef: `skill:${name}`, changeJson: JSON.stringify(change),
     provenanceJson: JSON.stringify({ source: 'automatic-skill-review', humanReviewRequired: true, sourceSessionId: source.id }) });
   const outcome = await applyApprovedProposalAsync({ proposal, decidedByUserId: owner.id, authority: await human.authority(proposal),
     measure: async () => 'skipped', finalizePostApply: async () => null });
   if (outcome.kind !== 'applied') throw new Error(`Exact signed publication refused: ${outcome.kind}`);
   return { proposal: (await proposals.findByIdAsync(proposal.id))!, skill: repo.findByName(name)! };
 }
 return { root, managed, human, sourceId: source.id, ownerId: owner.id, repo, proposals, seed, publish,
   async queued(name: string) { return (await proposals.listProposedAsync()).filter(row => row.targetRef === `skill:${name}`); },
   dispose() { human.restore(); if (prior.HOME === undefined) delete process.env.HOME; else process.env.HOME = prior.HOME;
     if (prior.skills === undefined) delete process.env.RHYTHM_MANAGED_SKILLS_DIR; else process.env.RHYTHM_MANAGED_SKILLS_DIR = prior.skills;
     const now=lstatSync(root); if(now.dev!==identity.dev||now.ino!==identity.ino||!now.isDirectory()||now.isSymbolicLink()) throw new Error('Owned root changed; retained');
     rmSync(root,{recursive:true}); },
 };
}
export type SkillPolicyHumanFixture = Awaited<ReturnType<typeof createSkillPolicyHumanFixture>>;
