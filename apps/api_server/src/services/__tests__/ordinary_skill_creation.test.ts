/** Actual P256/SQLite/file/second-scope controls. No provider or verifier mocks. */
import Database from 'better-sqlite3';
import {mkdirSync,readFileSync,writeFileSync,existsSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {setDb} from '../../database/db';
import {runMigrations} from '../../database/migrations';
import {AgentConfigsRepository} from '../../repositories/agent_configs_repository';
import {AgentSkillsRepository} from '../../repositories/agent_skills_repository';
import {AgentSessionsRepository} from '../../repositories/agent_sessions_repository';
import {UsersRepository} from '../../repositories/users_repository';
import {createBodyHumanFixture,type BodyHumanFixture} from '../../__tests__/helpers/body_human_fixture';
import {decodeOrgProposalBodyReview} from '../org_proposal_body_targets';
import {captureMissingSkillCreation} from '../org_proposal_missing_skill_creation';
import {bodyMaterialHash,readBodyFile} from '../org_proposal_body_rollback';
import {stripFrontmatterBlock} from '../skill_frontmatter';
import {applyMissingSkillCreation,prepareCreatedSkillProfileGrant,consumeCommittedOrdinarySkillCreateResult,ordinarySkillCreationAccessView,ordinarySkillCreationState,projectCommittedMissingSkillCreationReview} from '../org_proposal_missing_skill_writer';
import {orgProposalHumanApprovalDisplay} from '../../security/org_proposal_human_authority';
import {applyApprovedProposalAsync} from '../org_proposal_apply_service';
vi.mock('../opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,catalogGeneration:0,reloadConfig:vi.fn(async()=>true),reloadSkillsSnapshot:vi.fn(async()=>{throw new Error('No owned catalog fixture response');})}}));
let db:Database.Database,old:ReturnType<typeof setDb>,h:BodyHumanFixture;
beforeEach(async()=>{db=new Database(':memory:');db.pragma('foreign_keys = ON');runMigrations(db);old=setDb(db);h=await createBodyHumanFixture();const {opencodeClient}=await import('../opencode_engine');Object.assign(opencodeClient,{isReady:false,hasOwnedEngine:false,catalogGeneration:0});vi.mocked(opencodeClient.reloadSkillsSnapshot).mockReset().mockRejectedValue(new Error('No owned catalog fixture response'));h.registerProposalApplier('workflow-prompt-fix',applyMissingSkillCreation);});
afterEach(()=>{h.dispose();setDb(old);db.close();vi.restoreAllMocks();});
async function missing(prior:string|null='["existing-skill"]'){
 const config=new AgentConfigsRepository().insert({id:'creative-media',label:'Creative Media',icon:'camera',allowedSkillsJson:prior}),p=await h.persist({kind:'workflow-prompt-fix',risk:'high',title:'Create a missing workflow skill',targetRef:'skill:creative-media',changeJson:JSON.stringify({rootCause:'skill',diagnosis:'This workflow has no skill.',concreteFix:'Cap the render loop at 16ms and log overruns.'})});return{config,p,file:join(h.managed,'creative-media','SKILL.md')};
}
it('OC01 displayed create action is exact absence→full new text and first signed action changes no profile permission',async()=>{
 const {config,p,file}=await missing(),before=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id),display=orgProposalHumanApprovalDisplay(p,{approverUserId:h.actorId});expect(display.bodyReview).toMatchObject({contentState:'complete',action:'create-skill',implicitProfileGrant:false,targets:[{title:'creative-media',before:{body:null,storedBody:null,status:'not-created',managedFile:'absent'},after:{status:'active',managedFile:'present',body:expect.stringContaining('16ms')}}]});
 expect(existsSync(file)).toBe(false);expect(new AgentSkillsRepository().findByTitle('creative-media')).toBeNull();const result=await h.apply(p);expect(result.measurable).toBe(false);expect(result.postApplyTarget).toBeUndefined();expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id)).toEqual(before);expect(new AgentSkillsRepository().findByTitle('creative-media')!.body).toBe('Cap the render loop at 16ms and log overruns.\n');expect(readFileSync(file,'utf8')).toBe('---\nname: creative-media\ndescription: "Created by workflow-prompt-fix (missing-skill diagnosis)"\n---\n\nCap the render loop at 16ms and log overruns.\n');expect((await h.proposals.findByIdAsync(p.id))!.status).toBe('applied');
});
it('OC02 only a prepared separately signed canonical scope action grants use, preserving prior names',async()=>{
 const {config,p}=await missing();await h.apply(p);const current=(await h.proposals.findByIdAsync(p.id))!,before=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id),prepared=await prepareCreatedSkillProfileGrant(current,{id:h.actorId,role:'admin'},current.revision);expect(prepared.kind).toBe('prepared');expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id)).toEqual(before);if(prepared.kind!=='prepared')throw new Error('Actual pending grant required');expect(prepared.proposal.kind).toBe('broaden-scope');expect(prepared.proposal.status).toBe('proposed');expect(JSON.parse(prepared.proposal.changeJson!)).toEqual({agentConfigId:config.id,field:'allowedSkillsJson',add:['creative-media']});await h.apply(prepared.proposal);expect(JSON.parse(new AgentConfigsRepository().getById(config.id)!.allowedSkillsJson!)).toEqual(['existing-skill','creative-media']);
});
it('OC03 NULL unrestricted access is not coerced into an empty roster or a redundant grant',async()=>{
 const {config,p}=await missing(null);await h.apply(p);const current=(await h.proposals.findByIdAsync(p.id))!,before=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id);expect(await prepareCreatedSkillProfileGrant(current,{id:h.actorId,role:'admin'},current.revision)).toMatchObject({kind:'already-authorized'});expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id)).toEqual(before);
});
it('OC04 an existing ordinary skill resolves to body editing and never a missing-target capture',async()=>{
 const {p}=await missing('[]'),skill=new AgentSkillsRepository().create({title:'creative-media',body:'Existing',status:'active'}),existing=await h.persist({kind:'workflow-prompt-fix',risk:'high',title:'Refine the existing skill',targetRef:`skill:${skill.id}`,changeJson:p.changeJson});expect(captureMissingSkillCreation(existing)).toBeNull();expect(new AgentSkillsRepository().list()).toHaveLength(1);
});
it('OC05 untracked actual managed file is held and never adopted or overwritten as absence',async()=>{
 const {p,file}=await missing();mkdirSync(join(h.managed,'creative-media'));writeFileSync(file,'---\nname: creative-media\n---\nHUMAN FILE\n');const rows=db.prepare('SELECT * FROM agent_skills').all();expect(()=>orgProposalHumanApprovalDisplay(p,{approverUserId:h.actorId})).toThrow(/present|exists|absent|creation/i);expect(readFileSync(file,'utf8')).toContain('HUMAN FILE');expect(db.prepare('SELECT * FROM agent_skills').all()).toEqual(rows);
});
it('OC06 real global creation review cannot expose a foreign declared private source',async()=>{
 const {p}=await missing(),other=new UsersRepository().create({name:'Foreign actual source',email:'ordinary-create-foreign@example.invalid'}),source=new AgentSessionsRepository().insert({agentKind:'codex',taskId:null,ownerUserId:other.id,cwd:h.root,name:'Foreign workflow source'});p.changeJson=JSON.stringify({source:'org-optimizer-llm-diagnosis',rootCause:'skill',concreteFix:'Create this exact skill.',sessionIds:[source.id]});const actual=await h.persist({kind:p.kind,risk:p.risk,title:'Actual global source-private create',targetRef:p.targetRef,changeJson:p.changeJson});expect(actual.ownerUserId).toBeNull();expect(()=>orgProposalHumanApprovalDisplay(actual,{approverUserId:h.actorId})).toThrow(/owner|principal/i);expect(new AgentSkillsRepository().list()).toHaveLength(0);
});
it('OC07 file appearing after real signature retires creation before any target callback',async()=>{
 const {p,file}=await missing(),authority=await h.human.authority(p);mkdirSync(join(h.managed,'creative-media'));writeFileSync(file,'---\nname: creative-media\n---\nLATER HUMAN FILE\n');const call=vi.fn(applyMissingSkillCreation);h.registerProposalApplier('workflow-prompt-fix',call);await expect(applyApprovedProposalAsync({proposal:p,authority,decidedByUserId:h.actorId,finalizePostApply:async()=>null,measure:async()=>'skipped'})).rejects.toThrow();expect(call).not.toHaveBeenCalled();expect(readFileSync(file,'utf8')).toContain('LATER HUMAN FILE');expect(new AgentSkillsRepository().list()).toHaveLength(0);
});
it('OC08 actual INSERT trigger cannot smuggle a profile grant into first creation',async()=>{
 const {config,p,file}=await missing(),prior=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id);let reached=0;db.function('create_profile_hit',()=>{reached++;return 1;});db.exec(`CREATE TRIGGER creation_profile_edit AFTER INSERT ON agent_skills BEGIN SELECT create_profile_hit(); UPDATE agent_configs SET allowed_skills_json='["creative-media"]' WHERE id='creative-media'; END`);await expect(h.apply(p)).rejects.toThrow();expect(reached).toBe(1);expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(config.id)).toEqual(prior);expect(new AgentSkillsRepository().list()).toHaveLength(0);expect(existsSync(file)).toBe(false);
});
it('OC09 copied/serialized result cannot claim a committed creation origin',async()=>{
 expect(consumeCommittedOrdinarySkillCreateResult({measurable:false,beforeSnapshotJson:'{}'},{} as any)).toBeNull();const {p}=await missing();const result=await h.apply(p);expect(consumeCommittedOrdinarySkillCreateResult({...result},p)).toBeNull();expect((await h.proposals.findByIdAsync(p.id))!.status).toBe('applied');
});

