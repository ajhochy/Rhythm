/** Read-only body receipt/custody adapter. Nothing here grants target writes. */
import type Database from 'better-sqlite3';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {load as loadYaml} from 'js-yaml';
import {verifyOrgProposalBodyAttestation,type OrgProposalBodyDecisionAttestation} from '../security/org_proposal_human_authority';
import {scanContextContent} from '../security/context_scanner';
import {env} from '../config/env';
import {getDb} from '../database/db';
import {AppError} from '../errors/app_error';
import {agentOrgProposalFromJson,agentOrgProposalToJson,type AgentOrgProposal} from '../models/agent_org_proposal';
import {managedSkillsRoot,renderSkillMarkdown,slugForSkillName} from './rhythm_managed_skills';
import {stripFrontmatterBlock} from './skill_frontmatter';
import {parseStrictJson} from './strict_json';
import {canonicalOrgProposalBodyMaterial,captureDeclaredWorkflowBodySources,decodeOrgProposalBodyReview,orgProposalBodyTargetDigest,type BodyDirectoryIdentity,type BodyFileImage,type BodyRawRow,type BodyReviewState,type BodyTargetImage,type ExactBodyReview,type OrgProposalBodyCapture,type OrgProposalBodyManifest} from './org_proposal_body_targets';
export type BodyRestoredTarget={role:BodyTargetImage['role'];table:BodyTargetImage['table'];id:string;row:BodyRawRow;fileBytesBase64:string|null};
export type OrgProposalBodyReceipt={version:1;domain:'org-proposal-body-receipt-v1';phase:'committed';proposal:{id:string;kind:string;targetRef:string|null;changeJson:string|null};approvedClaim:BodyRawRow;attestation:OrgProposalBodyDecisionAttestation;capture:OrgProposalBodyCapture;appliedTargets:BodyTargetImage[];restoreTargets:BodyRestoredTarget[];materialDigest:string};
export type OrgProposalBodyRollbackCapture={version:1;adapter:'body-v1';rawProposal:BodyRawRow;receipt:OrgProposalBodyReceipt;manifest:OrgProposalBodyManifest;review:ExactBodyReview;expectedTargets:BodyTargetImage[];restoredTargets:BodyRestoredTarget[];ownerUserIds:number[]};
const connections=new WeakMap<Database.Database,string>();
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
function fail(message:string):never{throw AppError.conflict(`Exact body custody: ${message}`);}
export const bodyMaterialEqual=(a:unknown,b:unknown)=>canonicalOrgProposalBodyMaterial(a)===canonicalOrgProposalBodyMaterial(b);
export const bodyMaterialHash=(value:unknown)=>createHash('sha256').update(canonicalOrgProposalBodyMaterial(value)).digest('hex');
function directory(name:string):BodyDirectoryIdentity{const st=lstatSync(name);if(!st.isDirectory()||st.isSymbolicLink()||realpathSync.native(name)!==name)fail('canonical directory changed');return{path:name,dev:st.dev,ino:st.ino,uid:st.uid,mode:st.mode};}
function root():BodyDirectoryIdentity{const name=path.resolve(managedSkillsRoot());let at=path.parse(name).root;for(const item of name.slice(at.length).split(path.sep).filter(Boolean)){at=path.join(at,item);directory(at);}return directory(name);}
export function readBodyFile(name:string):BodyFileImage{
 const parentName=path.dirname(name);let parent:BodyDirectoryIdentity|null=null;try{parent=directory(parentName);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 if(!parent)return{path:name,parent:null,file:null};
 let st;try{st=lstatSync(name);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return{path:name,parent,file:null};throw error;}
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>192000)fail('ordinary bounded single-link file required');
 const bytes=readFileSync(name),again=lstatSync(name);if(bytes.length!==st.size||!Buffer.from(bytes.toString('utf8')).equals(bytes)||st.dev!==again.dev||st.ino!==again.ino||st.size!==again.size||st.mtimeMs!==again.mtimeMs)fail('exact file changed while reading');
 return{path:name,parent,file:{dev:st.dev,ino:st.ino,uid:st.uid,mode:st.mode,size:st.size,mtimeMs:st.mtimeMs,sha256:createHash('sha256').update(bytes).digest('hex'),bytesBase64:bytes.toString('base64')}};
}
export function readBodyTargets(manifest:OrgProposalBodyManifest):BodyTargetImage[]{
 const db=getDb(),currentRoot=manifest.root?root():null;
 return manifest.targets.map(({before})=>{if(!['agent_skills','agent_cookbook'].includes(before.table))fail('closed target table required');const row=db.prepare(`SELECT * FROM ${before.table} WHERE id=?`).get(before.id) as BodyRawRow|undefined;if(!row)fail('target vanished');if(before.table==='agent_skills'&&(db.prepare('SELECT title FROM agent_skills').all() as Array<{title:string}>).filter(item=>slugForSkillName(item.title).toLocaleLowerCase('en-US')===slugForSkillName(String(row.title)).toLocaleLowerCase('en-US')).length!==1)fail('ambiguous current managed path');return{role:before.role,table:before.table,id:before.id,row,file:before.table==='agent_skills'?readBodyFile(path.join(currentRoot!.path,slugForSkillName(String(row.title)),'SKILL.md')):null};});
}
/** Actual connection/root/source/catalog binding, independently fresh each time.
 * Target rows/files are compared separately to the expected intermediate state. */
