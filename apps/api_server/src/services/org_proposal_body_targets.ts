/** Read-only exact body capture. No authority/security-context imports or target writes. */
import type Database from 'better-sqlite3';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {load as loadYaml} from 'js-yaml';
import {env} from '../config/env';
import {getDb} from '../database/db';
import {AppError} from '../errors/app_error';
import type {AgentOrgProposal} from '../models/agent_org_proposal';
import {stripFrontmatterBlock} from './skill_frontmatter';
import {managedSkillsRoot,slugForSkillName,renderSkillMarkdown} from './rhythm_managed_skills';
import {draftConsolidatedSkillBody} from './skill_consolidation_drafter';
import {scanContextContent} from '../security/context_scanner';
import {parseStrictJson} from './strict_json';

export type BodyReviewAction='create-skill'|'refine-skill'|'consolidate-skill'|'refine-recipe'|'restore-skill-body'|'restore-consolidation'|'restore-recipe';
export type BodyReviewState={body:string|null;description:string|null;storedBody:string|null;status:string;managedFile:'present'|'absent'|'not-applicable'};
export type BodyReviewTarget={role:'skill'|'survivor'|'retired'|'recipe';title:string;before:BodyReviewState;after:BodyReviewState};
export type ExactBodyReview={kind:'exact-body-review-v1';contentState:'invalid'}|{kind:'exact-body-review-v1';contentState:'expansion-required';action:BodyReviewAction}|{kind:'exact-body-review-v1';contentState:'complete';action:BodyReviewAction;targets:BodyReviewTarget[];implicitProfileGrant:false};
export type BodyRawRow=Record<string,string|number|null>;
export type BodyDirectoryIdentity={path:string;dev:number;ino:number;uid:number;mode:number};
export type BodyFileImage={path:string;parent:BodyDirectoryIdentity|null;file:{dev:number;ino:number;uid:number;mode:number;size:number;mtimeMs:number;sha256:string;bytesBase64:string}|null};
export type BodyTargetImage={role:BodyReviewTarget['role'];table:'agent_skills'|'agent_cookbook';id:string;row:BodyRawRow;file:BodyFileImage|null};
export type OrgProposalBodyManifest={version:1;action:BodyReviewAction;intent:{kind:string;targetRef:string|null;changeJson:string|null};database:{connectionId:string;name:string;file:Omit<BodyDirectoryIdentity,'path'>|null};home:BodyDirectoryIdentity;root:BodyDirectoryIdentity|null;sources:Array<{sessionId:string;row:BodyRawRow}>;resolution:unknown;targets:Array<{before:BodyTargetImage;after:{row:BodyRawRow;fileBytesBase64:string|null}}>;measurement:{skillName:string;priorBody:string|null;revisedBody:string;description:string|null}|null};
export type OrgProposalBodyCapture={manifest:OrgProposalBodyManifest;review:ExactBodyReview};
const ids=new WeakMap<Database.Database,string>();
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(v:unknown,keys:string[]):v is Record<string,unknown>=>record(v)&&Object.keys(v).sort().join(',')===[...keys].sort().join(',');
function fail(reason:string):never{throw AppError.conflict(`Exact body review: ${reason}`);}
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export function canonicalOrgProposalBodyMaterial(value:unknown):string{
 return JSON.stringify(value,(_key,item)=>{if(item===undefined||typeof item==='number'&&!Number.isFinite(item))fail('noncanonical captured material');return record(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))):item;});
}
export function orgProposalBodyTargetDigest(capture:OrgProposalBodyCapture):string{return digest(canonicalOrgProposalBodyMaterial(capture.manifest));}
/** Only trusted provenance already captured from actual rows; global unowned targets stay unowned. */
export function orgProposalBodyTargetOwnerIds(capture:OrgProposalBodyCapture):number[]{
 const values=[...capture.manifest.sources.map(source=>source.row.owner_user_id),...capture.manifest.targets.filter(target=>target.before.table==='agent_cookbook').map(target=>target.before.row.owner_user_id)];
 return [...new Set(values.filter((value):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0))].sort((a,b)=>a-b);
}
function identity(file:string):BodyDirectoryIdentity{
 const st=lstatSync(file);if(st.isSymbolicLink()||!st.isDirectory())fail('canonical directory changed');
 return{path:realpathSync.native(file),dev:st.dev,ino:st.ino,uid:st.uid,mode:st.mode};
}
function rootImage():BodyDirectoryIdentity{
 const root=path.resolve(managedSkillsRoot());let current=path.parse(root).root;
 for(const segment of root.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,segment);identity(current);}
 const found=identity(root);if(found.path!==root)fail('managed root alias is unsupported');return found;
}
function fileImage(root:BodyDirectoryIdentity,name:string):BodyFileImage{
 const slug=slugForSkillName(name),parent=path.join(root.path,slug),file=path.join(parent,'SKILL.md');
 let dir:BodyDirectoryIdentity|null=null;try{dir=identity(parent);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 if(!dir)return{path:file,parent:null,file:null};
 let st;try{st=lstatSync(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return{path:file,parent:dir,file:null};throw error;}
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>192000)fail('exact ordinary managed file required');
 const bytes=readFileSync(file);if(bytes.length!==st.size||!Buffer.from(bytes.toString('utf8')).equals(bytes))fail('exact UTF8 file required');
 const after=lstatSync(file);if(after.dev!==st.dev||after.ino!==st.ino||after.size!==st.size||after.mtimeMs!==st.mtimeMs)fail('file changed while reading');
 return{path:file,parent:dir,file:{dev:st.dev,ino:st.ino,uid:st.uid,mode:st.mode,size:st.size,mtimeMs:st.mtimeMs,sha256:digest(bytes),bytesBase64:bytes.toString('base64')}};
}
function raw(db:Database.Database,table:'agent_skills'|'agent_cookbook',id:string):BodyRawRow{
 const row=db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as BodyRawRow|undefined;if(!row)fail('target vanished');return row;
}
function description(file:BodyFileImage|null,row:BodyRawRow):string|null{
 if(file?.file){const text=Buffer.from(file.file.bytesBase64,'base64').toString('utf8'),header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);if(!header)fail('existing skill header required');const meta=loadYaml(header[1]);if(!record(meta))fail('existing skill header required');if(meta.description!==undefined&&typeof meta.description!=='string')fail('plain-text description required');return typeof meta.description==='string'?meta.description:null;}
 return typeof row.description==='string'?row.description:null;
}
function sourceImage(db:Database.Database,file:BodyFileImage|null,sources:OrgProposalBodyManifest['sources']):void{
 if(!file?.file)return;const text=Buffer.from(file.file.bytesBase64,'base64').toString('utf8'),header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);const meta=header?loadYaml(header[1]):null;
 if(!record(meta)||meta.source_session===undefined)return;
 if(typeof meta.source_session!=='string'||!meta.source_session.trim())fail('trusted source session is malformed');
 const row=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(meta.source_session) as BodyRawRow|undefined;
 if(!row||!Number.isSafeInteger(row.owner_user_id)||Number(row.owner_user_id)<=0)fail('source owner is unavailable');
 if(!sources.some(source=>source.sessionId===meta.source_session))sources.push({sessionId:meta.source_session,row});
}
/** Actual declared workflow evidence only. Local/SDK aliases must identify one
 * durable row, with a known positive owner; no input owner claim is trusted.
 * Exported for the separate ordinary missing-skill capture, never authority. */