it('OC10 creation decoder cannot label an existing row/file as a complete absent-target creation',async()=>{
 const {p}=await missing(),review=captureMissingSkillCreation(p)!.review;expect(decodeOrgProposalBodyReview(review)).toEqual(review);const fake=structuredClone(review) as any;fake.targets[0].before={body:'EXISTING',storedBody:'EXISTING',description:null,status:'active',managedFile:'present'};expect(decodeOrgProposalBodyReview(fake)).toBeNull();
});

it('OC11 controlled owned catalog response confirms exact ordinary receipt after durable creation, without granting profile access',async()=>{
 const {config,p,file}=await missing(),{opencodeClient}=await import('../opencode_engine');Object.assign(opencodeClient,{isReady:true,hasOwnedEngine:true,catalogGeneration:4});vi.mocked(opencodeClient.reloadSkillsSnapshot).mockImplementation(async directory=>({generation:4,directory,skills:[{name:'creative-media',location:file,content:'\nCap the render loop at 16ms and log overruns.\n',description:'Created by workflow-prompt-fix (missing-skill diagnosis)'}]}));await h.apply(p);const current=(await h.proposals.findByIdAsync(p.id))!;expect(ordinarySkillCreationState(current,{id:h.actorId,role:'admin'})).toEqual({state:'engine-catalog-confirmed'});expect(ordinarySkillCreationAccessView(current,{id:h.actorId,role:'admin'})).toMatchObject({profileId:config.id,profileLabel:'Creative Media',access:'review-available',catalog:'confirmed'});expect(opencodeClient.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);expect(JSON.parse(new AgentConfigsRepository().getById(config.id)!.allowedSkillsJson!)).toEqual(['existing-skill']);
});
it('OC12 actual catalog receipt SQL retires controlled engine generation and preserves pending creation without reapply',async()=>{
 const {p,file}=await missing(),{opencodeClient}=await import('../opencode_engine');let reached=0;let atReceipt:unknown;Object.assign(opencodeClient,{isReady:true,hasOwnedEngine:true,catalogGeneration:5});vi.mocked(opencodeClient.reloadSkillsSnapshot).mockImplementation(async directory=>{atReceipt=db.prepare('SELECT * FROM agent_skills ORDER BY id').all();return{generation:5,directory,skills:[{name:'creative-media',location:file,content:'\nCap the render loop at 16ms and log overruns.\n',description:'Created by workflow-prompt-fix (missing-skill diagnosis)'}]};});
 db.function('ordinary_catalog_retire',()=>{reached++;Object.assign(opencodeClient,{catalogGeneration:6});return 1;});db.exec(`CREATE TRIGGER ordinary_catalog_retire_trigger AFTER UPDATE OF before_snapshot_json ON agent_org_proposals WHEN NEW.id='${p.id}' AND NEW.before_snapshot_json LIKE '%engine-catalog-confirmed%' BEGIN SELECT ordinary_catalog_retire(); END`);await h.apply(p);expect(reached).toBe(1);const current=(await h.proposals.findByIdAsync(p.id))!;expect(ordinarySkillCreationState(current,{id:h.actorId,role:'admin'})).toEqual({state:'pending'});expect(db.prepare('SELECT * FROM agent_skills ORDER BY id').all()).toEqual(atReceipt);expect(stripFrontmatterBlock(readFileSync(file,'utf8'))).toBe('\nCap the render loop at 16ms and log overruns.\n');expect(opencodeClient.reloadSkillsSnapshot).toHaveBeenCalledTimes(1);expect(current.status).toBe('applied');
});