export function bodyEnvironment(manifest:OrgProposalBodyManifest):unknown{
 if(env.dbClient!=='sqlite')throw new AppError(503,'BODY_WRITER_UNAVAILABLE','Exact body target writes require SQLite');
 const db=getDb();let id=connections.get(db);if(!id){id=randomUUID();connections.set(db,id);}
 let file:unknown=null;if(db.name!==':memory:'){const st=lstatSync(db.name);if(!st.isFile()||st.isSymbolicLink())fail('database custody unavailable');file={dev:st.dev,ino:st.ino,uid:st.uid,mode:st.mode};}
 const sources=manifest.sources.map(source=>{const row=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(source.sessionId) as BodyRawRow|undefined;if(!row||!Number.isSafeInteger(row.owner_user_id)||Number(row.owner_user_id)<=0)fail('source owner unavailable');return{sessionId:source.sessionId,row};});
 const resolution=record(manifest.resolution)?{catalog:db.prepare('SELECT id,title FROM agent_skills ORDER BY id').all(),...('profile' in manifest.resolution?{profile:record(manifest.resolution.profile)?db.prepare('SELECT * FROM agent_configs WHERE id=?').get(manifest.resolution.profile.id)??null:null}:{})}:null;
 return{database:{connectionId:id,name:db.name,file},home:directory(homedir()),root:manifest.root?root():null,sources,resolution};
}
function fileBytes(file:BodyFileImage|null):string|null{return file?.file?.bytesBase64??null;}
function bytes(value:string):Buffer{const b=Buffer.from(value,'base64');if(b.toString('base64')!==value||b.length>192000||!Buffer.from(b.toString('utf8')).equals(b))fail('exact receipt UTF8 bytes required');return b;}
function state(row:BodyRawRow,file:string|null,recipe:boolean):BodyReviewState{
 if(recipe)return{body:String(row.steps_json),storedBody:String(row.steps_json),description:null,status:'not-applicable',managedFile:'not-applicable'};
 const text=file===null?null:bytes(file).toString('utf8'),header=text===null?null:/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text),meta=header?loadYaml(header[1]):null;
 if(text!==null&&(!record(meta)||meta.description!==undefined&&typeof meta.description!=='string'))fail('exact plain description required');
 return{body:text===null?null:stripFrontmatterBlock(text),storedBody:typeof row.body==='string'?row.body:null,description:text===null?(typeof row.description==='string'?row.description:null):(typeof (meta as Record<string,unknown>).description==='string'?(meta as Record<string,string>).description:null),status:String(row.status),managedFile:text===null?'absent':'present'};
}
function reviewMaterial(manifest:OrgProposalBodyManifest):ExactBodyReview{
 const targets=manifest.targets.map(({before,after})=>({role:before.role,title:String(before.row.title),before:state(before.row,fileBytes(before.file),before.table==='agent_cookbook'),after:state(after.row,after.fileBytesBase64,before.table==='agent_cookbook')}));
 const full={kind:'exact-body-review-v1' as const,contentState:'complete' as const,action:manifest.action,targets,implicitProfileGrant:false as const};return decodeOrgProposalBodyReview(full)??{kind:'exact-body-review-v1',contentState:'expansion-required',action:manifest.action};
}

