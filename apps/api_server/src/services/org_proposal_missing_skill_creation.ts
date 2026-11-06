/** Separate exact ABSENT target capture; no invented existing skill row. */
import type Database from 'better-sqlite3';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {load as loadYaml} from 'js-yaml';
import {env} from '../config/env';
import {getDb} from '../database/db';
import {AppError} from '../errors/app_error';
import type {AgentOrgProposal} from '../models/agent_org_proposal';
import {scanContextContent} from '../security/context_scanner';
import {containsScopeBearingPayload,isReservedScopeIdentifier} from './scope_mutation_contract';
import {parseStrictJson} from './strict_json';
import {managedSkillsRoot,renderSkillMarkdown,slugForSkillName} from './rhythm_managed_skills';
import {stripFrontmatterBlock} from './skill_frontmatter';
import {canonicalOrgProposalBodyMaterial,captureDeclaredWorkflowBodySources,captureOrgProposalBodyTarget,decodeOrgProposalBodyReview,type BodyDirectoryIdentity,type BodyRawRow,type ExactBodyReview,type OrgProposalBodyManifest} from './org_proposal_body_targets';
export type MissingSkillCreationManifest={version:1;domain:'ordinary-missing-skill-creation-v1';intent:{kind:string;targetRef:string|null;changeJson:string|null};database:{connectionId:string;name:string;file:Omit<BodyDirectoryIdentity,'path'>|null};home:BodyDirectoryIdentity;root:BodyDirectoryIdentity;name:string;slug:string;beforeFile:{path:string;parent:BodyDirectoryIdentity|null;file:null};beforeSidecar:null;catalog:Array<{id:string;title:string}>;profile:BodyRawRow|null;sources:OrgProposalBodyManifest['sources'];newRow:BodyRawRow;fileBytesBase64:string};
export type MissingSkillCreationCapture={manifest:MissingSkillCreationManifest;review:ExactBodyReview};
const ids=new WeakMap<Database.Database,string>();
const description='Created by workflow-prompt-fix (missing-skill diagnosis)';
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
function fail(message:string):never{throw AppError.conflict(`Exact missing skill creation: ${message}`);}
function directory(name:string):BodyDirectoryIdentity{const stat=lstatSync(name);if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync.native(name)!==name)fail('canonical directory changed');return{path:name,dev:stat.dev,ino:stat.ino,uid:stat.uid,mode:stat.mode};}
export function missingSkillCreationDigest(capture:MissingSkillCreationCapture):string{return createHash('sha256').update(canonicalOrgProposalBodyMaterial(capture.manifest)).digest('hex');}
export function missingSkillCreationOwnerIds(capture:MissingSkillCreationCapture):number[]{return[...new Set(capture.manifest.sources.map(source=>source.row.owner_user_id).filter((value):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0))].sort((a,b)=>a-b);}
export function ordinaryCreationProfileId(proposal:AgentOrgProposal,change:Record<string,unknown>):string|null{
 const ref=proposal.targetRef,value=ref?.startsWith('skill:')?ref.slice(6):ref?.startsWith('profile:')?ref.slice(8):change.affectedSkill??change.skillName??change.skillId;return typeof value==='string'&&value.trim()?value:null;
}
export function captureMissingSkillCreation(proposal:AgentOrgProposal):MissingSkillCreationCapture|null{
 if(proposal.kind!=='workflow-prompt-fix')return null;const change:unknown=parseStrictJson(proposal.changeJson??'','ordinary missing skill intent');if(!object(change)||Object.hasOwn(change,'generatedSkillReview')||change.rootCause!=='skill')return null;
 if(captureOrgProposalBodyTarget(proposal))return null;
 if(containsScopeBearingPayload(change))fail('profile permission changes require a separate scope review');
 if(env.dbClient!=='sqlite')throw new AppError(503,'ORDINARY_SKILL_CREATION_UNAVAILABLE','Ordinary skill creation requires local SQLite');
 const db=getDb(),name=ordinaryCreationProfileId(proposal,change);if(!name||name!==name.trim()||/[\x00-\x1f\x7f]/.test(name)||isReservedScopeIdentifier(name))fail('exact plain skill name required');const slug=slugForSkillName(name);
 if(typeof change.concreteFix!=='string'||!change.concreteFix.trim()||change.concreteFix.length>128000)fail('bounded concrete skill text required');
 const rootName=path.resolve(managedSkillsRoot());let current=path.parse(rootName).root;for(const part of rootName.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,part);directory(current);}const root=directory(rootName),home=directory(homedir());
 const parentName=path.join(root.path,slug),file=path.join(parentName,'SKILL.md');let parent:BodyDirectoryIdentity|null=null;try{parent=directory(parentName);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 const present=lstatSync(file,{throwIfNoEntry:false});if(present)fail('managed file is already present; creation requires actual absence');
 const catalog=db.prepare('SELECT id,title FROM agent_skills ORDER BY id').all() as Array<{id:string;title:string}>;
 if(catalog.some(row=>typeof row.id!=='string'||typeof row.title!=='string'))fail('actual skill catalog is malformed');
 if(catalog.some(row=>slugForSkillName(row.title).toLocaleLowerCase('en-US')===slug.toLocaleLowerCase('en-US')))fail('sidecar or managed-path alias already exists');
 const id=`ordinary-${createHash('sha256').update(`${proposal.id}\0${name}`).digest('hex')}`;if(catalog.some(row=>row.id===id))fail('new sidecar identity collision');
 let connectionId=ids.get(db);if(!connectionId){connectionId=randomUUID();ids.set(db,connectionId);}let dbFile:MissingSkillCreationManifest['database']['file']=null;if(db.name!==':memory:'){const stat=lstatSync(db.name);if(!stat.isFile()||stat.isSymbolicLink())fail('actual database identity unavailable');dbFile={dev:stat.dev,ino:stat.ino,uid:stat.uid,mode:stat.mode};}
 if(typeof proposal.createdAt!=='string'||!Number.isFinite(Date.parse(proposal.createdAt)))fail('exact proposal timestamp required');
 const body=`${change.concreteFix.trim()}\n`,text=renderSkillMarkdown({name,description,body}),header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text),meta=header?loadYaml(header[1]):null;
 if(Buffer.byteLength(text)>192000)fail('bounded exact rendered file required');
 if(!object(meta)||meta.name!==name||meta.description!==description)fail('rendered skill metadata must exactly match the review');if(scanContextContent(text,'reviewed ordinary missing skill file').blocked)throw AppError.badRequest('Unsafe ordinary skill body or header blocked');
 const newRow:BodyRawRow={id,title:name,when_to_use:null,description:null,steps_json:null,tags_json:null,body,confidence:0,status:'active',source:null,uses:0,version:1,applied_for_name:null,base_version:null,origin_location:null,is_external:0,baseline_score:null,post_score:null,measure_reason:null,created_at:proposal.createdAt,updated_at:proposal.createdAt};
 const columns=(db.pragma('table_info(agent_skills)') as Array<{name:string}>).map(column=>column.name).sort();if(canonicalOrgProposalBodyMaterial(columns)!==canonicalOrgProposalBodyMaterial(Object.keys(newRow).sort()))fail('unsupported exact metadata schema');
 const profile=db.prepare('SELECT * FROM agent_configs WHERE id=?').get(name) as BodyRawRow|undefined,sources:OrgProposalBodyManifest['sources']=[];captureDeclaredWorkflowBodySources(db,proposal,change,sources);sources.sort((a,b)=>a.sessionId.localeCompare(b.sessionId));
 const manifest:MissingSkillCreationManifest={version:1,domain:'ordinary-missing-skill-creation-v1',intent:{kind:proposal.kind,targetRef:proposal.targetRef,changeJson:proposal.changeJson},database:{connectionId,name:db.name,file:dbFile},home,root,name,slug,beforeFile:{path:file,parent,file:null},beforeSidecar:null,catalog,profile:profile??null,sources,newRow,fileBytesBase64:Buffer.from(text).toString('base64')};
 const full={kind:'exact-body-review-v1' as const,contentState:'complete' as const,action:'create-skill' as const,implicitProfileGrant:false as const,targets:[{role:'skill' as const,title:name,before:{body:null,storedBody:null,description:null,status:'not-created',managedFile:'absent' as const},after:{body:stripFrontmatterBlock(text),storedBody:body,description,status:'active',managedFile:'present' as const}}]};
 const review:ExactBodyReview=decodeOrgProposalBodyReview(full)??{kind:'exact-body-review-v1',contentState:'expansion-required',action:'create-skill'};
 if(getDb()!==db||env.dbClient!=='sqlite')fail('database changed during capture');return{manifest,review};
}