it('OC13 a fully rehashed ordinary receipt cannot redirect approved creation custody outside the managed root',async()=>{
 const {p,file}=await missing();await h.apply(p);const current=(await h.proposals.findByIdAsync(p.id))!,outer=JSON.parse(current.beforeSnapshotJson!),outside=join(h.root,'outside-created-skill.bytes');writeFileSync(outside,'KEEP OUTSIDE');const actualBytes=readFileSync(file),profiles=db.prepare('SELECT * FROM agent_configs ORDER BY id').all();outer.ordinarySkillCreationReceipt.capture.manifest.root.path=h.root;outer.ordinarySkillCreationReceipt.capture.manifest.beforeFile.path=outside;const {materialDigest:_old,...material}=outer.ordinarySkillCreationReceipt;outer.ordinarySkillCreationReceipt.materialDigest=bodyMaterialHash(material);db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=?,revision=revision+1 WHERE id=?').run(JSON.stringify(outer),p.id);const forged=(await h.proposals.findByIdAsync(p.id))!;expect(projectCommittedMissingSkillCreationReview(forged,h.actorId)).toBeNull();await expect(prepareCreatedSkillProfileGrant(forged,{id:h.actorId,role:'admin'},forged.revision)).rejects.toMatchObject({code:'CONFLICT'});expect(readFileSync(file)).toEqual(actualBytes);expect(readFileSync(outside,'utf8')).toBe('KEEP OUTSIDE');expect(db.prepare('SELECT * FROM agent_configs ORDER BY id').all()).toEqual(profiles);expect(db.prepare("SELECT * FROM agent_org_proposals WHERE kind='broaden-scope'").all()).toHaveLength(0);
});


