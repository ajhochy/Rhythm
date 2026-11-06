/** Source/SQLite/file capture controls, not target authorization or execution. */
import Database from 'better-sqlite3';
import {writeFileSync,mkdirSync,renameSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {setDb} from '../../database/db';
import {runMigrations} from '../../database/migrations';
import {UsersRepository} from '../../repositories/users_repository';
import {AgentSessionsRepository} from '../../repositories/agent_sessions_repository';
import {orgProposalHumanApprovalDisplay,authorizeOrgProposalHumanApplication} from '../../security/org_proposal_human_authority';
import {AgentConfigsRepository} from '../../repositories/agent_configs_repository';
import {AgentSkillsRepository} from '../../repositories/agent_skills_repository';
import {AgentOrgProposalsRepository} from '../../repositories/agent_org_proposals_repository';
import {AgentCookbookRepository} from '../../repositories/agent_cookbook_repository';
import {createBodyHumanFixture,type BodyHumanFixture} from '../../__tests__/helpers/body_human_fixture';
import {captureOrgProposalBodyTarget,orgProposalBodyTargetDigest,orgProposalBodyTargetOwnerIds,decodeOrgProposalBodyReview} from '../org_proposal_body_targets';
vi.mock('../opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,reloadConfig:vi.fn(async()=>true)}}));
let db:Database.Database,previous:ReturnType<typeof setDb>,h:BodyHumanFixture;
beforeEach(async()=>{db=new Database(':memory:');runMigrations(db);previous=setDb(db);h=await createBodyHumanFixture();});
afterEach(()=>{h.dispose();setDb(previous);db.close();vi.restoreAllMocks();});
async function one(name='exact-body',file:string|null='---\nname: exact-body\ndescription: "Exact file description"\n---\n\nFILE BODY  \n'){
 const skill=new AgentSkillsRepository().create({title:name,description:'Stored description',body:'STORED BODY',status:'active'});
 if(file!==null){mkdirSync(join(h.managed,name));writeFileSync(join(h.managed,name,'SKILL.md'),file);}
 const proposal=await new AgentOrgProposalsRepository().createAsync({kind:'refine-skill',risk:'high',title:'Review exact body',targetRef:`skill:${skill.id}`,changeJson:JSON.stringify({skillName:name,priorBody:file===null?'STORED BODY':file.split('---\n').slice(2).join('---\n').trim(),revisedBody:'RESULT BODY\n'})});return{skill,proposal};
}
describe('closed exact body review capture',()=>{
 it('B01 captures file/DB divergence and description without exposing custody in normal review',async()=>{
  const {proposal}=await one();const c=captureOrgProposalBodyTarget(proposal)!;expect(c.review).toMatchObject({contentState:'complete',action:'refine-skill',targets:[{role:'skill',before:{body:'\nFILE BODY  \n',description:'Exact file description',storedBody:'STORED BODY',managedFile:'present'},after:{body:expect.stringContaining('RESULT BODY'),storedBody:'RESULT BODY\n'}}]});
  expect(Object.keys(c.review).sort()).toEqual(['action','contentState','implicitProfileGrant','kind','targets']);expect(JSON.stringify(c.review)).not.toContain(h.managed);
 });
 it('B02 exact file whitespace changes retire digest without any capture write',async()=>{
  const {proposal}=await one(),before=captureOrgProposalBodyTarget(proposal)!;const file=join(h.managed,'exact-body','SKILL.md');writeFileSync(file,readFileSync(file,'utf8')+' ');const after=captureOrgProposalBodyTarget(proposal)!;expect(orgProposalBodyTargetDigest(after)).not.toBe(orgProposalBodyTargetDigest(before));
 });
 it('B03 same material in a different actual DB does not share captured authority identity',async()=>{
  const {proposal}=await one(),before=captureOrgProposalBodyTarget(proposal)!,other=new Database(db.serialize());try{setDb(other);expect(orgProposalBodyTargetDigest(captureOrgProposalBodyTarget(proposal)!)).not.toBe(orgProposalBodyTargetDigest(before));}finally{setDb(db);other.close();}
 });
 it('B04 root pathname replacement changes capture even with copied file bytes',async()=>{
  const {proposal}=await one(),before=captureOrgProposalBodyTarget(proposal)!,file=readFileSync(join(h.managed,'exact-body','SKILL.md'));renameSync(h.managed,h.managed+'-retained');mkdirSync(join(h.managed,'exact-body'),{recursive:true});writeFileSync(join(h.managed,'exact-body','SKILL.md'),file);expect(orgProposalBodyTargetDigest(captureOrgProposalBodyTarget(proposal)!)).not.toBe(orgProposalBodyTargetDigest(before));
 });
 it('B05 a present empty body is distinct from missing file and stale stored text',async()=>{
  const {proposal}=await one('empty','---\nname: empty\n---\n');const c=captureOrgProposalBodyTarget(proposal)!;expect(c.review).toMatchObject({contentState:'complete',targets:[{before:{body:'',storedBody:'STORED BODY',managedFile:'present'}}]});
 });
 it('B06 missing file remains explicit absence with stored text separately available',async()=>{
  const {proposal}=await one('absent',null);expect(captureOrgProposalBodyTarget(proposal)!.review).toMatchObject({contentState:'complete',targets:[{before:{body:null,storedBody:'STORED BODY',managedFile:'absent'}}]});
 });
 it('B07 established source owner row is actual trusted material, never supplied input',async()=>{
  const text=`---\nname: exact-body\nsource_session: ${h.source.id}\n---\nBODY\n`;const {proposal}=await one('exact-body',text),before=captureOrgProposalBodyTarget(proposal)!;db.prepare('UPDATE agent_sessions SET owner_user_id=NULL WHERE id=?').run(h.source.id);expect(()=>captureOrgProposalBodyTarget(proposal)).toThrow(/source|owner/i);expect(before.manifest.sources).toHaveLength(1);
 });
 it('B08 two distinct consolidation rows produce exactly survivor/retired full outcomes',async()=>{
  const skills=new AgentSkillsRepository(),a=skills.create({title:'survivor',body:'A',status:'active'}),b=skills.create({title:'retired',body:'B',status:'active'}),p=await new AgentOrgProposalsRepository().createAsync({kind:'consolidate-skill',risk:'high',title:'Merge exact pair',targetRef:`skill:${a.id}`,changeJson:JSON.stringify({survivorSkillId:a.id,retiredSkillId:b.id,priorSurvivorBody:'A',priorRetiredBody:'B',revisedBody:'A and B'})});
  expect(captureOrgProposalBodyTarget(p)!.review).toMatchObject({contentState:'complete',targets:[{role:'survivor',title:'survivor',after:{storedBody:'A and B'}},{role:'retired',title:'retired',after:{status:'retired',managedFile:'absent'}}]});
  p.changeJson=JSON.stringify({survivorSkillId:a.id,retiredSkillId:a.id,priorSurvivorBody:'A',priorRetiredBody:'A',revisedBody:'A and A'});expect(()=>captureOrgProposalBodyTarget(p)).toThrow(/distinct|target/i);
 });
 it('B09 recipe capture uses actual owner/full steps and no filesystem fiction',async()=>{
  const r=await new AgentCookbookRepository().createAsync({title:'Exact recipe',ownerUserId:h.actorId,stepsJson:'["before"]'}),p=await new AgentOrgProposalsRepository().createAsync({kind:'refine-recipe',risk:'high',title:'Revise recipe',targetRef:`recipe:${r.id}`,changeJson:JSON.stringify({recipeId:r.id,priorStepsJson:'["before"]',revisedStepsJson:'["after"]'})});expect(captureOrgProposalBodyTarget(p)!.review).toMatchObject({contentState:'complete',targets:[{role:'recipe',before:{body:'["before"]',managedFile:'not-applicable'},after:{body:'["after"]'}}]});
 });
 it('B10 unsupported generated/private remote domains are not silently adopted as legacy bodies',async()=>{
  const {proposal}=await one();expect(captureOrgProposalBodyTarget({...proposal,kind:'publish-skill-to-org'})).toBeNull();expect(captureOrgProposalBodyTarget({...proposal,changeJson:JSON.stringify({generatedSkillReview:{}})})).toBeNull();
 });
 it('B11 oversized full text holds for expansion rather than truncating a signable preview',async()=>{
  const {proposal}=await one();proposal.changeJson=JSON.stringify({skillName:'exact-body',priorBody:'FILE BODY',revisedBody:'x'.repeat(32769)});expect(captureOrgProposalBodyTarget(proposal)!.review).toEqual({kind:'exact-body-review-v1',contentState:'expansion-required',action:'refine-skill'});
 });
 it('B12 closed decoder rejects duplicates/roles/unknown keys and never accepts invalid/expanded as complete',async()=>{
  const {proposal}=await one(),review=captureOrgProposalBodyTarget(proposal)!.review;expect(decodeOrgProposalBodyReview(review)).toEqual(review);
  for(const value of [{...review,action:['refine-skill']},{...review,targets:[{...(review as any).targets[0],before:{...(review as any).targets[0].before,managedFile:['present']}}]},{...review,targets:[{...(review as any).targets[0],before:{...(review as any).targets[0].before,managedFile:['absent'],body:'not absent'}}]},{...review,extra:'hidden'},{...review,targets:[]},{...review,targets:[...(review as any).targets,...(review as any).targets]},{...review,targets:[{...(review as any).targets[0],role:'unknown'}]},{...review,contentState:'complete',implicitProfileGrant:true}])expect(decodeOrgProposalBodyReview(value)).toBeNull();
 });
 it('B13 profile fallback uses affectedSkill before obsolete skillId, independently of direct lookup',async()=>{
  const skill=new AgentSkillsRepository().create({title:'profile-only-body',body:'Before',status:'active'});
  new AgentConfigsRepository().insert({id:'actual-profile',label:'Actual profile',icon:'person',allowedSkillsJson:JSON.stringify([skill.title])});
  const p=await new AgentOrgProposalsRepository().createAsync({kind:'workflow-prompt-fix',risk:'high',title:'Profile fallback',changeJson:JSON.stringify({skillId:'obsolete-id',affectedSkill:'actual-profile',rootCause:'skill',concreteFix:'Add the reviewed instruction.'})});
  const c=captureOrgProposalBodyTarget(p)!;expect(c.review).toMatchObject({contentState:'complete',targets:[{title:skill.title}]});expect(c.manifest.resolution).toMatchObject({profile:{id:'actual-profile'}});
 });
 it('B14 consolidation rejects third-row slug/case aliases and binds the complete resolution catalog',async()=>{
  const repo=new AgentSkillsRepository(),a=repo.create({title:'a:b',body:'A',status:'active'}),b=repo.create({title:'second',body:'B',status:'active'});
  const p=await new AgentOrgProposalsRepository().createAsync({kind:'consolidate-skill',risk:'high',title:'Exact pair',targetRef:`skill:${a.id}`,changeJson:JSON.stringify({survivorSkillId:a.id,retiredSkillId:b.id,priorSurvivorBody:'A',priorRetiredBody:'B',revisedBody:'A and B'})});
  const before=captureOrgProposalBodyTarget(p)!;expect(before.review.contentState).toBe('complete');
  const unrelated=repo.create({title:'unrelated',body:'C',status:'active'});expect(orgProposalBodyTargetDigest(captureOrgProposalBodyTarget(p)!)).not.toBe(orgProposalBodyTargetDigest(before));
  db.prepare('UPDATE agent_skills SET title=? WHERE id=?').run('a__b',unrelated.id);expect(()=>captureOrgProposalBodyTarget(p)).toThrow(/ambiguous.*path/i);
  db.prepare('UPDATE agent_skills SET title=? WHERE id=?').run('SECOND',unrelated.id);expect(()=>captureOrgProposalBodyTarget(p)).toThrow(/ambiguous.*path/i);
 });

 it('B15 global workflow review cannot display foreign declared private-source material despite an unmarked global target',async()=>{
  const {proposal}=await one(),other=new UsersRepository().create({name:'Foreign source owner',email:'body-declared-source@example.invalid'}),source=new AgentSessionsRepository().insert({agentKind:'codex',taskId:null,ownerUserId:other.id,cwd:h.root,name:'Actual foreign diagnosis source'});proposal.kind='workflow-prompt-fix';proposal.changeJson=JSON.stringify({source:'org-optimizer-llm-diagnosis',rootCause:'skill',affectedSkill:'exact-body',concreteFix:'Reviewed addition',sessionIds:[source.id],evidence:[{sessionIds:[source.id]}]});const actual=await h.persist({kind:proposal.kind,risk:proposal.risk,title:'Actual global diagnosis source review',targetRef:proposal.targetRef,changeJson:proposal.changeJson});expect(actual.ownerUserId).toBeNull();expect(orgProposalBodyTargetOwnerIds(captureOrgProposalBodyTarget(actual)!)).toEqual([other.id]);let failure:unknown;try{orgProposalHumanApprovalDisplay(actual,{approverUserId:h.actorId});}catch(error){failure=error;}expect(failure).toMatchObject({code:'FORBIDDEN',message:'Established body source owner differs from the human principal'});
 });
 it('B16 declared SDK/local aliases join one actual source; ambiguous cross-local/SDK mapping is refused',async()=>{
  const {proposal}=await one();db.prepare('UPDATE agent_sessions SET sdk_session_id=? WHERE id=?').run('owned-source-sdk',h.source.id);proposal.kind='workflow-prompt-fix';proposal.changeJson=JSON.stringify({rootCause:'skill',affectedSkill:'exact-body',concreteFix:'Reviewed addition',sessionIds:['owned-source-sdk',h.source.id],evidence:[{sessionIds:[h.source.id]}]});const captured=captureOrgProposalBodyTarget(proposal)!;expect(captured.manifest.sources).toHaveLength(1);expect(captured.manifest.sources[0].sessionId).toBe(h.source.id);expect(orgProposalHumanApprovalDisplay(proposal,{approverUserId:h.actorId}).bodyReview?.contentState).toBe('complete');
  const other=new AgentSessionsRepository().insert({agentKind:'codex',taskId:null,ownerUserId:h.actorId,cwd:h.root,name:'Actual alias collision'});db.prepare('UPDATE agent_sessions SET sdk_session_id=? WHERE id=?').run(h.source.id,other.id);expect(()=>captureOrgProposalBodyTarget(proposal)).toThrow(/ambiguous.*source/i);
 });
 it('B17 known diagnosis requires bounded nonempty actual sources; manual input without declared sources stays global',async()=>{
  const {proposal}=await one();proposal.kind='workflow-prompt-fix';const change={rootCause:'skill',affectedSkill:'exact-body',concreteFix:'Reviewed addition'};proposal.changeJson=JSON.stringify(change);expect(orgProposalBodyTargetOwnerIds(captureOrgProposalBodyTarget(proposal)!)).toEqual([]);
  for(const invalid of [{source:'org-optimizer-llm-diagnosis'},{source:'org-optimizer-llm-diagnosis',sessionIds:[]},{sessionIds:['not-an-actual-source']},{sessionIds:'not-an-array'},{evidence:[{sessionIds:[null]}]}]){proposal.changeJson=JSON.stringify({...change,...invalid});expect(()=>captureOrgProposalBodyTarget(proposal)).toThrow(/source/i);}
  db.prepare('UPDATE agent_sessions SET owner_user_id=NULL WHERE id=?').run(h.source.id);proposal.changeJson=JSON.stringify({...change,sessionIds:[h.source.id]});expect(()=>captureOrgProposalBodyTarget(proposal)).toThrow(/owner|source/i);
 });
 it('B18 actual signed global workflow source owner retirement before authorization cannot mint a grant',async()=>{
  const {proposal}=await one(),other=new UsersRepository().create({name:'Later foreign owner',email:'body-later-source@example.invalid'});proposal.kind='workflow-prompt-fix';proposal.changeJson=JSON.stringify({source:'org-optimizer-llm-diagnosis',rootCause:'skill',affectedSkill:'exact-body',concreteFix:'Reviewed addition',sessionIds:[h.source.id]});const actual=await h.persist({kind:proposal.kind,risk:proposal.risk,title:'Actual signed diagnosis source review',targetRef:proposal.targetRef,changeJson:proposal.changeJson});const request=await h.human.approvalRequest(actual);const file=join(h.managed,'exact-body','SKILL.md'),before=readFileSync(file),rows=db.prepare('SELECT * FROM agent_skills ORDER BY id').all();db.prepare('UPDATE agent_sessions SET owner_user_id=? WHERE id=?').run(other.id,h.source.id);await expect(authorizeOrgProposalHumanApplication(request,actual,request.body)).rejects.toMatchObject({code:'FORBIDDEN'});expect(readFileSync(file)).toEqual(before);expect(db.prepare('SELECT * FROM agent_skills ORDER BY id').all()).toEqual(rows);
 });

});