export function bodyRestoreTargets(capture:OrgProposalBodyCapture):BodyRestoredTarget[]{
 return capture.manifest.targets.map(({before})=>({role:before.role,table:before.table,id:before.id,row:{...before.row},fileBytesBase64:before.table==='agent_cookbook'?null:fileBytes(before.file)??Buffer.from(renderSkillMarkdown({name:String(before.row.title),description:typeof before.row.description==='string'?before.row.description:undefined,body:typeof before.row.body==='string'?before.row.body:''})).toString('base64')}));
}
function rawProposalModel(raw:BodyRawRow):AgentOrgProposal{return agentOrgProposalFromJson(Object.fromEntries(Object.entries(raw).map(([k,v])=>[k.replace(/_([a-z])/g,(_m,c:string)=>c.toUpperCase()),v])));}
export function readBodyProposal(proposal:AgentOrgProposal):BodyRawRow{
 if(env.dbClient!=='sqlite')fail('local SQLite proposal required');const raw=getDb().prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id) as BodyRawRow|undefined;if(!raw||!bodyMaterialEqual(agentOrgProposalToJson(rawProposalModel(raw)),agentOrgProposalToJson(proposal)))fail('actual proposal changed');return raw;
}
/** Canonical receipt digest is integrity, not an original-human proof or grant. */
export function makeBodyReceipt(proposal:AgentOrgProposal,approvedClaim:BodyRawRow,capture:OrgProposalBodyCapture,appliedTargets:BodyTargetImage[],attestation:OrgProposalBodyDecisionAttestation):OrgProposalBodyReceipt{
 const material={version:1 as const,domain:'org-proposal-body-receipt-v1' as const,phase:'committed' as const,proposal:{id:proposal.id,kind:proposal.kind,targetRef:proposal.targetRef,changeJson:proposal.changeJson},approvedClaim,attestation,capture,appliedTargets,restoreTargets:bodyRestoreTargets(capture)};return{...material,materialDigest:bodyMaterialHash(material)};
}
function receipt(proposal:AgentOrgProposal):OrgProposalBodyReceipt|null{
 try{
  if(!proposal.beforeSnapshotJson||proposal.beforeSnapshotJson.length>2000000)return null;
  const snapshot=parseStrictJson(proposal.beforeSnapshotJson,'body receipt snapshot');if(!record(snapshot)||!record(snapshot.bodyReceipt))return null;const value=snapshot.bodyReceipt as unknown as OrgProposalBodyReceipt;
  if(!bodyMaterialEqual(Object.keys(value).sort(),['version','domain','phase','proposal','approvedClaim','attestation','capture','appliedTargets','restoreTargets','materialDigest'].sort())||value.version!==1||value.domain!=='org-proposal-body-receipt-v1'||value.phase!=='committed'||!record(value.approvedClaim)||!record(value.capture)||!record(value.capture.manifest))return null;
  const {materialDigest,...material}=value;if(typeof materialDigest!=='string'||bodyMaterialHash(material)!==materialDigest)return null;
  if(!bodyMaterialEqual(value.proposal,{id:proposal.id,kind:proposal.kind,targetRef:proposal.targetRef,changeJson:proposal.changeJson})||value.approvedClaim.id!==proposal.id||value.approvedClaim.kind!==proposal.kind||value.approvedClaim.target_ref!==proposal.targetRef||value.approvedClaim.change_json!==proposal.changeJson||value.approvedClaim.status!=='approved'||!Number.isSafeInteger(value.approvedClaim.revision)||Number(value.approvedClaim.revision)>=Number(proposal.revision)||value.approvedClaim.decided_by_user_id!==proposal.decidedByUserId)return null;
  if(!verifyOrgProposalBodyAttestation(value.attestation,value.capture,value.approvedClaim))return null;
  const decisionFields=(model:Record<string,unknown>)=>Object.fromEntries(Object.entries(model).filter(([key])=>!['status','beforeSnapshotJson','baselineScore','postScore','measureReason','outcomeStatus','revision','updatedAt','decidedByUserId','reconciliationReason'].includes(key)));
  if(!bodyMaterialEqual(decisionFields(agentOrgProposalToJson(proposal)),decisionFields(value.attestation.reviewedProposal)))return null;
  const manifest=value.capture.manifest;if(manifest.version!==1||!bodyMaterialEqual(manifest.intent,{kind:proposal.kind,targetRef:proposal.targetRef,changeJson:proposal.changeJson})||!['refine-skill','consolidate-skill','refine-recipe'].includes(manifest.action)||!Array.isArray(manifest.targets)||manifest.targets.length!==(manifest.action==='consolidate-skill'?2:1)||!Array.isArray(value.appliedTargets)||value.appliedTargets.length!==manifest.targets.length||!Array.isArray(manifest.sources))return null;
  const exactKeys=(object:unknown,keys:string[])=>record(object)&&bodyMaterialEqual(Object.keys(object).sort(),[...keys].sort());
  const row=(object:unknown,table:'agent_skills'|'agent_cookbook'|'agent_org_proposals')=>record(object)&&Object.values(object).every(item=>item===null||typeof item==='string'||typeof item==='number'&&Number.isFinite(item))&&bodyMaterialEqual(Object.keys(object).sort(),(getDb().pragma(`table_info(${table})`) as Array<{name:string}>).map(column=>column.name).sort());
  const dir=(item:unknown):boolean=>record(item)&&exactKeys(item,['path','dev','ino','uid','mode'])&&typeof item.path==='string'&&path.isAbsolute(item.path)&&path.resolve(item.path)===item.path&&['dev','ino','uid','mode'].every(key=>typeof item[key]==='number'&&Number.isSafeInteger(item[key])&&Number(item[key])>=0);
  if(!exactKeys(value.capture,['manifest','review'])||!exactKeys(manifest,['version','action','intent','database','home','root','sources','resolution','targets','measurement'])||!row(value.approvedClaim,'agent_org_proposals')||!dir(manifest.home)||(manifest.root!==null&&!dir(manifest.root)))return null;
  if(manifest.action!==(proposal.kind==='workflow-prompt-fix'?'refine-skill':proposal.kind)||!exactKeys(manifest.intent,['kind','targetRef','changeJson'])||!exactKeys(manifest.database,['connectionId','name','file'])||typeof manifest.database.connectionId!=='string'||typeof manifest.database.name!=='string')return null;
  if(manifest.database.file!==null&&(!exactKeys(manifest.database.file,['dev','ino','uid','mode'])||!Object.values(manifest.database.file).every(value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)))return null;
  const roles=manifest.action==='consolidate-skill'?['survivor','retired']:manifest.action==='refine-recipe'?['recipe']:['skill'];
  const fileImage=(image:unknown,title:string):boolean=>{
   if(!record(image)||!exactKeys(image,['path','parent','file'])||!manifest.root||image.path!==path.join(manifest.root.path,slugForSkillName(title),'SKILL.md')||(image.parent!==null&&(!dir(image.parent)||(image.parent as {path:string}).path!==path.dirname(String(image.path)))))return false;
   if(image.file===null)return true;if(!record(image.file)||!exactKeys(image.file,['dev','ino','uid','mode','size','mtimeMs','sha256','bytesBase64'])||!['dev','ino','uid','mode','size','mtimeMs'].every(key=>typeof (image.file as Record<string,unknown>)[key]==='number'&&Number.isFinite((image.file as Record<string,number>)[key]))||typeof image.file.bytesBase64!=='string')return false;
   const raw=bytes(image.file.bytesBase64);return raw.length===image.file.size&&createHash('sha256').update(raw).digest('hex')===image.file.sha256;
  };
  const seen=new Set<string>();
  for(let i=0;i<manifest.targets.length;i++){
   const target=manifest.targets[i];if(!exactKeys(target,['before','after'])||!exactKeys(target.before,['role','table','id','row','file'])||!exactKeys(target.after,['row','fileBytesBase64'])||target.before.role!==roles[i]||typeof target.before.id!=='string'||seen.has(target.before.id))return null;seen.add(target.before.id);
   const table=manifest.action==='refine-recipe'?'agent_cookbook':'agent_skills';if(target.before.table!==table||!row(target.before.row,table)||!row(target.after.row,table)||target.before.row.id!==target.before.id||target.after.row.id!==target.before.id||typeof target.before.row.title!=='string')return null;
   const allowed=table==='agent_skills'?['body','status']:['steps_json'],expected={...target.before.row};for(const key of allowed)expected[key]=target.after.row[key];if(!bodyMaterialEqual(expected,target.after.row))return null;
   if(table==='agent_skills'){if(!fileImage(target.before.file,target.before.row.title)||(target.after.fileBytesBase64!==null&&typeof target.after.fileBytesBase64!=='string'))return null;if(target.after.fileBytesBase64!==null)bytes(target.after.fileBytesBase64);}else if(target.before.file!==null||target.after.fileBytesBase64!==null)return null;
   const applied=value.appliedTargets[i];if(!exactKeys(applied,['role','table','id','row','file'])||!row(applied.row,table)||(table==='agent_skills'?!fileImage(applied.file,target.before.row.title):applied.file!==null))return null;
  }
  if(manifest.sources.some(source=>!exactKeys(source,['sessionId','row'])||typeof source.sessionId!=='string'||!record(source.row)||source.row.id!==source.sessionId||!Number.isSafeInteger(source.row.owner_user_id)||Number(source.row.owner_user_id)<=0)||new Set(manifest.sources.map(source=>source.sessionId)).size!==manifest.sources.length)return null;
  if(!Array.isArray(value.restoreTargets)||value.restoreTargets.length!==manifest.targets.length||value.restoreTargets.some((target,i)=>!exactKeys(target,['role','table','id','row','fileBytesBase64'])||target.role!==roles[i]||target.table!==manifest.targets[i].before.table||target.id!==manifest.targets[i].before.id||!row(target.row,target.table)))return null;
  for(const target of value.restoreTargets)if(target.fileBytesBase64!==null&&(typeof target.fileBytesBase64!=='string'||scanContextContent(bytes(target.fileBytesBase64).toString('utf8'),'reviewed restored skill file').blocked))return null;
  orgProposalBodyTargetDigest(value.capture);const review=decodeOrgProposalBodyReview(value.capture.review);if(!review||review.contentState==='invalid'||!bodyMaterialEqual(review,reviewMaterial(manifest)))return null;
  if(!bodyMaterialEqual(value.restoreTargets,bodyRestoreTargets(value.capture)))return null;
  for(let i=0;i<manifest.targets.length;i++){
   const target=manifest.targets[i],applied=value.appliedTargets[i];if(!record(target.before.row)||!record(target.after.row)||applied.id!==target.before.id||applied.table!==target.before.table||applied.role!==target.before.role||!bodyMaterialEqual(applied.row,{...target.after.row,updated_at:applied.row.updated_at})||typeof applied.row.updated_at!=='string')return null;
   if(applied.table==='agent_skills'){if(!manifest.root||!applied.file||applied.file.path!==path.join(manifest.root.path,slugForSkillName(String(applied.row.title)),'SKILL.md'))return null;const expected=target.after.fileBytesBase64;if(expected===null){if(applied.file.file!==null)return null;}else{bytes(expected);if(fileBytes(applied.file)!==expected)return null;}}
   else if(applied.table!=='agent_cookbook'||applied.file!==null)return null;
  }
  const headerSources=new Set<string>();
  for(const item of [...manifest.targets.map(target=>fileBytes(target.before.file)),...value.appliedTargets.map(target=>fileBytes(target.file)),...value.restoreTargets.map(target=>target.fileBytesBase64)])if(item!==null){
   const text=bytes(item).toString('utf8'),header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text),meta=header?loadYaml(header[1]):null;if(!record(meta))return null;
   if(meta.source_session!==undefined){if(typeof meta.source_session!=='string'||!meta.source_session.trim())return null;headerSources.add(meta.source_session);}
  }
  const original=agentOrgProposalFromJson(value.attestation.reviewedProposal),change:unknown=parseStrictJson(original.changeJson??'','signed original workflow source intent');if(!record(change))return null;
  const declared:OrgProposalBodyManifest['sources']=[];captureDeclaredWorkflowBodySources(getDb(),original,change,declared);for(const source of declared)headerSources.add(source.sessionId);
  if(!bodyMaterialEqual([...headerSources].sort(),manifest.sources.map(source=>source.sessionId).sort()))return null;
  return value;
 }catch{return null;}
}
/** Null means unavailable/untrusted source; no raw receipt is a public UI value. */
export function orgProposalBodyReceiptOwnerIds(proposal:AgentOrgProposal):number[]|null{
 const value=receipt(proposal);if(!value)return null;
 try{if(env.dbClient!=='sqlite')return null;const db=getDb(),owners:number[]=[];
  for(const source of value.capture.manifest.sources){const row=db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(source.sessionId) as {owner_user_id:unknown}|undefined;const prior=source.row.owner_user_id;if(!row||!Number.isSafeInteger(row.owner_user_id)||Number(row.owner_user_id)<=0||row.owner_user_id!==prior)return null;owners.push(Number(row.owner_user_id));}
  for(const target of value.capture.manifest.targets)if(target.before.table==='agent_cookbook'){const row=db.prepare('SELECT owner_user_id FROM agent_cookbook WHERE id=?').get(target.before.id) as {owner_user_id:unknown}|undefined;if(!row||row.owner_user_id!==target.before.row.owner_user_id)return null;if(row.owner_user_id!==null){if(!Number.isSafeInteger(row.owner_user_id)||Number(row.owner_user_id)<=0)return null;owners.push(Number(row.owner_user_id));}}
  return [...new Set(owners)].sort((a,b)=>a-b);
 }catch{return null;}
}
export function projectOrgProposalCommittedBodyReview(proposal:AgentOrgProposal,actorUserId:number):ExactBodyReview|null{
 if(!Number.isSafeInteger(actorUserId)||actorUserId<=0)return null;const owners=orgProposalBodyReceiptOwnerIds(proposal);if(!owners||owners.some(id=>id!==actorUserId))return null;return receipt(proposal)?.capture.review??null;
}
/** Exact passive-grade successor only. This is a fresh review of the full
 * current row, never a rebase after consume. No file/effect/identity drift. */
