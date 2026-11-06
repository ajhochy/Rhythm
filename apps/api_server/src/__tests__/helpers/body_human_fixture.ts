import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHumanApplierFixture } from './org_proposal_human_applier_fixture';
import { AgentSessionsRepository } from '../../repositories/agent_sessions_repository';
/** Real central human action; never copied-worker admission or a target-writer double. */
export async function createBodyHumanFixture(){
 const prior={managed:process.env.RHYTHM_MANAGED_SKILLS_DIR,roles:process.env.MCP_ROLES_DIR};
 const h=await createHumanApplierFixture();
 const managed=join(h.root,'managed'),roles=join(h.root,'roles');mkdirSync(managed,{mode:0o700});mkdirSync(roles,{mode:0o700});
 process.env.RHYTHM_MANAGED_SKILLS_DIR=managed;process.env.MCP_ROLES_DIR=roles;
 await h.registerAll();
 const source=new AgentSessionsRepository().insert({agentKind:'codex',taskId:null,ownerUserId:h.actorId,cwd:h.root,name:'Actual owned body review source'});
 return {...h,managed,source,
  dispose(){if(prior.managed===undefined)delete process.env.RHYTHM_MANAGED_SKILLS_DIR;else process.env.RHYTHM_MANAGED_SKILLS_DIR=prior.managed;
   if(prior.roles===undefined)delete process.env.MCP_ROLES_DIR;else process.env.MCP_ROLES_DIR=prior.roles;h.dispose();},
 };
}
export type BodyHumanFixture=Awaited<ReturnType<typeof createBodyHumanFixture>>;