export function captureDeclaredWorkflowBodySources(db:Database.Database,proposal:Pick<AgentOrgProposal,'kind'>,change:Record<string,unknown>,sources:OrgProposalBodyManifest['sources']):void{
 if(proposal.kind!=='workflow-prompt-fix')return;const ids=new Set<string>();
 const add=(value:unknown)=>{if(!Array.isArray(value)||value.length>128)fail('bounded declared source IDs required');for(const id of value){if(typeof id!=='string'||!id.trim()||id!==id.trim()||id.length>300)fail('exact declared source ID required');ids.add(id);if(ids.size>128)fail('bounded declared source IDs required');}};
 if(Object.hasOwn(change,'sessionIds'))add(change.sessionIds);
 if(Array.isArray(change.evidence)){if(change.evidence.length>128)fail('bounded declared source evidence required');for(const item of change.evidence)if(record(item)&&Object.hasOwn(item,'sessionIds'))add(item.sessionIds);}
 else if(change.source==='org-optimizer-llm-diagnosis'&&Object.hasOwn(change,'evidence'))fail('declared diagnosis source evidence is malformed');
 if(change.source==='org-optimizer-llm-diagnosis'&&ids.size===0)fail('known diagnosis requires actual nonempty source sessions');
 for(const id of [...ids].sort()){
  const matches=db.prepare('SELECT * FROM agent_sessions WHERE id=? OR sdk_session_id=? ORDER BY id').all(id,id) as BodyRawRow[];
  if(matches.length!==1)fail(matches.length===0?'declared source is unavailable':'ambiguous declared source session identity');const row=matches[0];if(typeof row.id!=='string'||!Number.isSafeInteger(row.owner_user_id)||Number(row.owner_user_id)<=0)fail('declared source owner is unavailable');
  if(!sources.some(source=>source.sessionId===row.id))sources.push({sessionId:row.id,row});
 }
}

