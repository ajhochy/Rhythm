/** Actual P-256 + durable claim controls; no context/verifier or DB admission mocks. */
import Database from 'better-sqlite3';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {setDb} from '../../database/db';
import {runMigrations} from '../../database/migrations';
import {agentOrgProposalToJson} from '../../models/agent_org_proposal';
import {AgentSkillsRepository} from '../../repositories/agent_skills_repository';
import {AgentSessionsRepository} from '../../repositories/agent_sessions_repository';
import {UsersRepository} from '../../repositories/users_repository';
import {createBodyHumanFixture,type BodyHumanFixture} from '../../__tests__/helpers/body_human_fixture';
import * as bodyTargets from '../org_proposal_body_targets';
import {captureOrgProposalBodyTarget,orgProposalBodyTargetDigest} from '../org_proposal_body_targets';
import {applyApprovedProposalAsync,assertActiveOrgProposalBodyTarget,readActiveOrgProposalBodyAttestation} from '../org_proposal_apply_service';
import {orgProposalHumanApprovalChallenge,orgProposalHumanApprovalDisplay,authorizeOrgProposalHumanApplication,verifyOrgProposalBodyAttestation} from '../../security/org_proposal_human_authority';
vi.mock('../opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,reloadConfig:vi.fn(async()=>true)}}));
let db:Database.Database,old:ReturnType<typeof setDb>,h:BodyHumanFixture;
beforeEach(async()=>{db=new Database(':memory:');runMigrations(db);old=setDb(db);h=await createBodyHumanFixture();});
afterEach(()=>{h.dispose();setDb(old);db.close();vi.restoreAllMocks();});
async function setup(body='BEFORE',source=h.source.id){
 const skill=new AgentSkillsRepository().create({title:'authority-body',body,status:'active'}),file=join(h.managed,'authority-body','SKILL.md');
 mkdirSync(join(h.managed,'authority-body'));writeFileSync(file,`---\nname: authority-body\ndescription: Exact metadata\nsource_session: ${source}\n---\n${body}\n`);
 const p=await h.persist({kind:'refine-skill',risk:'high',title:'Exact body decision',targetRef:`skill:${skill.id}`,changeJson:JSON.stringify({skillName:skill.title,priorBody:body,revisedBody:'AFTER\n'})});
 return{skill,file,p};
}
const run=(p:any,authority:any)=>applyApprovedProposalAsync({proposal:p,authority,decidedByUserId:h.actorId,finalizePostApply:async()=>null,measure:async()=>'skipped'});
describe('exact captured body human decision',()=>{
 it('BA01 exact bytes/sidecar changes alter the actual displayed challenge',async()=>{
  const {p,file,skill}=await setup(),first=orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId});
  writeFileSync(file,readFileSync(file,'utf8')+' ');expect(orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId})).not.toEqual(first);
  const second=orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId});db.prepare('UPDATE agent_skills SET description=? WHERE id=?').run('Later sidecar',skill.id);expect(orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId})).not.toEqual(second);
 });
 it('BA02 a signed decision cannot be consumed after exact file change, before any target callback',async()=>{
  const {p,file,skill}=await setup(),authority=await h.human.authority(p),callback=vi.fn(async()=>({measurable:false}));h.registerProposalApplier('refine-skill',callback);
  writeFileSync(file,readFileSync(file,'utf8')+' ');await expect(run(p,authority)).rejects.toThrow();expect(callback).not.toHaveBeenCalled();expect(new AgentSkillsRepository().getById(skill.id)!.body).toBe('BEFORE');
 });
 it('BA03 actual postclaim handoff refuses changed target without writing its reviewed replacement',async()=>{
  expect(typeof assertActiveOrgProposalBodyTarget).toBe('function');
  const {p,file,skill}=await setup();let entered=false,refused=false;h.registerProposalApplier('refine-skill',async claimed=>{entered=true;writeFileSync(file,readFileSync(file,'utf8')+' ');const c=captureOrgProposalBodyTarget(claimed)!;try{assertActiveOrgProposalBodyTarget(claimed,orgProposalBodyTargetDigest(c));}catch(error){expect(error).not.toBeInstanceOf(TypeError);expect((error as Error).message).toMatch(/Exact body target changed after human approval/);refused=true;throw error;}return{measurable:false};});
  const authority=await h.human.authority(p);try{await run(p,authority);}catch{}expect(entered).toBe(true);expect(refused).toBe(true);expect(readFileSync(file,'utf8').endsWith(' ')).toBe(true);expect(new AgentSkillsRepository().getById(skill.id)!.body).toBe('BEFORE');
 });
 it('BA04 exact synchronous own effects do not invalidate generic post-effect authority checks',async()=>{
  const {p,file,skill}=await setup();h.registerProposalApplier('refine-skill',async claimed=>{const c=captureOrgProposalBodyTarget(claimed)!;assertActiveOrgProposalBodyTarget(claimed,orgProposalBodyTargetDigest(c));writeFileSync(file,Buffer.from(c.manifest.targets[0].after.fileBytesBase64!,'base64'));db.prepare('UPDATE agent_skills SET body=? WHERE id=?').run('AFTER\n',skill.id);return{measurable:false};});
  expect((await run(p,await h.human.authority(p))).kind).toBe('applied');expect(readFileSync(file,'utf8')).toContain('description: Exact metadata\n');expect(new AgentSkillsRepository().getById(skill.id)!.body).toBe('AFTER\n');
 });
 it('BA05 established foreign source owner has no human challenge despite global admin role',async()=>{
  const other=new UsersRepository().create({name:'Other actual owner',email:'other-body@example.invalid'}),s=new AgentSessionsRepository().insert({agentKind:'codex',taskId:null,ownerUserId:other.id,cwd:h.root,name:'Foreign source'}),{p}=await setup('BEFORE',s.id);
  expect(()=>orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId})).toThrow(/owner|principal/i);
 });
 it('BA06 source ownership retirement after signature prevents callback exposure',async()=>{
  const {p}=await setup(),authority=await h.human.authority(p),callback=vi.fn(async()=>({measurable:false}));h.registerProposalApplier('refine-skill',callback);db.prepare('UPDATE agent_sessions SET owner_user_id=NULL WHERE id=?').run(h.source.id);await expect(run(p,authority)).rejects.toThrow();expect(callback).not.toHaveBeenCalled();
 });
 it('BA07 ordinary missing-skill creation cannot use a null capture to bypass separate creation/grant review',async()=>{
  const p=await h.persist({kind:'workflow-prompt-fix',risk:'high',title:'Missing skill',targetRef:'skill:not-present',changeJson:JSON.stringify({rootCause:'skill',affectedSkill:'not-present',concreteFix:'Create reviewed skill'})});const display=orgProposalHumanApprovalDisplay(p,{approverUserId:h.actorId});expect(display.bodyReview).toMatchObject({contentState:'complete',action:'create-skill',implicitProfileGrant:false,targets:[{before:{body:null,storedBody:null,status:'not-created',managedFile:'absent'}}]});expect(display.challenge).toBeTruthy();const profiles=db.prepare('SELECT * FROM agent_configs ORDER BY id').all();p.changeJson=JSON.stringify({...JSON.parse(p.changeJson!),allowedSkillsJson:'["not-present"]'});expect(()=>orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId})).toThrow(/separate scope review/i);expect(db.prepare('SELECT * FROM agent_skills').all()).toHaveLength(0);expect(db.prepare('SELECT * FROM agent_configs ORDER BY id').all()).toEqual(profiles);
 });
 it('BA08 oversized human body cannot produce a challenge, while nonbody challenge bytes remain compatible',async()=>{
  const {p}=await setup();p.changeJson=JSON.stringify({skillName:'authority-body',priorBody:'BEFORE',revisedBody:'x'.repeat(32769)});expect(()=>orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId})).toThrow(/complete|expansion/i);
  const nonbody=await h.persist({kind:'refine-config',risk:'high',title:'Other domain',targetRef:'agent_config:inert',changeJson:'{}'}),expected=createHash('sha256').update(JSON.stringify({domain:'rhythm-org-proposal-application-v2',approverUserId:h.actorId,proposal:agentOrgProposalToJson(nonbody),conditionalToolConfirmation:false,toolSafetyReport:null})).digest('hex');expect(orgProposalHumanApprovalChallenge(nonbody,{approverUserId:h.actorId}).payloadDigest).toBe(expected);
 });
 it('BA09 displayed review and challenge use one capture despite mutation immediately after that capture',async()=>{
  expect(typeof orgProposalHumanApprovalDisplay).toBe('function');
  const {p,file}=await setup(),signedA=await h.human.approvalRequest(p),realCapture=bodyTargets.captureOrgProposalBodyTarget;let captured=0;
  const spy=vi.spyOn(bodyTargets,'captureOrgProposalBodyTarget').mockImplementationOnce(proposal=>{const a=realCapture(proposal);captured++;writeFileSync(file,readFileSync(file,'utf8')+' ');return a;});
  const display=orgProposalHumanApprovalDisplay(p,{approverUserId:h.actorId});spy.mockRestore();expect(captured).toBe(1);expect(display.bodyReview).toMatchObject({contentState:'complete',targets:[{before:{body:'BEFORE\n'}}]});expect(display.challenge.payloadDigest).toBe(signedA.body.payloadDigest);
  expect(orgProposalHumanApprovalChallenge(p,{approverUserId:h.actorId}).payloadDigest).not.toBe(display.challenge.payloadDigest);await expect(authorizeOrgProposalHumanApplication(signedA,p,signedA.body)).rejects.toThrow(/signature|displayed|changed/i);
 });

 it('BA10 actual consumed human attestation binds original captured bytes and cannot authenticate rehashed edits',async()=>{
  expect(typeof readActiveOrgProposalBodyAttestation).toBe('function');const {p}=await setup();let checked=false;
  h.registerProposalApplier('refine-skill',async claimed=>{const c=captureOrgProposalBodyTarget(claimed)!,proof=readActiveOrgProposalBodyAttestation(claimed),raw=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(claimed.id) as any;expect(verifyOrgProposalBodyAttestation(proof,c,raw)).toBe(true);const fake=structuredClone(c);fake.manifest.targets[0].before.row.body='Invented original';expect(verifyOrgProposalBodyAttestation(proof,fake,raw)).toBe(false);checked=true;return{measurable:false};});
  expect((await run(p,await h.human.authority(p))).kind).toBe('applied');expect(checked).toBe(true);
 });

});
