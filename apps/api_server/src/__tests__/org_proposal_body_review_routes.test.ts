import Database from 'better-sqlite3';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,realpathSync,lstatSync,rmSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {startTestServer} from './helpers/real_server';
import {createOrgProposalRouteHuman,type OrgProposalRouteHuman} from './helpers/org_proposal_route_human';
vi.mock('../services/opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,reloadConfig:vi.fn(async()=>true),listSkills:vi.fn(async()=>[])}}));
let db:Database.Database,previous:Database.Database|null,root:string,managed:string,baseUrl:string,close:(()=>Promise<void>)|undefined,human:OrgProposalRouteHuman;
let rootIdentity: { dev: number; ino: number; uid: number };
let owner:{id:number;headers:Record<string,string>},other:typeof owner,admin:typeof owner;
let proposals:import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
let skills:import('../repositories/agent_skills_repository').AgentSkillsRepository;
beforeEach(async()=>{
 vi.resetModules();root=realpathSync(mkdtempSync(join(tmpdir(),'body-http-')));rootIdentity = lstatSync(root);managed=join(root,'managed');mkdirSync(managed);
 vi.stubEnv('HOME',root);expect(homedir()).toBe(root);vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR',managed);vi.stubEnv('MCP_ROLES_DIR',join(root,'roles'));vi.stubEnv('AGENT_LOCAL','true');vi.stubEnv('VITEST','');vi.stubEnv('NODE_ENV','development');vi.stubEnv('RHYTHM_QUALIFICATION_FIXTURE_MANIFEST','');
 const {runMigrations}=await import('../database/migrations'),{setDb}=await import('../database/db');db=new Database(':memory:');runMigrations(db);previous=setDb(db);
 const {UsersRepository}=await import('../repositories/users_repository'),{SessionsRepository}=await import('../repositories/sessions_repository');const users=new UsersRepository(),sessions=new SessionsRepository();human=await createOrgProposalRouteHuman();
 const actor=async(name:string,role:'user'|'admin')=>{const user=users.create({name,email:`${name}@fixture.invalid`,role});return{id:user.id,headers:{Authorization:`Bearer ${(await sessions.createAsync(user.id)).token}`,...human.capabilityHeader}};};owner=await actor('body-owner','user');other=await actor('body-other','user');admin=await actor('body-admin','admin');
 proposals=new(await import('../repositories/agent_org_proposals_repository')).AgentOrgProposalsRepository();skills=new(await import('../repositories/agent_skills_repository')).AgentSkillsRepository();
 (await import('../services/org_proposal_appliers_wiring')).registerAllProposalAppliers();vi.spyOn(await import('../services/org_proposal_measure'),'measureProposal').mockResolvedValue('skipped');
 ({baseUrl,close}=await startTestServer((await import('../app')).createApp()));
});
afterEach(async()=>{await close?.();close=undefined;human?.restore();(await import('../database/db')).setDb(previous);db?.close();const custody=lstatSync(root);if(custody.isSymbolicLink()||!custody.isDirectory()||custody.dev!==rootIdentity.dev||custody.ino!==rootIdentity.ino||custody.uid!==rootIdentity.uid||!root.split('/').at(-1)?.startsWith('body-http-'))throw new Error('Owned body HTTP fixture custody changed; retained');rmSync(root,{recursive:true});vi.restoreAllMocks();vi.unstubAllEnvs();vi.resetModules();});
async function bodyHttpFixture(sourceOwner=owner.id,proposalOwner:number|null=owner.id){
 const source=new(await import('../repositories/agent_sessions_repository')).AgentSessionsRepository().insert({agentKind:'codex',taskId:null,cwd:root,ownerUserId:sourceOwner,name:'Owned body source'});
 const skill=skills.create({title:'body-http-procedure',body:'SAVED BEFORE',description:'Saved description',status:'active'});const dir=join(managed,skill.title);mkdirSync(dir);const file=join(dir,'SKILL.md');const before=`---\nname: ${skill.title}\ndescription: Exact header description\ncustom_metadata: keep-byte-exact\nsource_session: ${source.id}\n---\n\nFILE BEFORE  \n`;
 writeFileSync(file,before);const proposal=await proposals.createAsync({kind:'refine-skill',risk:'high',ownerUserId:proposalOwner,title:'Exact HTTP body change',targetRef:`skill:${skill.id}`,changeJson:JSON.stringify({skillName:skill.title,priorBody:'FILE BEFORE',revisedBody:'REVIEWED AFTER\n'})});return{source,skill,file,before,proposal};
}
async function queue(status='proposed',headers=owner.headers){const response=await fetch(`${baseUrl}/agent-org-proposals?status=${status}`,{headers});expect(response.status).toBe(200);return await response.json() as Array<Record<string,any>>;}
const post=(id:string,action:string,body:unknown,headers=owner.headers)=>fetch(`${baseUrl}/agent-org-proposals/${id}/${action}`,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
async function applyBody(f:Awaited<ReturnType<typeof bodyHttpFixture>>){const signed=await human.displayedDecision(baseUrl,owner.headers,f.proposal.id);expect((await post(f.proposal.id,'approve',signed)).status).toBe(200);return(await proposals.findByIdAsync(f.proposal.id))!;}
describe('exact body public HTTP review composition',()=>{
 it('BH01 public review shows exact file and divergent saved body, with no private custody JSON',async()=>{
  const f=await bodyHttpFixture();const row=(await queue())[0];expect(row.bodyReview).toMatchObject({contentState:'complete',action:'refine-skill',targets:[{role:'skill',before:{body:'\nFILE BEFORE  \n',storedBody:'SAVED BEFORE',description:'Exact header description'},after:{body:'REVIEWED AFTER\n',storedBody:'REVIEWED AFTER\n'}}]});
  for(const key of ['changeJson','beforeSnapshotJson','provenanceJson','signalRef','dedupKey'])expect(row[key]).toBeNull();expect(JSON.stringify(row)).not.toContain(managed);expect(row.humanApprovalChallenge).toBeTruthy();expect((await queue('proposed',other.headers))).toEqual([]);
 });
 it('BH02 a global queue row cannot expose a known foreign private source to an admin',async()=>{
  await bodyHttpFixture(other.id,null);expect(await queue('proposed',admin.headers)).toEqual([]);
 });
 it('BH03 invalid or oversized body review holds only its own row without breaking the queue',async()=>{
  const f=await bodyHttpFixture();await proposals.createAsync({kind:'refine-skill',risk:'high',ownerUserId:owner.id,title:'Invalid body',changeJson:'{'});
  db.prepare('UPDATE agent_org_proposals SET change_json=? WHERE id=?').run(JSON.stringify({skillName:f.skill.title,priorBody:'FILE BEFORE',revisedBody:'x'.repeat(32769)}),f.proposal.id);
  const rows=await queue();expect(rows).toHaveLength(2);for(const row of rows){expect(row.humanApprovalChallenge).toBeNull();expect(row.beforeSnapshotJson).toBeNull();expect(row.changeJson).toBeNull();expect(['invalid','expansion-required']).toContain(row.bodyReview.contentState);}
 });
 it('BH04 signed forward and separate inverse preserve custom header, distinct saved bytes and full public review',async()=>{
  const f=await bodyHttpFixture(),current=await applyBody(f);expect(current.status).toBe('measuring');expect(skills.getById(f.skill.id)?.body).toBe('REVIEWED AFTER\n');expect(readFileSync(f.file,'utf8')).toBe(f.before.slice(0,f.before.length-'\nFILE BEFORE  \n'.length)+'REVIEWED AFTER\n');
  const row=(await queue('measuring'))[0];expect(row.bodyReview).toMatchObject({contentState:'complete',action:'refine-skill'});expect(row.humanApprovalChallenge).toBeNull();expect(row.beforeSnapshotJson).toBeNull();expect(row.rollbackReview).toMatchObject({contentState:'complete',action:'restore-skill-body',targets:[{before:{body:'REVIEWED AFTER\n'},after:{body:'\nFILE BEFORE  \n',storedBody:'SAVED BEFORE'}}]});
  const decision=await human.displayedDecision(baseUrl,owner.headers,f.proposal.id,{status:'measuring',rollback:true});expect((await post(f.proposal.id,'revert',decision)).status).toBe(200);expect(readFileSync(f.file,'utf8')).toBe(f.before);expect(skills.getById(f.skill.id)?.body).toBe('SAVED BEFORE');expect((await proposals.findByIdAsync(f.proposal.id))?.status).toBe('reverted');expect((await post(f.proposal.id,'revert',decision)).status).toBe(409);
 });
 it('BH05 target drift after display rejects the held signature without overwriting current rows or file',async()=>{
  const f=await bodyHttpFixture(),signed=await human.displayedDecision(baseUrl,owner.headers,f.proposal.id);writeFileSync(f.file,f.before+' ');const before=db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id),proposal=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.proposal.id);expect((await post(f.proposal.id,'approve',signed)).status).toBe(409);expect(readFileSync(f.file,'utf8')).toBe(f.before+' ');expect(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(f.skill.id)).toEqual(before);expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(f.proposal.id)).toEqual(proposal);
 });
 it('BH06 display text and signature stay on one image when the file changes just after capture',async()=>{
  const f=await bodyHttpFixture(),signedA=await human.displayedDecision(baseUrl,owner.headers,f.proposal.id),module=await import('../services/org_proposal_body_targets'),capture=module.captureOrgProposalBodyTarget;let reached=0;const spy=vi.spyOn(module,'captureOrgProposalBodyTarget').mockImplementationOnce(proposal=>{const result=capture(proposal);reached++;writeFileSync(f.file,f.before+' ');return result;});const row=(await queue())[0];spy.mockRestore();expect(reached).toBe(1);expect(row.bodyReview.targets[0].before.body).toBe('\nFILE BEFORE  \n');
  expect(signedA.payloadDigest).toBe(row.humanApprovalChallenge.payloadDigest);expect((await post(f.proposal.id,'approve',signedA)).status).toBe(409);expect(skills.getById(f.skill.id)?.body).toBe('SAVED BEFORE');
 });
});
