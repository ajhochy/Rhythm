/** Closed local body writer. Pure captures/receipts are never write authority. */
import {randomUUID} from 'node:crypto';
import {linkSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {env} from '../config/env';
import {getDb} from '../database/db';
import {AppError} from '../errors/app_error';
import {agentOrgProposalFromJson,type AgentOrgProposal,type RevisionedAgentOrgProposal} from '../models/agent_org_proposal';
import {assertActiveOrgProposalApplicationContext,assertActiveOrgProposalBodyTarget,captureActiveOrgProposalBodyCommitContext,readActiveOrgProposalBodyAttestation,type ProposalApplyResult} from './org_proposal_apply_service';
import {consumeOrgProposalBodyRollbackAuthority,hasUnconsumedOrgProposalRollbackAuthority,type OrgProposalRollbackAuthority} from '../security/org_proposal_rollback_authority';
import {captureOrgProposalBodyTarget,orgProposalBodyTargetDigest,type BodyFileImage,type BodyRawRow,type BodyTargetImage,type OrgProposalBodyManifest} from './org_proposal_body_targets';
import {bodyEnvironment,bodyMaterialEqual,makeBodyReceipt,readBodyFile,readBodyProposal,readBodyTargets} from './org_proposal_body_rollback';
function fail(message:string):never{throw AppError.conflict(`Exact body writer: ${message}`);}
type CommittedBodyResult={proposal:AgentOrgProposal;applied:RevisionedAgentOrgProposal;raw:BodyRawRow;assertPostimage:()=>void};
const committedBodyResults=new WeakMap<ProposalApplyResult,CommittedBodyResult>();
/** Only this writer records a completed target+proposal transaction. A copied
 * result or serialized receipt cannot suppress the central lifecycle write. */
export function consumeCommittedOrgProposalBodyResult(result:ProposalApplyResult,proposal:AgentOrgProposal):RevisionedAgentOrgProposal|null{
 const committed=committedBodyResults.get(result);if(!committed)return null;committedBodyResults.delete(result);
 if(committed.proposal!==proposal)throw AppError.reconciliationRequired('Committed body proposal identity changed');
 committed.assertPostimage();return committed.applied;
}
type FileEffect={path:string;prior:BodyFileImage;backup:string|null;claimed:boolean;writeStarted:boolean;installed:BodyFileImage|null};
function assertFile(expected:BodyFileImage):void{if(!bodyMaterialEqual(readBodyFile(expected.path),expected))fail('exact managed file changed');}
function install(effect:FileEffect,desired:string|null,check:()=>void,desiredMode?:number):void{
 check();assertFile(effect.prior);
 if(!effect.prior.parent&&desired!==null){check();mkdirSync(path.dirname(effect.path),{mode:0o700});const now=readBodyFile(effect.path);if(now.file||!now.parent)fail('new target parent changed');}
 if(effect.prior.file){if(!effect.backup)fail('owned backup path required');check();renameSync(effect.path,effect.backup);effect.claimed=true;}
 check();
 if(desired!==null){effect.writeStarted=true;writeFileSync(effect.path,Buffer.from(desired,'base64'),{flag:'wx',mode:desiredMode===undefined?(effect.prior.file?effect.prior.file.mode&0o777:0o600):desiredMode&0o777});effect.installed=readBodyFile(effect.path);if(effect.installed.file?.bytesBase64!==desired)fail('installed bytes differ');}
 else if(readBodyFile(effect.path).file)fail('retired file reappeared');
 check();
}
/** Restore exclusively; retain original backup plus every unverified/replacement
 * artifact. No overwrite of a newly present target during compensation. */
function compensate(effects:FileEffect[],check:()=>void):boolean{
 let complete=true;
 for(const effect of [...effects].reverse())try{
  check();
  if(effect.writeStarted&&!effect.installed&&readBodyFile(effect.path).file)throw new Error('Unverified installed artifact retained');
  if(effect.installed){assertFile(effect.installed);check();unlinkSync(effect.path);effect.installed=null;}
  if(effect.claimed){
   if(!effect.backup||!effect.prior.file)throw new Error('Missing owned prior');check();
   const prior=effect.prior.file,backup=lstatSync(effect.backup);if(backup.isSymbolicLink()||!backup.isFile()||backup.nlink!==1||backup.dev!==prior.dev||backup.ino!==prior.ino||!readFileSync(effect.backup).equals(Buffer.from(prior.bytesBase64,'base64')))throw new Error('Prior custody changed');
   linkSync(effect.backup,effect.path);const restored=lstatSync(effect.path),saved=lstatSync(effect.backup);
   if(restored.dev!==prior.dev||restored.ino!==prior.ino||saved.dev!==prior.dev||saved.ino!==prior.ino||restored.nlink!==2||saved.nlink!==2||!readFileSync(effect.path).equals(Buffer.from(prior.bytesBase64,'base64')))throw new Error('Exclusive restore ambiguous');
   check();unlinkSync(effect.backup);effect.claimed=false;assertFile({...effect.prior,parent:readBodyFile(effect.path).parent});
  }
 }catch{complete=false;}
 return complete;
}
function updateTarget(before:BodyTargetImage,after:BodyRawRow):void{
 const db=getDb(),allowed=before.table==='agent_skills'?['body','status','updated_at']:['steps_json','updated_at'];
 const expected={...before.row};for(const column of allowed)expected[column]=after[column];if(!bodyMaterialEqual(expected,after))fail('closed body columns required');
 const result=db.prepare(`UPDATE ${before.table} SET ${allowed.map(name=>`${name}=?`).join(',')} WHERE id=?`).run(...allowed.map(name=>after[name]),before.id);if(result.changes!==1)fail('exact target update lost');
}
function effectsFor(before:BodyTargetImage[]):FileEffect[]{return before.filter(target=>target.file!==null).map(target=>({path:target.file!.path,prior:target.file!,backup:target.file!.file?path.join(path.dirname(target.file!.path),`.rhythm-body-${randomUUID()}.bytes`):null,claimed:false,writeStarted:false,installed:null}));}
function assertTargets(manifest:OrgProposalBodyManifest,expected:BodyTargetImage[]):void{if(!bodyMaterialEqual(readBodyTargets(manifest),expected))fail('exact target postimage changed');}
function legacySnapshot(manifest:OrgProposalBodyManifest):Record<string,unknown>{
 const target=manifest.targets[0].before;
 if(target.table==='agent_cookbook')return{recipeId:target.id,priorStepsJson:target.row.steps_json,expectedAppliedStepsJson:manifest.targets[0].after.row.steps_json};
 if(manifest.targets.length===1)return{skillId:target.id,priorBody:manifest.measurement?.priorBody??null,priorDbBody:target.row.body??null,priorStatus:target.row.status,managedFileWasPresent:!!target.file?.file,managedFileBytesBase64:target.file?.file?.bytesBase64??null};
 const b=manifest.targets[1].before;return{survivorSkillId:target.id,survivorPriorBody:target.row.body,survivorPriorStatus:target.row.status,retiredSkillId:b.id,retiredPriorBody:b.row.body,retiredPriorStatus:b.row.status,survivorManagedBytesBase64:target.file?.file?.bytesBase64??null,retiredManagedBytesBase64:b.file?.file?.bytesBase64??null,appliedSurvivorManagedBytesBase64:manifest.targets[0].after.fileBytesBase64,expectedAppliedBody:manifest.targets[0].after.row.body};
}
/** One synchronous local span: exact opaque entry, row/source checks, file CAS,
 * verified postimages. Ordinary manual writer is unchanged. No implicit grant. */
export function applyExactOrgProposalBody(proposal:AgentOrgProposal):ProposalApplyResult{
 assertActiveOrgProposalApplicationContext(proposal);const capture=captureOrgProposalBodyTarget(proposal);if(!capture)fail('supported exact body target required');
 assertActiveOrgProposalBodyTarget(proposal,orgProposalBodyTargetDigest(capture));
 const attestation=readActiveOrgProposalBodyAttestation(proposal),assertCommitContext=captureActiveOrgProposalBodyCommitContext(proposal);
 const db=getDb();if(db.inTransaction)fail('own immediate transaction required');const manifest=capture.manifest,approvedClaim=readBodyProposal(proposal),environment=bodyEnvironment(manifest);
 const check=()=>{assertActiveOrgProposalApplicationContext(proposal);if(env.dbClient!=='sqlite'||getDb()!==db||!bodyMaterialEqual(bodyEnvironment(manifest),environment))fail('source/database/root context changed');};
 const measurable=manifest.action==='refine-skill'||manifest.action==='consolidate-skill'&&Object.hasOwn(JSON.parse(proposal.changeJson!),'skillIdA');
 const before=manifest.targets.map(target=>target.before),stamp=new Date().toISOString(),desired=manifest.targets.map(target=>({role:target.before.role,table:target.before.table,id:target.before.id,row:{...target.after.row,updated_at:stamp},fileBytesBase64:target.after.fileBytesBase64}));
 check();assertTargets(manifest,before);const effects=effectsFor(before);
 try{
  const committed=db.transaction(()=>{
   check();assertTargets(manifest,before);
   for(let i=0;i<before.length;i++){check();updateTarget(before[i],desired[i].row);check();const expected=before.map((target,j)=>j<=i?{...target,row:desired[j].row}:target);assertTargets(manifest,expected);}
   let fileIndex=0;for(let i=0;i<before.length;i++)if(before[i].file){install(effects[fileIndex++],desired[i].fileBytesBase64,check);}
   check();const observed=readBodyTargets(manifest);
   for(let i=0;i<observed.length;i++)if(!bodyMaterialEqual(observed[i].row,desired[i].row)||(observed[i].file?.file?.bytesBase64??null)!==desired[i].fileBytesBase64)fail('final body postimage changed');
   check();const receipt=makeBodyReceipt(proposal,approvedClaim,capture,observed,attestation),beforeSnapshotJson=JSON.stringify({...legacySnapshot(manifest),bodyReceipt:receipt});
   const raw:BodyRawRow={...approvedClaim,status:'applied',before_snapshot_json:beforeSnapshotJson,revision:Number(approvedClaim.revision)+1,updated_at:new Date().toISOString()};
   check();if(!bodyMaterialEqual(readBodyProposal(proposal),approvedClaim))fail('forward terminal claim changed');
   const changed=db.prepare("UPDATE agent_org_proposals SET status='applied',before_snapshot_json=?,revision=revision+1,updated_at=? WHERE id=? AND status='approved' AND revision=?").run(beforeSnapshotJson,raw.updated_at,proposal.id,approvedClaim.revision);
   const assertPostimage=()=>{assertCommitContext();if(env.dbClient!=='sqlite'||getDb()!==db||!bodyMaterialEqual(bodyEnvironment(manifest),environment)||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id),raw))fail('forward terminal postimage changed');assertTargets(manifest,observed);};
   if(changed.changes!==1)fail('forward terminal claim lost');assertPostimage();
   const applied=agentOrgProposalFromJson(Object.fromEntries(Object.entries(raw).map(([key,value])=>[key.replace(/_([a-z])/g,(_m,c:string)=>c.toUpperCase()),value])));
   return{beforeSnapshotJson,raw,applied,assertPostimage};
  }).immediate();
  const result={measurable,beforeSnapshotJson:committed.beforeSnapshotJson};committedBodyResults.set(result,{proposal,...committed});return result;
 }catch(error){
  const restored=compensate(effects,check);if(!restored)return{measurable:false,beforeSnapshotJson:JSON.stringify({...legacySnapshot(manifest),bodyReconciliation:{version:1,phase:'reconciliation-required',approvedClaim,capture,desired,backupFiles:effects.map(effect=>effect.backup).filter(Boolean)}}),targetProjectionHold:'Exact body target requires reconciliation; owned custody retained'};
  throw error;
 }
}
export type ExactBodyRevertOutcome={kind:'reverted'}|{kind:'conflict';reason:string}|{kind:'reconciliation-required';reason:string;durable:boolean};
export async function revertExactOrgProposalBody(proposal:AgentOrgProposal,options:{rollbackAuthority?:OrgProposalRollbackAuthority}):Promise<ExactBodyRevertOutcome>{
 if(!options.rollbackAuthority||!hasUnconsumedOrgProposalRollbackAuthority(options.rollbackAuthority))throw AppError.forbidden('Current human rollback authority is required');
 let grant:ReturnType<typeof consumeOrgProposalBodyRollbackAuthority>;
 try{grant=consumeOrgProposalBodyRollbackAuthority(options.rollbackAuthority,proposal);}catch{return{kind:'conflict',reason:'Exact body inverse review changed; obtain a fresh decision'};}
 const capture=grant.capture,db=getDb();if(db.inTransaction)fail('own immediate inverse transaction required');
 const manifest=capture.manifest,before=capture.expectedTargets,desired=capture.restoredTargets.map(target=>({...target,row:{...target.row,updated_at:new Date().toISOString()}})),environment=bodyEnvironment(manifest),raw=capture.rawProposal;
 const check=()=>{grant.assertContext();if(env.dbClient!=='sqlite'||getDb()!==db||!bodyMaterialEqual(bodyEnvironment(manifest),environment))fail('inverse source/database/root context changed');};
 check();if(!bodyMaterialEqual(readBodyProposal(proposal),raw))fail('inverse proposal changed');assertTargets(manifest,before);
 const effects=effectsFor(before);
 try{
  db.transaction(()=>{
   check();if(!bodyMaterialEqual(readBodyProposal(proposal),raw))fail('inverse proposal changed');assertTargets(manifest,before);
   for(let i=0;i<before.length;i++){check();updateTarget(before[i],desired[i].row);check();assertTargets(manifest,before.map((target,j)=>j<=i?{...target,row:desired[j].row}:target));}
   let fileIndex=0;for(let i=0;i<before.length;i++)if(before[i].file)install(effects[fileIndex++],desired[i].fileBytesBase64,check,capture.receipt.capture.manifest.targets[i].before.file?.file?.mode);
   check();const restored=readBodyTargets(manifest);for(let i=0;i<restored.length;i++)if(!bodyMaterialEqual(restored[i].row,desired[i].row)||(restored[i].file?.file?.bytesBase64??null)!==desired[i].fileBytesBase64)fail('inverse target postimage changed');
   const stamp=new Date().toISOString(),post={...raw,status:'reverted',revision:Number(raw.revision)+1,measure_reason:'Exact human-approved body rollback',provenance_json:grant.auditProvenanceJson,updated_at:stamp};
   check();if(!bodyMaterialEqual(readBodyProposal(proposal),raw))fail('inverse proposal changed before terminal write');
   const result=db.prepare("UPDATE agent_org_proposals SET status='reverted',revision=revision+1,measure_reason=?,provenance_json=?,updated_at=? WHERE id=? AND status=? AND revision=?").run(post.measure_reason,post.provenance_json,stamp,proposal.id,raw.status,raw.revision);
   check();const actual=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id);if(result.changes!==1||!bodyMaterialEqual(actual,post))fail('inverse terminal postimage changed');assertTargets(manifest,restored);check();
  }).immediate();return{kind:'reverted'};
 }catch{
  if(compensate(effects,check))return{kind:'conflict',reason:'Exact body inverse changed; obtain a fresh review'};
  let durable=false;try{check();durable=db.transaction(()=>{const current=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id);if(!bodyMaterialEqual(current,raw))return false;check();const stamp=new Date().toISOString(),reason='Exact body inverse requires reconciliation; custody retained',post={...raw,status:'reconciliation-required',revision:Number(raw.revision)+1,reconciliation_reason:reason,updated_at:stamp};const changed=db.prepare("UPDATE agent_org_proposals SET status='reconciliation-required',revision=revision+1,reconciliation_reason=?,updated_at=? WHERE id=? AND status=? AND revision=?").run(reason,stamp,proposal.id,raw.status,raw.revision);check();if(changed.changes!==1||!bodyMaterialEqual(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id),post))fail('inverse hold postimage changed');return true;}).immediate();}catch{}
  return{kind:'reconciliation-required',reason:'Exact body inverse requires reconciliation; custody retained',durable};
 }
}