// SQL evaluates these full row images before entering its host callback. Never
// prepare/reenter this same busy connection from inside a SQLite function.
function ordinaryTerminalRowJson(table:'agent_org_proposals'|'agent_skills',qualifier:''|'OLD'):string{
 const columns=db.pragma(`table_info(${table})`) as Array<{name:string}>;
 return `json_object(${columns.flatMap(({name})=>[`'${name.replace(/'/g,"''")}'`,`${qualifier?qualifier+'.':''}"${name.replace(/"/g,'""')}"`]).join(',')})`;
}

it('OC14 actual terminal SQL abort after exclusive creation removes only its exact own publication and rolls back target rows',async()=>{
 const {config,p,file}=await missing(),authority=await h.human.authority(p),profiles=db.prepare('SELECT * FROM agent_configs ORDER BY id').all(),skills=db.prepare('SELECT * FROM agent_skills ORDER BY id').all();
 const expected='---\nname: creative-media\ndescription: "Created by workflow-prompt-fix (missing-skill diagnosis)"\n---\n\nCap the render loop at 16ms and log overruns.\n';
 let reached=0;const observed:{published?:string;claim?:Record<string,unknown>;skill?:Record<string,unknown>}={};
 const claimJson=ordinaryTerminalRowJson('agent_org_proposals','OLD'),skillJson=ordinaryTerminalRowJson('agent_skills','');
 db.function('ordinary_terminal_abort_hit',(claim:string,skill:string)=>{reached++;observed.published=readFileSync(file,'utf8');observed.claim=JSON.parse(claim);observed.skill=JSON.parse(skill);return 1;});
 db.exec(`CREATE TRIGGER ordinary_terminal_abort BEFORE UPDATE OF status ON agent_org_proposals WHEN NEW.id='${p.id}' AND NEW.status='applied' BEGIN SELECT ordinary_terminal_abort_hit(${claimJson},(SELECT ${skillJson} FROM agent_skills WHERE title='creative-media')); SELECT RAISE(ABORT,'owned ordinary terminal abort'); END`);
 const input={proposal:p,authority,decidedByUserId:h.actorId,finalizePostApply:async()=>null,measure:async()=>('skipped' as const)};
 await expect(applyApprovedProposalAsync(input)).rejects.toMatchObject({code:'SQLITE_CONSTRAINT_TRIGGER',message:'owned ordinary terminal abort'});
 expect(reached).toBe(1);expect(observed.published).toBe(expected);expect(observed.skill).toMatchObject({title:'creative-media',body:'Cap the render loop at 16ms and log overruns.\n',status:'active'});expect(observed.claim).toMatchObject({status:'approved',decided_by_user_id:h.actorId});
 expect(existsSync(file)).toBe(false);expect(db.prepare('SELECT * FROM agent_skills ORDER BY id').all()).toEqual(skills);expect(db.prepare('SELECT * FROM agent_configs ORDER BY id').all()).toEqual(profiles);expect(JSON.parse(new AgentConfigsRepository().getById(config.id)!.allowedSkillsJson!)).toEqual(['existing-skill']);
 const failed=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id) as Record<string,unknown>;
 expect(failed).toEqual({...observed.claim,status:'failed',revision:Number(observed.claim!.revision)+1,updated_at:failed.updated_at});expect(typeof failed.updated_at).toBe('string');expect(Number.isFinite(Date.parse(String(failed.updated_at)))).toBe(true);expect(failed.before_snapshot_json).toBeNull();
 await expect(applyApprovedProposalAsync(input)).rejects.toMatchObject({code:'FORBIDDEN',message:'Exact human or isolated evaluation proposal authority is required'});expect(reached).toBe(1);expect(existsSync(file)).toBe(false);expect(db.prepare('SELECT * FROM agent_skills ORDER BY id').all()).toEqual(skills);
});