function passiveBodySuccessor(original:BodyTargetImage,current:BodyTargetImage):boolean{
 if(original.table!=='agent_skills'||original.row.status!=='measuring'||!['skill','survivor'].includes(original.role)||!['measuring','active'].includes(String(current.row.status))||!bodyMaterialEqual(original.file,current.file))return false;
 const passive=['baseline_score','post_score','measure_reason','updated_at','status'];
 if(!bodyMaterialEqual({...current,row:Object.fromEntries(Object.entries(current.row).filter(([key])=>!passive.includes(key)))},{...original,row:Object.fromEntries(Object.entries(original.row).filter(([key])=>!passive.includes(key)))}))return false;
 if(![current.row.baseline_score,current.row.post_score].every(value=>value===null||typeof value==='number'&&Number.isFinite(value))||typeof current.row.measure_reason!=='string'||!current.row.measure_reason||typeof current.row.updated_at!=='string'||!Number.isFinite(Date.parse(current.row.updated_at)))return false;
 return true;
}

/** A fresh recipe review may observe only a later valid write timestamp.
 * Every other row/file/identity field still equals the authenticated applied
 * target; the current full image enters the new signed inverse capture. */
function recipeTimestampSuccessor(original:BodyTargetImage,current:BodyTargetImage):boolean{
 if(original.table!=='agent_cookbook'||original.role!=='recipe'||current.table!=='agent_cookbook'||current.role!=='recipe')return false;
 const prior=original.row.updated_at,now=current.row.updated_at;
 if(typeof prior!=='string'||typeof now!=='string'||!Number.isFinite(Date.parse(prior))||!Number.isFinite(Date.parse(now))||Date.parse(now)<Date.parse(prior))return false;
 return bodyMaterialEqual({...current,row:{...current.row,updated_at:prior}},original);
}