/** Current actual environment, never worker admission or write authority. */
export function observeMissingCreationEnvironment(manifest:MissingSkillCreationManifest):Pick<MissingSkillCreationManifest,'database'|'home'|'root'|'catalog'|'profile'|'sources'>{
 if(env.dbClient!=='sqlite')fail('local SQLite context is required');const db=getDb();let connectionId=ids.get(db);if(!connectionId){connectionId=randomUUID();ids.set(db,connectionId);}let file:MissingSkillCreationManifest['database']['file']=null;if(db.name!==':memory:'){const stat=lstatSync(db.name);if(!stat.isFile()||stat.isSymbolicLink())fail('actual database identity unavailable');file={dev:stat.dev,ino:stat.ino,uid:stat.uid,mode:stat.mode};}
 const rootName=path.resolve(managedSkillsRoot());let current=path.parse(rootName).root;for(const part of rootName.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,part);directory(current);}
 const original={kind:manifest.intent.kind},change:unknown=parseStrictJson(manifest.intent.changeJson??'','original missing skill source intent');if(!object(change))fail('exact source intent required');const sources:OrgProposalBodyManifest['sources']=[];captureDeclaredWorkflowBodySources(db,original,change,sources);sources.sort((a,b)=>a.sessionId.localeCompare(b.sessionId));
 return{database:{connectionId,name:db.name,file},home:directory(homedir()),root:directory(rootName),catalog:db.prepare('SELECT id,title FROM agent_skills ORDER BY id').all() as Array<{id:string;title:string}>,profile:(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(manifest.name) as BodyRawRow|undefined)??null,sources};
}
/** Reconstruct ordinary creation display from authenticated allowed material. */
export function projectMissingSkillCreationManifest(manifest:MissingSkillCreationManifest):ExactBodyReview{
 try{const text=Buffer.from(manifest.fileBytesBase64,'base64').toString('utf8');const full={kind:'exact-body-review-v1' as const,contentState:'complete' as const,action:'create-skill' as const,implicitProfileGrant:false as const,targets:[{role:'skill' as const,title:manifest.name,before:{body:null,storedBody:null,description:null,status:'not-created',managedFile:'absent' as const},after:{body:stripFrontmatterBlock(text),storedBody:typeof manifest.newRow.body==='string'?manifest.newRow.body:null,description,status:'active',managedFile:'present' as const}}]};return decodeOrgProposalBodyReview(full)??{kind:'exact-body-review-v1',contentState:'expansion-required',action:'create-skill'};}catch{return{kind:'exact-body-review-v1',contentState:'invalid'};}
}