it('OC15 actual human inode replacement at terminal failure is retained with generated-byte custody and durable reconciliation',async()=>{
 const {p,file}=await missing(),authority=await h.human.authority(p),profiles=db.prepare('SELECT * FROM agent_configs ORDER BY id').all(),skills=db.prepare('SELECT * FROM agent_skills ORDER BY id').all(),replacement='---\nname: creative-media\n---\nLATER HUMAN REPLACEMENT\n';
 const expected='---\nname: creative-media\ndescription: "Created by workflow-prompt-fix (missing-skill diagnosis)"\n---\n\nCap the render loop at 16ms and log overruns.\n';
 let reached=0;const observed:{published?:string;installed?:ReturnType<typeof readBodyFile>;replacement?:ReturnType<typeof readBodyFile>;claim?:Record<string,unknown>}={};
 const claimJson=ordinaryTerminalRowJson('agent_org_proposals','OLD');
 db.function('ordinary_terminal_replace_hit',(claim:string)=>{reached++;observed.published=readFileSync(file,'utf8');observed.installed=readBodyFile(file);observed.claim=JSON.parse(claim);const ownReplacement=join(h.managed,'creative-media','human-replacement.bytes');writeFileSync(ownReplacement,replacement,{flag:'wx',mode:0o600});renameSync(ownReplacement,file);observed.replacement=readBodyFile(file);return 1;});
 db.exec(`CREATE TRIGGER ordinary_terminal_replace_abort BEFORE UPDATE OF status ON agent_org_proposals WHEN NEW.id='${p.id}' AND NEW.status='applied' BEGIN SELECT ordinary_terminal_replace_hit(${claimJson}); SELECT RAISE(ABORT,'owned ordinary replacement abort'); END`);
 const input={proposal:p,authority,decidedByUserId:h.actorId,finalizePostApply:async()=>null,measure:async()=>('skipped' as const)},outcome=await applyApprovedProposalAsync(input);
 expect(reached).toBe(1);expect(observed.published).toBe(expected);expect(observed.installed!.file).not.toBeNull();expect(observed.replacement!.file).not.toBeNull();expect(observed.replacement!.file!.ino).not.toBe(observed.installed!.file!.ino);
 expect(outcome).toEqual({kind:'reconciliation-required',reason:'Ordinary skill creation requires reconciliation; replacement and custody retained',durable:true});expect(readFileSync(file,'utf8')).toBe(replacement);expect(readBodyFile(file)).toEqual(observed.replacement);
 expect(db.prepare('SELECT * FROM agent_skills ORDER BY id').all()).toEqual(skills);expect(db.prepare('SELECT * FROM agent_configs ORDER BY id').all()).toEqual(profiles);
 const held=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id) as Record<string,unknown>;
 expect(held).toEqual({...observed.claim,status:'reconciliation-required',before_snapshot_json:held.before_snapshot_json,reconciliation_reason:'Ordinary skill creation requires reconciliation; replacement and custody retained',revision:Number(observed.claim!.revision)+1,updated_at:held.updated_at});expect(typeof held.updated_at).toBe('string');expect(Number.isFinite(Date.parse(String(held.updated_at)))).toBe(true);
 const custody=JSON.parse(String(held.before_snapshot_json)).ordinarySkillCreationReconciliation;expect(custody).toEqual({version:1,phase:'reconciliation-required',capture:expect.any(Object),claim:observed.claim,installed:observed.installed});expect(custody.installed.file.bytesBase64).toBe(Buffer.from(expected).toString('base64'));expect(custody.capture.manifest.beforeSidecar).toBeNull();expect(custody.capture.manifest.beforeFile.file).toBeNull();expect(custody.capture.manifest.fileBytesBase64).toBe(Buffer.from(expected).toString('base64'));
 await expect(applyApprovedProposalAsync(input)).rejects.toMatchObject({code:'FORBIDDEN',message:'Exact human or isolated evaluation proposal authority is required'});expect(reached).toBe(1);expect(readBodyFile(file)).toEqual(observed.replacement);expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id)).toEqual(held);
});