export function captureOrgProposalBodyRollback(proposal:AgentOrgProposal):OrgProposalBodyRollbackCapture|null{
 const value=receipt(proposal);if(!value)return null;
 const rawProposal=readBodyProposal(proposal);if(!['applied','active','measuring'].includes(String(rawProposal.status)))fail('proposal is not restorable');
 const ownerUserIds=orgProposalBodyReceiptOwnerIds(proposal);if(!ownerUserIds)fail('restoration source owner changed');
 const expectedTargets=readBodyTargets(value.capture.manifest);if(expectedTargets.some((target,i)=>!bodyMaterialEqual(target,value.appliedTargets[i])&&!passiveBodySuccessor(value.appliedTargets[i],target)&&!recipeTimestampSuccessor(value.appliedTargets[i],target)))fail('actual applied targets changed');
 const restoredTargets=value.restoreTargets.map((target,i)=>({...target,row:{...expectedTargets[i].row,...(target.table==='agent_skills'?{body:target.row.body,status:target.row.status}:{steps_json:target.row.steps_json})}}));
 const envNow=bodyEnvironment(value.capture.manifest) as Pick<OrgProposalBodyManifest,'database'|'home'|'root'|'sources'|'resolution'>;
 if(!bodyMaterialEqual(envNow.home,value.capture.manifest.home)||!bodyMaterialEqual(envNow.root,value.capture.manifest.root))fail('actual home/root changed');
 const action=value.capture.manifest.action==='consolidate-skill'?'restore-consolidation':value.capture.manifest.action==='refine-recipe'?'restore-recipe':'restore-skill-body';
 const targets=expectedTargets.map((before,i)=>({role:before.role,title:String(before.row.title),before:state(before.row,fileBytes(before.file),before.table==='agent_cookbook'),after:state(restoredTargets[i].row,restoredTargets[i].fileBytesBase64,before.table==='agent_cookbook')}));
 const full={kind:'exact-body-review-v1' as const,contentState:'complete' as const,action,targets,implicitProfileGrant:false as const};
 const review:ExactBodyReview=decodeOrgProposalBodyReview(full)??{kind:'exact-body-review-v1',contentState:'expansion-required',action};
 return{version:1,adapter:'body-v1',rawProposal,receipt:value,manifest:{...value.capture.manifest,...envNow,action,measurement:null,targets:expectedTargets.map((before,i)=>({before,after:{row:restoredTargets[i].row,fileBytesBase64:restoredTargets[i].fileBytesBase64}}))},review,expectedTargets,restoredTargets,ownerUserIds};
}

/** Passive scoring descriptor only after actual signed commit and unchanged
 * target images. No changeJson surrogate or write permission is returned. */
export function orgProposalBodyMeasurementFromReceipt(proposal:AgentOrgProposal):NonNullable<OrgProposalBodyManifest['measurement']>|null{
 try{const value=receipt(proposal);if(!value||!value.capture.manifest.measurement||!orgProposalBodyReceiptOwnerIds(proposal))return null;readBodyProposal(proposal);if(!bodyMaterialEqual(readBodyTargets(value.capture.manifest),value.appliedTargets))return null;const current=bodyEnvironment(value.capture.manifest) as Pick<OrgProposalBodyManifest,'home'|'root'>;if(!bodyMaterialEqual(current.home,value.capture.manifest.home)||!bodyMaterialEqual(current.root,value.capture.manifest.root))return null;return structuredClone(value.capture.manifest.measurement);}catch{return null;}
}
