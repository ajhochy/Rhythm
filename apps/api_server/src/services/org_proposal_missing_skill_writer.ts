/** Ordinary missing-skill creation: actual human context, no profile grant. */
import {createHash} from 'node:crypto';
import {mkdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {env} from '../config/env';
import {getDb} from '../database/db';
import {AppError} from '../errors/app_error';
import {agentOrgProposalFromJson,agentOrgProposalToJson,type AgentOrgProposal,type RevisionedAgentOrgProposal} from '../models/agent_org_proposal';
import {AgentOrgProposalsRepository} from '../repositories/agent_org_proposals_repository';
import {verifyMissingSkillCreationAttestation,type OrgProposalBodyDecisionAttestation} from '../security/org_proposal_human_authority';
import {scanContextContent} from '../security/context_scanner';
import {assertActiveOrgProposalApplicationContext,assertActiveOrgProposalBodyTarget,captureActiveOrgProposalBodyCommitContext,readActiveOrgProposalBodyAttestation,type ProposalApplyResult} from './org_proposal_apply_service';
import {captureMissingSkillCreation,missingSkillCreationDigest,missingSkillCreationOwnerIds,observeMissingCreationEnvironment,ordinaryCreationProfileId,projectMissingSkillCreationManifest,type MissingSkillCreationCapture,type MissingSkillCreationManifest} from './org_proposal_missing_skill_creation';
import {canonicalOrgProposalBodyMaterial,decodeOrgProposalBodyReview,type BodyFileImage,type BodyRawRow,type ExactBodyReview} from './org_proposal_body_targets';
import {bodyMaterialEqual,bodyMaterialHash,readBodyFile,readBodyProposal} from './org_proposal_body_rollback';
import {renderSkillMarkdown,slugForSkillName} from './rhythm_managed_skills';
import {stripFrontmatterBlock} from './skill_frontmatter';
import {parseStrictJson} from './strict_json';
import {prepareScopeMutation} from './scope_mutation_contract';
function fail(message:string):never{throw AppError.conflict(`Ordinary skill creation: ${message}`);}
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const exact=(value:unknown,keys:string[]):value is Record<string,unknown>=>object(value)&&bodyMaterialEqual(Object.keys(value).sort(),[...keys].sort());
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
type CatalogObservation={version:1;generation:number;directory:string;observedAt:string;name:string;location:string;contentSha256:string;absent:false};
export type OrdinarySkillCreationReceipt={version:1;domain:'ordinary-skill-creation-receipt-v1';phase:'committed';capture:MissingSkillCreationCapture;approvedClaim:BodyRawRow;attestation:OrgProposalBodyDecisionAttestation;createdRow:BodyRawRow;createdFile:BodyFileImage;projection:'pending'|'engine-catalog-confirmed';catalog:CatalogObservation|null;materialDigest:string};
function sealReceipt(value:Omit<OrdinarySkillCreationReceipt,'materialDigest'>):OrdinarySkillCreationReceipt{return{...value,materialDigest:bodyMaterialHash(value)};}
function snapshot(receipt:OrdinarySkillCreationReceipt):string{return JSON.stringify({skillCreated:true,createdSkillId:receipt.createdRow.id,skillWasAbsent:true,agentConfigId:receipt.capture.manifest.profile?.id??null,priorAllowedSkillsJson:receipt.capture.manifest.profile?.allowed_skills_json??null,ordinarySkillCreationReceipt:receipt});}
function model(raw:BodyRawRow):RevisionedAgentOrgProposal{return agentOrgProposalFromJson(Object.fromEntries(Object.entries(raw).map(([key,value])=>[key.replace(/_([a-z])/g,(_m,letter:string)=>letter.toUpperCase()),value]))) as RevisionedAgentOrgProposal;}
function staticEnvironment(manifest:MissingSkillCreationManifest,includeProfile=true):unknown{const {catalog:_catalog,profile,...rest}=observeMissingCreationEnvironment(manifest);return includeProfile?{...rest,profile}:rest;}
function originalEnvironment(manifest:MissingSkillCreationManifest,includeProfile=true):unknown{const {database,home,root,sources,profile}=manifest;return includeProfile?{database,home,root,sources,profile}:{database,home,root,sources};}
function createdTarget(manifest:MissingSkillCreationManifest):{row:BodyRawRow;file:BodyFileImage}{
 const row=getDb().prepare('SELECT * FROM agent_skills WHERE id=?').get(manifest.newRow.id) as BodyRawRow|undefined;if(!row)fail('created sidecar unavailable');
 const catalog=getDb().prepare('SELECT id,title FROM agent_skills').all() as Array<{id:string;title:string}>;if(catalog.filter(item=>slugForSkillName(item.title).toLocaleLowerCase('en-US')===manifest.slug.toLocaleLowerCase('en-US')).length!==1||row.title!==manifest.name)fail('created name/path is ambiguous');
 return{row,file:readBodyFile(path.join(manifest.root.path,manifest.slug,'SKILL.md'))};
}
function unchangedCreated(manifest:MissingSkillCreationManifest,row:BodyRawRow,file:BodyFileImage):void{const now=createdTarget(manifest);if(!bodyMaterialEqual(now.row,row)||!bodyMaterialEqual(now.file,file))fail('created row or file changed');}
function validRow(value:unknown,table:'agent_skills'|'agent_org_proposals'):value is BodyRawRow{return object(value)&&Object.values(value).every(item=>item===null||typeof item==='string'||typeof item==='number'&&Number.isFinite(item))&&bodyMaterialEqual(Object.keys(value).sort(),(getDb().pragma(`table_info(${table})`) as Array<{name:string}>).map(row=>row.name).sort());}
/** Original proof authenticates allowed creation material, not a future inode.
 * The untouched committed row anchors ordinary inode/byte drift. No caller can
 * choose SQL tables/columns/paths or claim authority with a rehashed snapshot. */
function parseReceipt(proposal:AgentOrgProposal,checkTarget=true):{receipt:OrdinarySkillCreationReceipt;raw:BodyRawRow;owners:number[]}|null{
 try{
  if(env.dbClient!=='sqlite'||!proposal.beforeSnapshotJson||proposal.beforeSnapshotJson.length>2000000)return null;
  const outer=parseStrictJson(proposal.beforeSnapshotJson,'ordinary creation receipt');if(!object(outer)||!object(outer.ordinarySkillCreationReceipt))return null;const value=outer.ordinarySkillCreationReceipt as unknown as OrdinarySkillCreationReceipt;
  if(!exact(value,['version','domain','phase','capture','approvedClaim','attestation','createdRow','createdFile','projection','catalog','materialDigest'])||value.version!==1||value.domain!=='ordinary-skill-creation-receipt-v1'||value.phase!=='committed'||!exact(value.capture,['manifest','review'])||!validRow(value.approvedClaim,'agent_org_proposals')||!validRow(value.createdRow,'agent_skills'))return null;
  const {materialDigest,...material}=value;if(typeof materialDigest!=='string'||materialDigest!==bodyMaterialHash(material)||!verifyMissingSkillCreationAttestation(value.attestation,value.capture,value.approvedClaim))return null;
  const m=value.capture.manifest;if(!exact(m,['version','domain','intent','database','home','root','name','slug','beforeFile','beforeSidecar','catalog','profile','sources','newRow','fileBytesBase64'])||m.version!==1||m.domain!=='ordinary-missing-skill-creation-v1'||m.beforeSidecar!==null||!exact(m.intent,['kind','targetRef','changeJson'])||!bodyMaterialEqual(m.intent,{kind:proposal.kind,targetRef:proposal.targetRef,changeJson:proposal.changeJson})||proposal.kind!=='workflow-prompt-fix'||typeof m.name!=='string'||m.name!==m.name.trim()||/[\x00-\x1f\x7f]/.test(m.name)||m.slug!==slugForSkillName(m.name)||!validRow(m.newRow,'agent_skills'))return null;
  if(!exact(m.database,['connectionId','name','file'])||typeof m.database.connectionId!=='string'||typeof m.database.name!=='string'||!Array.isArray(m.catalog)||m.catalog.some(item=>!exact(item,['id','title'])||typeof item.id!=='string'||typeof item.title!=='string')||!Array.isArray(m.sources)||m.sources.length>128||m.sources.some(source=>!exact(source,['sessionId','row'])||typeof source.sessionId!=='string'||!object(source.row)||source.row.id!==source.sessionId||!Number.isSafeInteger(source.row.owner_user_id)||Number(source.row.owner_user_id)<=0))return null;
  const directory=(item:unknown)=>exact(item,['path','dev','ino','uid','mode'])&&typeof item.path==='string'&&path.isAbsolute(item.path)&&path.resolve(item.path)===item.path&&['dev','ino','uid','mode'].every(key=>typeof item[key]==='number'&&Number.isSafeInteger(item[key])&&Number(item[key])>=0);
  if(!directory(m.root)||!directory(m.home)||!exact(m.beforeFile,['path','parent','file'])||m.beforeFile.file!==null||m.beforeFile.path!==path.join(m.root.path,m.slug,'SKILL.md')||(m.beforeFile.parent!==null&&(!directory(m.beforeFile.parent)||m.beforeFile.parent.path!==path.dirname(m.beforeFile.path))))return null;
  if(m.profile!==null&&(!object(m.profile)||m.profile.id!==m.name))return null;
  const original=value.attestation.reviewedProposal,current=agentOrgProposalToJson(proposal),ignore=new Set(['status','beforeSnapshotJson','revision','updatedAt','decidedByUserId','outcomeStatus','baselineScore','postScore','measureReason']);
  const immutable=(v:Record<string,unknown>)=>Object.fromEntries(Object.entries(v).filter(([key])=>!ignore.has(key)));if(!bodyMaterialEqual(immutable(original),immutable(current))||value.approvedClaim.id!==proposal.id||value.approvedClaim.decided_by_user_id!==proposal.decidedByUserId||Number(value.approvedClaim.revision)>=Number(proposal.revision))return null;
  const change:unknown=parseStrictJson(m.intent.changeJson??'','signed ordinary create intent');if(!object(change)||change.rootCause!=='skill'||typeof change.concreteFix!=='string'||ordinaryCreationProfileId(agentOrgProposalFromJson(original),change)!==m.name)return null;
  const body=`${change.concreteFix.trim()}\n`,id=`ordinary-${sha(`${proposal.id}\0${m.name}`)}`,text=renderSkillMarkdown({name:m.name,description:'Created by workflow-prompt-fix (missing-skill diagnosis)',body});
  const wanted:BodyRawRow={id,title:m.name,when_to_use:null,description:null,steps_json:null,tags_json:null,body,confidence:0,status:'active',source:null,uses:0,version:1,applied_for_name:null,base_version:null,origin_location:null,is_external:0,baseline_score:null,post_score:null,measure_reason:null,created_at:String(original.createdAt),updated_at:String(original.createdAt)};
  if(m.catalog.some(item=>item.id===id||slugForSkillName(item.title).toLocaleLowerCase('en-US')===m.slug.toLocaleLowerCase('en-US')))return null;
  if(!body.trim()||!bodyMaterialEqual(m.newRow,wanted)||m.fileBytesBase64!==Buffer.from(text).toString('base64')||scanContextContent(text,'ordinary committed creation').blocked||!bodyMaterialEqual(value.createdRow,{...wanted,created_at:value.createdRow.created_at,updated_at:value.createdRow.updated_at})||typeof value.createdRow.created_at!=='string'||!Number.isFinite(Date.parse(value.createdRow.created_at))||value.createdRow.updated_at!==value.createdRow.created_at)return null;
  const view=decodeOrgProposalBodyReview(value.capture.review);if(!view||!bodyMaterialEqual(view,projectMissingSkillCreationManifest(m)))return null;
  if(!exact(value.createdFile,['path','parent','file'])||value.createdFile.path!==m.beforeFile.path||!directory(value.createdFile.parent)||!value.createdFile.file||!exact(value.createdFile.file,['dev','ino','uid','mode','size','mtimeMs','sha256','bytesBase64'])||value.createdFile.file.bytesBase64!==m.fileBytesBase64||value.createdFile.file.size!==Buffer.byteLength(text)||value.createdFile.file.sha256!==sha(text))return null;
  if(value.projection==='pending'?value.catalog!==null:value.projection!=='engine-catalog-confirmed'||!exact(value.catalog,['version','generation','directory','observedAt','name','location','contentSha256','absent'])||value.catalog.version!==1||!Number.isSafeInteger(value.catalog.generation)||value.catalog.generation<0||value.catalog.directory!==m.home.path||value.catalog.name!==m.name||value.catalog.location!==m.beforeFile.path||value.catalog.contentSha256!==sha(stripFrontmatterBlock(text))||value.catalog.absent!==false)return null;
  const raw=readBodyProposal(proposal),now=observeMissingCreationEnvironment(m);if(!bodyMaterialEqual(now.home,m.home)||!bodyMaterialEqual(now.root,m.root)||now.database.name!==m.database.name||!bodyMaterialEqual(now.database.file,m.database.file))return null;
  if(!Array.isArray(m.sources)||!bodyMaterialEqual(now.sources.map(source=>source.sessionId),m.sources.map(source=>source.sessionId))||now.sources.some((source,i)=>source.row.owner_user_id!==m.sources[i].row.owner_user_id))return null;const owners=missingSkillCreationOwnerIds({manifest:{...m,sources:now.sources},review:view});
  if(checkTarget)unchangedCreated(m,value.createdRow,value.createdFile);return{receipt:value,raw,owners};
 }catch{return null;}
}
export function ordinarySkillCreationReceiptOwnerIds(proposal:AgentOrgProposal):number[]|null{return parseReceipt(proposal,false)?.owners??null;}
export function projectCommittedMissingSkillCreationReview(proposal:AgentOrgProposal,actorUserId:number):ExactBodyReview|null{if(!Number.isSafeInteger(actorUserId)||actorUserId<=0)return null;const parsed=parseReceipt(proposal,false);return parsed&&!parsed.owners.some(id=>id!==actorUserId)?projectMissingSkillCreationManifest(parsed.receipt.capture.manifest):null;}
type CommittedOrdinaryCreate={claim:AgentOrgProposal;applied:RevisionedAgentOrgProposal;assertPostimage:()=>void};
const committedResults=new WeakMap<ProposalApplyResult,CommittedOrdinaryCreate>();
export function consumeCommittedOrdinarySkillCreateResult(result:ProposalApplyResult,claim:AgentOrgProposal):RevisionedAgentOrgProposal|null{const committed=committedResults.get(result);if(!committed)return null;committedResults.delete(result);if(committed.claim!==claim)throw AppError.reconciliationRequired('Committed ordinary creation identity changed');committed.assertPostimage();return committed.applied;}
export function applyMissingSkillCreation(proposal:AgentOrgProposal):ProposalApplyResult{
 assertActiveOrgProposalApplicationContext(proposal);const capture=captureMissingSkillCreation(proposal);if(!capture)fail('exact missing target is required');assertActiveOrgProposalBodyTarget(proposal,missingSkillCreationDigest(capture));
 const attestation=readActiveOrgProposalBodyAttestation(proposal),assertCommitContext=captureActiveOrgProposalBodyCommitContext(proposal),db=getDb();if(db.inTransaction)fail('own immediate creation transaction required');const m=capture.manifest,claim=readBodyProposal(proposal);
 const check=(withProfile=true)=>{assertActiveOrgProposalApplicationContext(proposal);if(env.dbClient!=='sqlite'||getDb()!==db||!bodyMaterialEqual(staticEnvironment(m,withProfile),originalEnvironment(m,withProfile)))fail('creation source/database/root/profile changed');};
 const absent=()=>{const file=readBodyFile(m.beforeFile.path);if(file.file||!bodyMaterialEqual(file.parent,m.beforeFile.parent)||db.prepare('SELECT id FROM agent_skills WHERE id=?').get(m.newRow.id))fail('creation absence changed');};
 check();absent();if(!bodyMaterialEqual(observeMissingCreationEnvironment(m).catalog,m.catalog))fail('creation catalog changed');
 let installed:BodyFileImage|null=null,writeStarted=false;
 try{
  const committed=db.transaction(()=>{
   check();absent();const stamp=new Date().toISOString(),row:BodyRawRow={...m.newRow,created_at:stamp,updated_at:stamp},columns=Object.keys(row);const inserted=db.prepare(`INSERT INTO agent_skills (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(key=>row[key]));
   check();if(inserted.changes!==1||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(row.id),row))fail('created metadata postimage changed');const catalog=observeMissingCreationEnvironment(m).catalog;if(catalog.filter(item=>item.id===row.id&&item.title===m.name).length!==1||!bodyMaterialEqual(catalog.filter(item=>item.id!==row.id),m.catalog))fail('created catalog postimage changed');
   const before=readBodyFile(m.beforeFile.path);if(before.file||!bodyMaterialEqual(before.parent,m.beforeFile.parent))fail('new target path changed');if(!before.parent){check();mkdirSync(path.dirname(m.beforeFile.path),{mode:0o700});}
   check();writeStarted=true;writeFileSync(m.beforeFile.path,Buffer.from(m.fileBytesBase64,'base64'),{flag:'wx',mode:0o600});installed=readBodyFile(m.beforeFile.path);if(installed.file?.bytesBase64!==m.fileBytesBase64)fail('new file postimage changed');check();unchangedCreated(m,row,installed);
   const receipt=sealReceipt({version:1,domain:'ordinary-skill-creation-receipt-v1',phase:'committed',capture,approvedClaim:claim,attestation,createdRow:row,createdFile:installed,projection:'pending',catalog:null}),beforeSnapshotJson=snapshot(receipt),raw:BodyRawRow={...claim,status:'applied',before_snapshot_json:beforeSnapshotJson,revision:Number(claim.revision)+1,updated_at:new Date().toISOString()};
   check();if(!bodyMaterialEqual(readBodyProposal(proposal),claim))fail('creation terminal claim changed');const changed=db.prepare("UPDATE agent_org_proposals SET status='applied',before_snapshot_json=?,revision=revision+1,updated_at=? WHERE id=? AND status='approved' AND revision=?").run(beforeSnapshotJson,raw.updated_at,proposal.id,claim.revision);
   const assertPostimage=()=>{assertCommitContext();if(env.dbClient!=='sqlite'||getDb()!==db||!bodyMaterialEqual(staticEnvironment(m,false),originalEnvironment(m,false))||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id),raw))fail('creation committed context changed');unchangedCreated(m,row,installed!);};
   if(changed.changes!==1)fail('creation terminal claim lost');assertPostimage();if(!bodyMaterialEqual(staticEnvironment(m,true),originalEnvironment(m,true)))fail('profile changed during creation');
   return{applied:model(raw),raw,beforeSnapshotJson,receipt,assertPostimage};
  }).immediate();
  const result:ProposalApplyResult={measurable:false,beforeSnapshotJson:committed.beforeSnapshotJson};committedResults.set(result,{claim:proposal,applied:committed.applied,assertPostimage:committed.assertPostimage});
  result.confirmGeneratedSkillCatalog=async(applied,assertContext)=>confirmOrdinaryCatalog(proposal,applied,committed,result,assertContext);return result;
 }catch(error){
  let clean=!writeStarted;try{check();if(installed){if(!bodyMaterialEqual(readBodyFile(m.beforeFile.path),installed))fail('later file retained');check();unlinkSync(m.beforeFile.path);clean=!readBodyFile(m.beforeFile.path).file;}else if(writeStarted)clean=!readBodyFile(m.beforeFile.path).file;}catch{clean=false;}
  if(!clean)return{measurable:false,beforeSnapshotJson:JSON.stringify({ordinarySkillCreationReconciliation:{version:1,phase:'reconciliation-required',capture,claim,installed}}),targetProjectionHold:'Ordinary skill creation requires reconciliation; replacement and custody retained'};throw error;
 }
}
/** Existing postcommit callback shape, distinct ordinary receipt domain. One
 * bounded owned-engine read; pending remains truthful on every refused join. */
async function confirmOrdinaryCatalog(claim:AgentOrgProposal,applied:RevisionedAgentOrgProposal,
 committed:{applied:RevisionedAgentOrgProposal;raw:BodyRawRow;beforeSnapshotJson:string;receipt:OrdinarySkillCreationReceipt;assertPostimage:()=>void},
 _result:ProposalApplyResult,assertContext:()=>void):Promise<RevisionedAgentOrgProposal>{
 try{
  assertContext();if(!bodyMaterialEqual(agentOrgProposalToJson(applied),agentOrgProposalToJson(model(committed.raw))))fail('catalog applied snapshot changed');committed.assertPostimage();
  const db=getDb(),m=committed.receipt.capture.manifest,raw=committed.raw;
  const {opencodeClient}=await import('./opencode_engine');committed.assertPostimage();if(!opencodeClient.hasOwnedEngine)return applied;
  const observation=await opencodeClient.reloadSkillsSnapshot(m.home.path);committed.assertPostimage();
  const engine=()=>{if(!opencodeClient.hasOwnedEngine||observation.generation!==opencodeClient.catalogGeneration||observation.directory!==m.home.path)fail('ordinary catalog engine retired');};engine();
  const rows=observation.skills.filter(row=>row.name.toLocaleLowerCase('en-US')===m.name.toLocaleLowerCase('en-US')),text=Buffer.from(m.fileBytesBase64,'base64').toString('utf8'),content=stripFrontmatterBlock(text);
  if(rows.length!==1||rows[0].name!==m.name||rows[0].location!==m.beforeFile.path||rows[0].content!==content||rows[0].description!=='Created by workflow-prompt-fix (missing-skill diagnosis)')fail('ordinary engine catalog differs from created skill');
  const {materialDigest:_old,...material}=committed.receipt,catalog:CatalogObservation={version:1,generation:observation.generation,directory:m.home.path,observedAt:new Date().toISOString(),name:m.name,location:m.beforeFile.path,contentSha256:sha(content),absent:false},nextReceipt=sealReceipt({...material,projection:'engine-catalog-confirmed',catalog}),beforeSnapshotJson=snapshot(nextReceipt),stamp=new Date().toISOString(),expected:BodyRawRow={...raw,before_snapshot_json:beforeSnapshotJson,revision:Number(raw.revision)+1,updated_at:stamp};
  db.transaction(()=>{
   committed.assertPostimage();engine();const changed=db.prepare("UPDATE agent_org_proposals SET before_snapshot_json=?,revision=revision+1,updated_at=? WHERE id=? AND status='applied' AND revision=? AND before_snapshot_json=?").run(beforeSnapshotJson,stamp,claim.id,raw.revision,committed.beforeSnapshotJson);
   assertContext();engine();if(env.dbClient!=='sqlite'||getDb()!==db||changed.changes!==1||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(claim.id),expected)||!bodyMaterialEqual(staticEnvironment(m,false),originalEnvironment(m,false)))fail('ordinary catalog receipt postimage changed');unchangedCreated(m,committed.receipt.createdRow,committed.receipt.createdFile);engine();
  }).immediate();return model(expected);
 }catch{return applied;}
}
export type PreparedCreatedSkillGrant={kind:'prepared';proposal:RevisionedAgentOrgProposal}|{kind:'already-authorized'}|{kind:'no-profile'};
type ActualGrantActor={id:number;role:string};
function actorMayRead(proposal:AgentOrgProposal,actor:ActualGrantActor,owners:number[]):void{
 if(!Number.isSafeInteger(actor.id)||actor.id<=0)throw AppError.unauthorized('Sign in to review skill access');
 if(proposal.ownerUserId===null?!['admin','system'].includes(actor.role):proposal.ownerUserId!==actor.id)throw AppError.notFound('AgentOrgProposal');if(owners.some(owner=>owner!==actor.id))throw AppError.notFound('AgentOrgProposal');
}
/** Preparation writes a proposed row only. It cannot modify profile scope,
 * publish a skill or mint either application/rollback authority. */
export async function prepareCreatedSkillProfileGrant(proposal:RevisionedAgentOrgProposal,actor:ActualGrantActor,expectedRevision:number):Promise<PreparedCreatedSkillGrant>{
 const parsed=parseReceipt(proposal);if(!parsed||proposal.status!=='applied')fail('committed ordinary creation must be reviewed first');actorMayRead(proposal,actor,parsed.owners);if(!Number.isSafeInteger(expectedRevision)||!Number.isSafeInteger(proposal.revision)||expectedRevision!==proposal.revision)fail('creation changed; refresh before preparing access');
 const db=getDb(),m=parsed.receipt.capture.manifest;if(m.profile===null)return{kind:'no-profile'};
 const profile=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(m.profile.id) as BodyRawRow|undefined;if(!profile||profile.id!==m.name||!Number.isSafeInteger(profile.revision)||typeof profile.label!=='string'||!profile.label.trim()||profile.label.length>200||/[\r\n\x00]/.test(profile.label))fail('matching profile is no longer available');
 if(profile.allowed_skills_json===null)return{kind:'already-authorized'};if(typeof profile.allowed_skills_json!=='string')fail('review this profile skill access first');
 const changeJson=JSON.stringify({agentConfigId:profile.id,field:'allowedSkillsJson',add:[m.name]});
 try{prepareScopeMutation('broaden-scope',changeJson,profile.allowed_skills_json);}catch(error){if(error instanceof Error&&error.message===`requested addition '${m.name}' is already present`)return{kind:'already-authorized'};fail('review this profile skill access before preparing an addition');}
 const sourceSnapshot={creation:parsed.raw,receiptDigest:parsed.receipt.materialDigest,createdRow:parsed.receipt.createdRow,createdFile:parsed.receipt.createdFile,sources:observeMissingCreationEnvironment(m).sources,profile},sourceDigest=bodyMaterialHash(sourceSnapshot),provenanceJson=JSON.stringify({source:'ordinary-created-skill-grant',humanReviewRequired:true,creationProposalId:proposal.id,expectedCreationRevision:proposal.revision,creationReceiptDigest:parsed.receipt.materialDigest,expectedSourceOwnerUserIds:parsed.owners,expectedTargetRevision:profile.revision,expectedPriorValue:profile.allowed_skills_json,sourceDigest});
 // Check source material synchronously immediately before actual SQLite INSERT.
 const current=parseReceipt(proposal);if(getDb()!==db||!current||!bodyMaterialEqual(current.raw,parsed.raw)||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(profile.id),profile))fail('creation/access source changed before preparation');
 const prepared=await new AgentOrgProposalsRepository().createAsync({ownerUserId:actor.id,kind:'broaden-scope',risk:'high',status:'proposed',title:`Allow ${String(profile.label)} to use ${m.name}`,targetRef:`agent_config:${profile.id}`,changeJson,provenanceJson,dedupKey:`ordinary-created-skill-grant:${actor.id}:${sourceDigest}`});
 if(getDb()!==db||env.dbClient!=='sqlite'||!parseReceipt(proposal)||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(profile.id),profile)||prepared.ownerUserId!==actor.id||prepared.kind!=='broaden-scope'||prepared.targetRef!==`agent_config:${profile.id}`||prepared.changeJson!==changeJson||prepared.provenanceJson!==provenanceJson)fail('access preparation source changed');if(!['proposed','failed'].includes(prepared.status))fail('this exact access recommendation has already been decided');return{kind:'prepared',proposal:prepared};
}
/** Code-owned source fence composed with existing canonical scope pair. It is
 * read-only and grants nothing; target CAS/projection remains the scope adapter. */
export function createdSkillGrantFence(proposal:AgentOrgProposal,targetId:string,field:string,priorValue:string|null):{revision:number;assertSourceContext:()=>void}|null{
 const provenance:unknown=parseStrictJson(proposal.provenanceJson??'{}','created skill grant source');if(!object(provenance)||provenance.source!=='ordinary-created-skill-grant')return null;
 if(!exact(provenance,['source','humanReviewRequired','creationProposalId','expectedCreationRevision','creationReceiptDigest','expectedSourceOwnerUserIds','expectedTargetRevision','expectedPriorValue','sourceDigest'])||provenance.humanReviewRequired!==true||typeof provenance.creationProposalId!=='string'||field!=='allowedSkillsJson'||proposal.kind!=='broaden-scope'||proposal.targetRef!==`agent_config:${targetId}`||!Number.isSafeInteger(provenance.expectedTargetRevision)||typeof provenance.sourceDigest!=='string')fail('closed created skill source review is required');
 const db=getDb(),raw=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(provenance.creationProposalId) as BodyRawRow|undefined;if(!raw)fail('creation source is unavailable');const creation=model(raw),parsed=parseReceipt(creation);if(!parsed||creation.status!=='applied'||creation.revision!==provenance.expectedCreationRevision||parsed.receipt.materialDigest!==provenance.creationReceiptDigest||!bodyMaterialEqual(parsed.owners,provenance.expectedSourceOwnerUserIds)||parsed.owners.some(owner=>owner!==proposal.ownerUserId))fail('creation source owner or material changed');
 const m=parsed.receipt.capture.manifest,profile=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(targetId) as BodyRawRow|undefined;
 if(!profile||m.profile?.id!==targetId||profile.revision!==provenance.expectedTargetRevision||priorValue!==provenance.expectedPriorValue||profile.allowed_skills_json!==priorValue||proposal.changeJson!==JSON.stringify({agentConfigId:targetId,field:'allowedSkillsJson',add:[m.name]}))fail('created skill access target changed');
 const sources=observeMissingCreationEnvironment(m).sources,sourceSnapshot={creation:parsed.raw,receiptDigest:parsed.receipt.materialDigest,createdRow:parsed.receipt.createdRow,createdFile:parsed.receipt.createdFile,sources,profile};if(bodyMaterialHash(sourceSnapshot)!==provenance.sourceDigest)fail('created skill access source snapshot differs');
 const assertSourceContext=()=>{
  if(env.dbClient!=='sqlite'||getDb()!==db)fail('created skill source database changed');const current=parseReceipt(creation);if(!current||!bodyMaterialEqual(current.raw,raw)||!bodyMaterialEqual(observeMissingCreationEnvironment(m).sources,sources))fail('created skill source changed before scope write');
  const queued=db.prepare('SELECT owner_user_id,kind,target_ref,change_json,provenance_json FROM agent_org_proposals WHERE id=?').get(proposal.id) as BodyRawRow|undefined;if(!queued||queued.owner_user_id!==proposal.ownerUserId||queued.kind!==proposal.kind||queued.target_ref!==proposal.targetRef||queued.change_json!==proposal.changeJson||queued.provenance_json!==proposal.provenanceJson)fail('created skill access decision changed');
 };
 assertSourceContext();return{revision:Number(profile.revision),assertSourceContext};
}
export type OrdinarySkillCreationAccessView={skillName:string;profileId:string|null;profileLabel:string|null;access:'review-available'|'already-authorized'|'no-profile'|'held';catalog:'pending'|'confirmed'};
/** Plain product metadata, after actual owner checks. No paths/IDs/custody. */
export function ordinarySkillCreationAccessView(proposal:AgentOrgProposal,actor:ActualGrantActor):OrdinarySkillCreationAccessView|null{
 try{const parsed=parseReceipt(proposal);if(!parsed||proposal.status!=='applied')return null;actorMayRead(proposal,actor,parsed.owners);const m=parsed.receipt.capture.manifest,base={skillName:m.name,profileId:null,profileLabel:null,catalog:parsed.receipt.projection==='engine-catalog-confirmed'?'confirmed' as const:'pending' as const};if(!m.profile)return{...base,access:'no-profile'};
  const profile=getDb().prepare('SELECT * FROM agent_configs WHERE id=?').get(m.profile.id) as BodyRawRow|undefined;if(!profile||typeof profile.label!=='string'||profile.label.length>200||/[\r\n\x00]/.test(profile.label))return{...base,access:'held'};
  const view={...base,profileId:String(profile.id),profileLabel:profile.label};if(profile.allowed_skills_json===null)return{...view,access:'already-authorized'};if(typeof profile.allowed_skills_json!=='string')return{...view,access:'held'};
  try{prepareScopeMutation('broaden-scope',JSON.stringify({agentConfigId:profile.id,field:'allowedSkillsJson',add:[m.name]}),profile.allowed_skills_json);return{...view,access:'review-available'};}catch(error){return{...view,access:error instanceof Error&&error.message===`requested addition '${m.name}' is already present`?'already-authorized':'held'};}
 }catch{return null;}
}

export function ordinarySkillCreationState(proposal:AgentOrgProposal,actor:ActualGrantActor):{state:'pending'|'engine-catalog-confirmed'}|null{
 const view=ordinarySkillCreationAccessView(proposal,actor);return view?{state:view.catalog==='confirmed'?'engine-catalog-confirmed':'pending'}:null;
}