function body(image:BodyFileImage|null):string|null{return image?.file?stripFrontmatterBlock(Buffer.from(image.file.bytesBase64,'base64').toString('utf8')):null;}
function render(row:BodyRawRow,prior:BodyFileImage,revised:string):string{
 if(revised.length>128000)fail('bounded revised body required');let bytes:string;
 if(prior.file){const text=Buffer.from(prior.file.bytesBase64,'base64').toString('utf8'),oldBody=stripFrontmatterBlock(text);if(oldBody===text)fail('existing skill header required');bytes=text.slice(0,text.length-oldBody.length)+revised;}
 else bytes=renderSkillMarkdown({name:String(row.title),description:typeof row.description==='string'?row.description:undefined,body:revised});
 if(scanContextContent(bytes,'exact reviewed skill file').blocked)throw AppError.badRequest('Unsafe exact skill body or header blocked');
 return Buffer.from(bytes).toString('base64');
}
function resolveSkill(db:Database.Database,p:AgentOrgProposal,change:Record<string,unknown>):{row:BodyRawRow;witness:unknown}|null{
 const all=db.prepare('SELECT * FROM agent_skills ORDER BY id').all() as BodyRawRow[];
 const byId=(id:unknown)=>typeof id==='string'?all.find(row=>row.id===id):undefined;
 let chosen=p.targetRef?.startsWith('skill:')?byId(p.targetRef.slice(6)):undefined;
 const named=change.skillId??change.affectedSkill??change.skillName;
 if(!chosen&&typeof named==='string'){const matches=all.filter(row=>row.id===named||row.title===named);if(matches.length>1)fail('ambiguous exact skill target');chosen=matches[0];}
 let profile:BodyRawRow|undefined;
 if(!chosen){const prose=[change.diagnosis,change.concreteFix,p.rationale].filter(value=>typeof value==='string').join('\n'),mentioned=all.filter(row=>typeof row.title==='string'&&prose.includes(row.title));if(mentioned.length===1)chosen=mentioned[0];}
 if(!chosen){const name=p.targetRef?.startsWith('skill:')?p.targetRef.slice(6):p.targetRef?.startsWith('profile:')?p.targetRef.slice(8):(change.affectedSkill??change.skillName??change.skillId);
  if(typeof name==='string')profile=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(name) as BodyRawRow|undefined;
  if(profile){let allowed:unknown;try{allowed=JSON.parse(String(profile.allowed_skills_json??'null'));}catch{allowed=null;}if(Array.isArray(allowed)){const bare=(name:string)=>name.slice(name.lastIndexOf(':')+1),matches=all.filter(row=>typeof row.title==='string'&&allowed.some(value=>typeof value==='string'&&bare(value)===bare(String(row.title))));if(matches.length===1)chosen=matches[0];}}
 }
 if(!chosen)return null;
 if(all.filter(row=>typeof row.title==='string'&&slugForSkillName(row.title).toLocaleLowerCase('en-US')===slugForSkillName(String(chosen!.title)).toLocaleLowerCase('en-US')).length!==1)fail('ambiguous managed skill path');
 return{row:chosen,witness:{catalog:all.map(row=>({id:row.id,title:row.title})),profile:profile??null}};
}
function afterState(image:BodyTargetImage,after:OrgProposalBodyManifest['targets'][number]['after']):BodyReviewState{
 const text=after.fileBytesBase64===null?null:Buffer.from(after.fileBytesBase64,'base64').toString('utf8');
 let desc=typeof after.row.description==='string'?after.row.description:null;
 if(text!==null){const header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text),meta=header?loadYaml(header[1]):null;if(!record(meta)||meta.description!==undefined&&typeof meta.description!=='string')fail('plain-text resulting description required');desc=typeof meta.description==='string'?meta.description:null;}
 return{body:image.table==='agent_cookbook'?String(after.row.steps_json):text===null?null:stripFrontmatterBlock(text),description:image.table==='agent_cookbook'?null:desc,storedBody:image.table==='agent_cookbook'?String(after.row.steps_json):typeof after.row.body==='string'?after.row.body:null,status:image.table==='agent_cookbook'?'not-applicable':String(after.row.status),managedFile:image.table==='agent_cookbook'?'not-applicable':after.fileBytesBase64===null?'absent':'present'};
}
function state(image:BodyTargetImage):BodyReviewState{return{body:image.table==='agent_cookbook'?String(image.row.steps_json):body(image.file),description:image.table==='agent_cookbook'?null:description(image.file,image.row),storedBody:image.table==='agent_cookbook'?String(image.row.steps_json):typeof image.row.body==='string'?image.row.body:null,status:image.table==='agent_cookbook'?'not-applicable':String(image.row.status),managedFile:image.table==='agent_cookbook'?'not-applicable':image.file?.file?'present':'absent'};}
function project(manifest:OrgProposalBodyManifest):ExactBodyReview{
 const targets=manifest.targets.map(({before,after})=>({role:before.role,title:String(before.row.title),before:state(before),after:afterState(before,after)}));
 const review={kind:'exact-body-review-v1' as const,contentState:'complete' as const,action:manifest.action,targets,implicitProfileGrant:false as const};
 if(targets.some(target=>target.title.length>200||[target.before,target.after].some(value=>(value.description?.length??0)>1000||(value.body?.length??0)>32768||(value.storedBody?.length??0)>32768))||Buffer.byteLength(JSON.stringify(review))>96000)return{kind:'exact-body-review-v1',contentState:'expansion-required',action:manifest.action};
 return decodeOrgProposalBodyReview(review)??{kind:'exact-body-review-v1',contentState:'invalid'};
}
/** Synchronous actual source capture. Non-body/generated domains return null. */
export function captureOrgProposalBodyTarget(proposal:AgentOrgProposal):OrgProposalBodyCapture|null{
 if(!['refine-skill','workflow-prompt-fix','consolidate-skill','refine-recipe'].includes(proposal.kind))return null;
 const parsed:unknown=parseStrictJson(proposal.changeJson??'','body review intent');if(!record(parsed))fail('closed body intent required');if(Object.hasOwn(parsed,'generatedSkillReview'))return null;
 if(env.dbClient!=='sqlite')throw new AppError(503,'BODY_REVIEW_UNAVAILABLE','Exact local body reviews require SQLite');
 const db=getDb();let connectionId=ids.get(db);if(!connectionId){connectionId=randomUUID();ids.set(db,connectionId);}
 let dbFile:OrgProposalBodyManifest['database']['file']=null;if(db.name!==':memory:'){const st=lstatSync(db.name);if(!st.isFile()||st.isSymbolicLink())fail('actual database identity unavailable');dbFile={dev:st.dev,ino:st.ino,uid:st.uid,mode:st.mode};}
 const action:BodyReviewAction=proposal.kind==='workflow-prompt-fix'?'refine-skill':proposal.kind as BodyReviewAction;
 const manifest:OrgProposalBodyManifest={version:1,action,intent:{kind:proposal.kind,targetRef:proposal.targetRef,changeJson:proposal.changeJson},database:{connectionId,name:db.name,file:dbFile},home:identity(homedir()),root:null,sources:[],resolution:null,targets:[],measurement:null};
 captureDeclaredWorkflowBodySources(db,proposal,parsed,manifest.sources);
 if(proposal.kind==='refine-recipe'){
  if(!exact(parsed,['recipeId','priorStepsJson','revisedStepsJson'])||typeof parsed.recipeId!=='string'||proposal.targetRef!==`recipe:${parsed.recipeId}`||typeof parsed.priorStepsJson!=='string'||typeof parsed.revisedStepsJson!=='string')fail('exact recipe fields required');
  const row=raw(db,'agent_cookbook',parsed.recipeId);if(row.owner_user_id!==null&&(!Number.isSafeInteger(row.owner_user_id)||Number(row.owner_user_id)<=0))fail('recipe owner is unavailable');if(row.definition_json!==null||row.steps_json!==parsed.priorStepsJson)fail('recipe target changed');
  for(const text of [parsed.priorStepsJson,parsed.revisedStepsJson]){if(text.length>128000)fail('bounded recipe steps required');const steps=parseStrictJson(text,'recipe review steps');if(!Array.isArray(steps)||steps.length>64)fail('bounded recipe steps required');}
  if(scanContextContent(parsed.revisedStepsJson,'reviewed recipe steps').blocked)throw AppError.badRequest('Unsafe recipe steps blocked');
  manifest.targets.push({before:{role:'recipe',table:'agent_cookbook',id:parsed.recipeId,row,file:null},after:{row:{...row,steps_json:parsed.revisedStepsJson},fileBytesBase64:null}});
 }else{
  const root=rootImage();manifest.root=root;
  const add=(row:BodyRawRow,role:BodyReviewTarget['role'],revised:string|null)=>{
   const file=fileImage(root,String(row.title));sourceImage(db,file,manifest.sources);
   manifest.targets.push({before:{role,table:'agent_skills',id:String(row.id),row,file},after:{row:{...row,...(revised===null?{status:'retired'}:{body:revised})},fileBytesBase64:revised===null?null:render(row,file,revised)}});
  };
  if(proposal.kind==='consolidate-skill'){
   let a:BodyRawRow,b:BodyRawRow,revised:string;
   if(typeof parsed.survivorSkillId==='string'&&typeof parsed.retiredSkillId==='string'){
    if(!exact(parsed,['survivorSkillId','retiredSkillId','priorSurvivorBody','priorRetiredBody','revisedBody'])||typeof parsed.revisedBody!=='string')fail('exact consolidation fields required');a=raw(db,'agent_skills',parsed.survivorSkillId);b=raw(db,'agent_skills',parsed.retiredSkillId);if(a.body!==parsed.priorSurvivorBody||b.body!==parsed.priorRetiredBody)fail('consolidation sources changed');revised=parsed.revisedBody;
   }else{
    if(!exact(parsed,['skillIdA','skillIdB','titleA','titleB','similarity'])||typeof parsed.skillIdA!=='string'||typeof parsed.skillIdB!=='string'||typeof parsed.similarity!=='number'||!Number.isFinite(parsed.similarity)||parsed.similarity<0||parsed.similarity>1)fail('exact legacy pair required');a=raw(db,'agent_skills',parsed.skillIdA);b=raw(db,'agent_skills',parsed.skillIdB);if(a.title!==parsed.titleA||b.title!==parsed.titleB)fail('legacy pair titles changed');revised=draftConsolidatedSkillBody({title:String(a.title),body:typeof a.body==='string'?a.body:null},{title:String(b.title),body:typeof b.body==='string'?b.body:null});
   }
   if(![`skill:${a.id}`,`skill:${a.id}:skill:${b.id}`].includes(proposal.targetRef??''))fail('consolidation target reference differs');if(a.id===b.id||slugForSkillName(String(a.title)).toLocaleLowerCase('en-US')===slugForSkillName(String(b.title)).toLocaleLowerCase('en-US')||a.status==='retired'||b.status==='retired')fail('two distinct live targets required');
   const catalog=db.prepare('SELECT id,title FROM agent_skills ORDER BY id').all() as Array<{id:string;title:string}>;
   for(const selected of [a,b])if(catalog.filter(row=>slugForSkillName(row.title).toLocaleLowerCase('en-US')===slugForSkillName(String(selected.title)).toLocaleLowerCase('en-US')).length!==1)fail('ambiguous managed skill path');
   manifest.resolution={catalog};
   if(!revised.trim())fail('nonempty revised body required');add(a,'survivor',revised);add(b,'retired',null);manifest.measurement={skillName:String(a.title),priorBody:body(manifest.targets[0].before.file)?.trim()??(typeof a.body==='string'?a.body:null),revisedBody:revised,description:typeof a.description==='string'?a.description:null};
  }else{
   const selected=resolveSkill(db,proposal,parsed);if(!selected){if(proposal.kind==='workflow-prompt-fix'&&parsed.rootCause==='skill')return null;fail('could not resolve exact live skill');}
   const row=selected.row;manifest.resolution=selected.witness;const file=fileImage(root,String(row.title));
   let revised:string;
   if(proposal.kind==='refine-skill'){if(typeof parsed.priorBody!=='string'||typeof parsed.revisedBody!=='string'||(body(file)?.trim()??row.body??'')!==parsed.priorBody)fail('target content changed after proposal submission');revised=parsed.revisedBody;}
   else{if(typeof parsed.concreteFix!=='string'||!parsed.concreteFix.trim())fail('concreteFix required');const prior=typeof row.body==='string'?row.body:'',fix=parsed.concreteFix.trim(),base=prior.trimEnd();revised=prior.includes(fix)?prior:base?`${base}\n\n${fix}\n`:`${fix}\n`;}
   if(!revised.trim())fail('nonempty revised body required');add(row,'skill',revised);manifest.measurement={skillName:String(row.title),priorBody:body(file)?.trim()??(typeof row.body==='string'?row.body:null),revisedBody:revised,description:description(file,row)};
  }
 }
 if(getDb()!==db||env.dbClient!=='sqlite')fail('database context changed during capture');manifest.sources.sort((a,b)=>a.sessionId.localeCompare(b.sessionId));return{manifest,review:project(manifest)};
}
/** Exact-key runtime public DTO decoder; no private custody accepts a client flag. */
export function decodeOrgProposalBodyReview(value:unknown):ExactBodyReview|null{
 if(!record(value)||value.kind!=='exact-body-review-v1')return null;
 if(value.contentState==='invalid')return exact(value,['kind','contentState'])?{kind:'exact-body-review-v1',contentState:'invalid'}:null;
 const actions=['create-skill','refine-skill','consolidate-skill','refine-recipe','restore-skill-body','restore-consolidation','restore-recipe'];if(typeof value.action!=='string'||!actions.includes(value.action))return null;
 if(value.contentState==='expansion-required')return exact(value,['kind','contentState','action'])?{kind:'exact-body-review-v1',contentState:'expansion-required',action:value.action as BodyReviewAction}:null;
 if(!exact(value,['kind','contentState','action','targets','implicitProfileGrant'])||value.contentState!=='complete'||value.implicitProfileGrant!==false||!Array.isArray(value.targets)||Buffer.byteLength(JSON.stringify(value))>96000)return null;
 const roles=value.action==='consolidate-skill'||value.action==='restore-consolidation'?['survivor','retired']:value.action==='refine-recipe'||value.action==='restore-recipe'?['recipe']:['skill'];
 if(value.targets.length!==roles.length)return null;
 for(let i=0;i<roles.length;i++){const target=value.targets[i];if(!exact(target,['role','title','before','after'])||target.role!==roles[i]||typeof target.title!=='string'||!target.title.trim()||target.title.length>200)return null;
  for(const phase of [target.before,target.after]){if(!exact(phase,['body','description','storedBody','status','managedFile'])||typeof phase.status!=='string'||!phase.status||phase.status.length>64||![phase.body,phase.storedBody].every(v=>v===null||typeof v==='string'&&v.length<=32768)||!(phase.description===null||typeof phase.description==='string'&&phase.description.length<=1000)||typeof phase.managedFile!=='string'||!['present','absent','not-applicable'].includes(phase.managedFile))return null;
   if(target.role==='recipe'?phase.managedFile!=='not-applicable':phase.managedFile==='not-applicable')return null;if(phase.managedFile==='absent'&&phase.body!==null)return null;if(phase.managedFile==='present'&&typeof phase.body!=='string')return null;
  }
 }
 if(value.action==='create-skill'){const target=value.targets[0];if(target.before.body!==null||target.before.storedBody!==null||target.before.description!==null||target.before.status!=='not-created'||target.before.managedFile!=='absent'||target.after.status!=='active'||target.after.managedFile!=='present'||typeof target.after.body!=='string'||!target.after.body.trim()||typeof target.after.storedBody!=='string'||!target.after.storedBody.trim()||typeof target.after.description!=='string')return null;}
 if(value.targets.length===2&&value.targets[0].title===value.targets[1].title)return null;return JSON.parse(JSON.stringify(value)) as ExactBodyReview;
}
