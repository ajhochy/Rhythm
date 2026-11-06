import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { UsersRepository } from '../repositories/users_repository';
import { ProjectsRepository } from '../repositories/projects_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { AgentMemoryRepository } from '../repositories/agent_memory_repository';
import { DayflowReceivingContextRepository, type DayflowReceivingBinding } from '../repositories/dayflow_receiving_context_repository';
import { resolveAuthenticatedDayflowConsentScope } from '../routes/dayflow_authenticated_management_routes';
import { freshDayflowConfig } from '../integrations/dayflow/config_validation';
import { DayflowConfigStore } from '../integrations/dayflow/config_store';
import { MemoryLedger } from '../integrations/dayflow/ledger';
import { AuthenticatedDayflowMemoryClient } from '../integrations/dayflow/authenticated_memory_client';
import { DayflowPersistedQualificationAuthority } from '../integrations/dayflow/persisted_qualification_authority';
import { DayflowIntegrationService } from '../integrations/dayflow/service';
import { DayflowSqliteSource, verifyDayflowJournal } from '../integrations/dayflow/sqlite_source';
import { DayflowCanonicalEvidenceResolver } from '../services/dayflow_qualified_evidence_service';
import { createDayflowCoordinatorReferenceAdapter } from '../services/dayflow_coordinator_reference_adapter';
import { createObservationIfAbsentInVault } from '../services/memoryVaultWriteService';

const NOW=Date.parse('2026-11-05T12:00:00.000Z');
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const defer=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};

describe('device-wide source with recipient-private Dayflow context',()=>{
 let root:string,db:Database.Database,previous:Database.Database|null;
 const services:DayflowIntegrationService[]=[];
 beforeEach(()=>{vi.useFakeTimers({now:NOW});root=mkdtempSync(join(tmpdir(),'dayflow-device-source-'));db=new Database(':memory:');db.pragma('foreign_keys=ON');runMigrations(db);previous=setDb(db);});
 afterEach(()=>{for(const service of services.splice(0))service.dispose();setDb(previous);db.close();rmSync(root,{recursive:true,force:true});vi.restoreAllMocks();vi.useRealTimers();});
 async function fixture(legacy=false){
  const users=new UsersRepository(),projects=new ProjectsRepository(),sessions=new AgentSessionsRepository();
  const a=users.create({name:'Source author A',email:'source-a@example.invalid'}),b=users.create({name:'Recipient B',email:'recipient-b@example.invalid'});
  const receiver=(ownerUserId:number,name:string)=>{
   const cwd=join(root,name);mkdirSync(cwd);
   const project=projects.insert({name,cwd,icon:null,vcs:{vcsRoot:null,vcsBranch:null,vcsDirty:false,vcsCheckedAt:null}});
   const session=sessions.insert({agentKind:'claude-code',taskId:null,cwd,ownerUserId,projectId:project.id,name});
   const sdkSessionId=`sdk:${session.id}`;sessions.setSdkSessionId(session.id,sdkSessionId);
   const scope=resolveAuthenticatedDayflowConsentScope(ownerUserId,{schemaVersion:1,action:'grant',sessionId:session.id,projectId:project.id},sessions,projects)!.scope;
   const binding:DayflowReceivingBinding={ownerUserId,projectId:project.id,sdkSessionId,sdkTurnId:`turn:${session.id}`,sdkUserMessageId:`user:${session.id}`,dispatchId:`dispatch:${session.id}`};
   db.prepare(`INSERT INTO agent_turn_dispatches(id,session_id,sdk_session_id,sdk_user_message_id,origin,requested_source,route_authed,outcome,created_at,updated_at) VALUES(?,?,?,?,'ws_input','session',1,'accepted',?,?)`).run(binding.dispatchId,session.id,sdkSessionId,binding.sdkUserMessageId,new Date(NOW).toISOString(),new Date(NOW).toISOString());
   return {project,session,scope,binding};
  };
  const A=receiver(a.id,'source-a'),B=receiver(b.id,'recipient-b');
  const journalPath=join(root,'journal.sqlite'),journal=new Database(journalPath);
  journal.exec('CREATE TABLE timeline_cards(id INTEGER PRIMARY KEY,start_ts INTEGER,end_ts INTEGER,title TEXT,summary TEXT,detailed_summary TEXT,category TEXT,subcategory TEXT,metadata TEXT,is_deleted INTEGER)');
  journal.prepare("INSERT INTO timeline_cards VALUES(1,?,?,'Synthetic source','SHARED_DAYFLOW_OBSERVATION','','work','','{}',0)").run(NOW/1000-3600,NOW/1000-1800);journal.close();
  const verified=verifyDayflowJournal(journalPath),store=new DayflowConfigStore(join(root,'config.json')),ledgerPath=join(root,'ledger.json'),memoryDir=join(root,'memory');
  const config=freshDayflowConfig();Object.assign(config,{enabled:true,automaticImport:true,timezone:'UTC',journalPath,journalBinding:{fileIdentity:verified.fileIdentity,schemaFingerprint:verified.schemaFingerprint}});store.write(config);
  const writes=vi.fn(async(input:Parameters<typeof createObservationIfAbsentInVault>[0],options:Parameters<typeof createObservationIfAbsentInVault>[1])=>createObservationIfAbsentInVault(input,{...options,memoryDir}));
  const build=()=>{
   const ledger=new MemoryLedger(ledgerPath),authority=new DayflowPersistedQualificationAuthority(store,ledger,Date.now);
   const service=new DayflowIntegrationService({source:new DayflowSqliteSource(),configStore:store,ledger,qualificationAuthority:authority,memoryClient:new AuthenticatedDayflowMemoryClient(authority,{createOnly:writes}),journalVerifier:{verify:verifyDayflowJournal},sourceForJournal:binding=>new DayflowSqliteSource(binding),now:Date.now});services.push(service);
   return {service,authority,ledger};
  };
  let live=build();live.service.grantAuthenticatedSourceConsent(A.scope);
  if(legacy){ // A real persisted legacy protocol fixture, not a verifier bypass.
   live.service.dispose();const prior=store.read();store.write({...prior,sourceConsent:{...prior.sourceConsent!,schemaVersion:1}});live=build();
  }
  const preview=await live.service.previewDate('2026-11-05');const committed=await live.service.commit(preview.token,preview.candidates.map(candidate=>candidate.candidateId));expect(committed.imported).toHaveLength(1);
  const resolver=(service=live.service,memory=new AgentMemoryRepository())=>new DayflowCanonicalEvidenceResolver({memory,memoryRoot:()=>memoryDir,deviceSourceCurrent:candidate=>service.isDeviceSourceCandidateCurrent(candidate)});
  return {a,b,A,B,receiver,store,writes,memoryDir,journalPath,build,resolver,...live};
 }

 it('device-d1: one actual source grant shares the same canonical bytes with B without a second grant/write or owner transfer',async()=>{
  const f=await fixture();const A=await f.service.readQualifiedEvidence({...f.A.scope,limit:3000}),B=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000});
  expect(B.status).toBe('available');expect(B.candidates).toHaveLength(1);expect(A.candidates).toHaveLength(1);
  expect(B.candidates[0].reference).toMatchObject({ownerUserId:f.b.id,projectId:f.B.project.id,canonicalId:A.candidates[0].reference.canonicalId});
  expect(B.candidates[0].canonicalContentHash).toBe(A.candidates[0].canonicalContentHash);expect(f.writes).toHaveBeenCalledOnce();
  const evidence=await f.resolver().resolve({ownerUserId:f.b.id,projectId:f.B.project.id,candidate:B.candidates[0]});expect(evidence?.content).toContain('SHARED_DAYFLOW_OBSERVATION');
  const indexed=db.prepare('SELECT owner_user_id,source_id FROM agent_memory WHERE source=?').all('obsidian-memory');expect(indexed).toEqual([{owner_user_id:f.a.id,source_id:B.candidates[0].canonicalSourceKey}]);
  expect(await new AgentMemoryRepository().findBySourceIdsAsync('obsidian-memory',[B.candidates[0].canonicalSourceKey],f.b.id)).toEqual([]); // generic memory ACL is unchanged
  const dependencies=new DayflowReceivingContextRepository(db);expect(dependencies.append(f.B.binding,B.candidates)).toBe(true);expect(dependencies.finalAdmissionCurrent(f.B.binding,B.candidates)).toBe(true);
  expect(dependencies.append({...f.B.binding,ownerUserId:f.a.id},B.candidates)).toBe(false);
  expect(dependencies.append({...f.B.binding,sdkSessionId:f.A.binding.sdkSessionId},B.candidates)).toBe(false);
  expect(dependencies.append({...f.B.binding,sdkTurnId:'borrowed:turn'},B.candidates)).toBe(false);
 });

 it('device-d2: another own project and reconstructed service use the same shared source without a grant',async()=>{
  const f=await fixture(),other=f.receiver(f.a.id,'another-own-project');f.service.dispose();const restarted=f.build();
  for(const recipient of [f.B,other]){
   const page=await restarted.service.readQualifiedEvidence({...recipient.scope,limit:3000});expect(page.status).toBe('available');expect(page.candidates).toHaveLength(1);
   expect(await f.resolver(restarted.service).resolve({ownerUserId:recipient.scope.ownerUserId,projectId:recipient.project.id,candidate:page.candidates[0]})).toMatchObject({content:expect.stringContaining('SHARED_DAYFLOW_OBSERVATION')});
  }
  expect(f.writes).toHaveBeenCalledOnce();
 });

 it('device-d3: B revokes the shared grant for A and B, including a canonical lookup pending across revocation/restart',async()=>{
  const f=await fixture(),page=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000});expect(page.candidates).toHaveLength(1);
  const memory=new AgentMemoryRepository(),entered=defer(),release=defer(),find=memory.findBySourceIdsAsync.bind(memory);
  vi.spyOn(memory,'findBySourceIdsAsync').mockImplementation(async(...args)=>{const result=await find(...args);entered.resolve();await release.promise;return result;});
  const attempt=f.resolver(f.service,memory).resolve({ownerUserId:f.b.id,projectId:f.B.project.id,candidate:page.candidates[0]});await entered.promise;
  f.service.revokeAuthenticatedSourceConsent(f.B.scope);release.resolve();expect(await attempt).toBeNull();
  // The live process retains the deliberate sticky revocation fence. Both
  // pages are empty; only a reconstructed process reports not_configured.
  for(const recipient of [f.A,f.B])expect(await f.service.readQualifiedEvidence(recipient.scope)).toMatchObject({status:'unavailable',candidates:[],references:[]});
  expect(f.authority.activeScope()).toBeNull();expect(f.store.read().sourceConsent?.revokedAt).toBeDefined();
  f.service.dispose();const restarted=f.build();for(const recipient of [f.A,f.B])expect(await restarted.service.readQualifiedEvidence(recipient.scope)).toMatchObject({status:'not_configured',candidates:[],references:[]});
 });

 it('device-d4: B regrant reattests existing bytes and original owner without recreating the canonical note or reviving old history',async()=>{
  const f=await fixture(),before=await f.service.readQualifiedEvidence({...f.A.scope,limit:3000}),old=before.candidates[0],entry=f.ledger.currentEntries()[0];
  const notePath=join(f.memoryDir,old.canonicalSourceKey.replace(/^memory\//,'')),bytes=readFileSync(notePath);
  f.service.revokeAuthenticatedSourceConsent(f.B.scope);f.service.grantAuthenticatedSourceConsent(f.B.scope);
  expect(f.service.isDeviceSourceCandidateCurrent(old)).toBe(false);
  const preview=await f.service.previewDate('2026-11-05');await f.service.commit(preview.token,preview.candidates.map(candidate=>candidate.candidateId));
  const page=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000});expect(page.status).toBe('available');expect(page.candidates[0].reference.canonicalId).toBe(entry.memoryId);
  expect(hash(readFileSync(notePath))).toBe(hash(bytes));expect(f.writes.mock.calls.at(-1)?.[1]?.requireExisting).toBe(true);
  expect(db.prepare('SELECT owner_user_id FROM agent_memory WHERE source_id=?').get(old.canonicalSourceKey)).toEqual({owner_user_id:f.a.id});
  expect(f.service.isDeviceSourceCandidateCurrent(old)).toBe(false);expect(await f.resolver().resolve({ownerUserId:f.b.id,projectId:f.B.project.id,candidate:page.candidates[0]})).not.toBeNull();
 });

 it('device-d5: persisted legacy proof stays account/project-scoped until explicit retirement and exact existing-note reattestation',async()=>{
  const f=await fixture(true);expect((await f.service.readQualifiedEvidence(f.B.scope)).status).toBe('unavailable');
  const legacy=f.store.read().sourceConsent!;f.service.grantAuthenticatedSourceConsent(f.B.scope);
  expect(f.ledger.isSourceConsentGenerationRevoked(legacy.consentGeneration)).toBe(true);expect(f.store.read().retiredSourceConsents).toContainEqual(legacy);
  expect((await f.service.readQualifiedEvidence(f.B.scope)).candidates).toHaveLength(0);
  const preview=await f.service.previewDate('2026-11-05');await f.service.commit(preview.token,preview.candidates.map(candidate=>candidate.candidateId));
  const page=await f.service.readQualifiedEvidence(f.B.scope);expect(page.status).toBe('available');expect(page.candidates).toHaveLength(1);
  expect(f.writes.mock.calls.at(-1)?.[1]?.requireExisting).toBe(true);
 });

 it('device-d6: failed durable revoke remains closed across service reconstruction',async()=>{
  const f=await fixture(),write=vi.spyOn(f.store,'write').mockImplementation(()=>{throw new Error('Synthetic durable failure');});
  expect(()=>f.service.revokeAuthenticatedSourceConsent(f.B.scope)).toThrow();write.mockRestore();f.service.dispose();const restarted=f.build();
  for(const recipient of [f.A,f.B])expect((await restarted.service.readQualifiedEvidence(recipient.scope)).status).toBe('not_configured');expect(f.authority.activeScope()).toBeNull();
 });

 it.each(['owner','namespace','file','index'] as const)('device-d7: exact shared source %s tampering cannot authorize canonical content',async kind=>{
  const f=await fixture(),page=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000});expect(page.candidates).toHaveLength(1);const candidate=structuredClone(page.candidates[0]);
  if(kind==='owner')candidate.sourceProvenance={...candidate.sourceProvenance!,canonicalOwnerUserId:f.b.id};
  if(kind==='namespace')candidate.reference.namespace='foreign:device';
  if(kind==='file'){const file=join(f.memoryDir,candidate.canonicalSourceKey.replace(/^memory\//,''));writeFileSync(file,readFileSync(file,'utf8')+'\nSynthetic replacement');}
  if(kind==='index')db.prepare('UPDATE agent_memory SET owner_user_id=? WHERE source_id=?').run(f.b.id,candidate.canonicalSourceKey);
  expect(await f.resolver().resolve({ownerUserId:f.b.id,projectId:f.B.project.id,candidate})).toBeNull();
 });

 it('device-d8: current device grant produces recipient-owned coordinator metadata without treating observations as task completion',async()=>{
  const f=await fixture(),adapter=createDayflowCoordinatorReferenceAdapter({reader:()=>f.service,authority:()=>f.authority});
  const context=await adapter.read({ownerUserId:f.b.id,projectId:f.B.project.id,conversationId:'own:coordinator-b',now:new Date(NOW)});
  expect(context).toMatchObject({availability:'available',complete:true,authoritative:true,items:[{state:'active'}]});expect(JSON.stringify(context)).not.toContain('SHARED_DAYFLOW_OBSERVATION');expect(JSON.stringify(context)).not.toContain('criterionState');
 });

 it('device-d10: real minute cadence renews the shared source receipt without recreating the canonical import',async()=>{
  const f=await fixture(),before=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000});expect(before.candidates).toHaveLength(1);
  const first=before.candidates[0],bytes=readFileSync(join(f.memoryDir,first.canonicalSourceKey.replace(/^memory\//,'')));
  // Use the actual existing node-cron minute job and its exposed server
  // callback seam. Empty actual SQLite schedule rows mean no task dispatch;
  // the non-local scheduler branch does not probe or launch an engine.
  const {env}=await import('../config/env');vi.spyOn(env,'agentLocal','get').mockReturnValue(false);vi.stubEnv('RHYTHM_LOCAL_SMOKE','0');
  const {startAgentSchedulerJob}=await import('../services/agentSchedulerService');
  const pendingTicks=new Set<Promise<void>>();let ticks=0;
  const job=startAgentSchedulerJob({onOneShotWorkstreamTick:()=>{
   ticks++;const tick=f.service.renewQualifiedEvidenceOnSchedulerTick();pendingTicks.add(tick);
   void tick.then(()=>pendingTicks.delete(tick),()=>pendingTicks.delete(tick));return tick;
  }});
  expect(job).not.toBeNull();
  try{
   await job!.boot;const bootTicks=ticks;expect(bootTicks).toBe(1);
   await vi.advanceTimersByTimeAsync(16*60_000);await Promise.all([...pendingTicks]);expect(ticks-bootTicks).toBeGreaterThanOrEqual(16);
   const after=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000});expect(after.status).toBe('available');expect(after.candidates).toHaveLength(1);
   expect(Date.parse(after.candidates[0].reference.expiresAt)).toBeGreaterThan(Date.now());expect(after.candidates[0].reference.expiresAt).not.toBe(first.reference.expiresAt);
   expect(after.candidates[0].reference.canonicalId).toBe(first.reference.canonicalId);expect(after.candidates[0].canonicalContentHash).toBe(hash(bytes));
   expect(f.writes.mock.calls.slice(1).every(call=>call[1]?.requireExisting===true)).toBe(true);expect(f.writes.mock.calls.length).toBeGreaterThan(1);
   expect(db.prepare('SELECT count(*) AS count FROM agent_memory WHERE source=?').get('obsidian-memory')).toEqual({count:1});
   expect(db.prepare('SELECT count(*) AS count FROM agent_scheduled_tasks').get()).toEqual({count:0});
   expect(db.prepare('SELECT count(*) AS count FROM pending_claude_triggers').get()).toEqual({count:0});
  }finally{job?.stop();await Promise.allSettled([...pendingTicks]);vi.unstubAllEnvs();}
 });


 it('device-d11: a canonical write with lost receipt cannot be adopted by a new grant actor through pending replay after derived-index loss',async()=>{
  const f=await fixture(),journal=new Database(f.journalPath);
  journal.prepare("INSERT INTO timeline_cards VALUES(2,?,?,'Pending source','PENDING_CANONICAL_OBSERVATION','','work','','{}',0)").run(NOW/1000-900,NOW/1000-600);journal.close();
  const write=f.writes.getMockImplementation()!;let landed:{path:string;id:string}|undefined,lost=false;
  f.writes.mockImplementation(async(input,options)=>{const receipt=await write(input,options);if(input.content.includes('PENDING_CANONICAL_OBSERVATION')&&!lost){landed={path:receipt.path,id:receipt.id};lost=true;throw new Error('Synthetic lost receipt after actual canonical write');}return receipt;});
  const preview=await f.service.previewDate('2026-11-05');await f.service.commit(preview.token,preview.candidates.map(candidate=>candidate.candidateId));
  expect(landed).toBeDefined();const pending=f.ledger.currentEntries().find(entry=>entry.memoryId===landed!.id)!;expect(pending.pendingCreateAt).toBeDefined();
  const notePath=join(f.memoryDir,landed!.path.replace(/^memory\//,'')),bytes=readFileSync(notePath);
  db.prepare('DELETE FROM agent_memory WHERE source=? AND source_id=?').run('obsidian-memory',landed!.path);
  f.service.revokeAuthenticatedSourceConsent(f.B.scope);f.service.grantAuthenticatedSourceConsent(f.B.scope);
  const calls=f.writes.mock.calls.length,replay=await f.service.previewDate('2026-11-05'),selection=replay.candidates.filter(candidate=>candidate.summary.includes('PENDING_CANONICAL_OBSERVATION'));expect(selection).toHaveLength(1);await f.service.commit(replay.token,selection.map(candidate=>candidate.candidateId));
  expect(f.writes).toHaveBeenCalledTimes(calls); // no createOnly reindex under B
  expect(hash(readFileSync(notePath))).toBe(hash(bytes));expect(db.prepare('SELECT count(*) AS count FROM agent_memory WHERE source_id=?').get(landed!.path)).toEqual({count:0});
  const retained=f.ledger.currentEntries().find(entry=>entry.memoryId===landed!.id)!;expect(retained.pendingCreateAt).toBeDefined();expect(retained.sourceProvenance).toMatchObject({canonicalOwnerUserId:f.a.id,canonicalProjectId:f.A.project.id});
  expect((await f.service.readQualifiedEvidence({...f.B.scope,limit:3000})).candidates.some(candidate=>candidate.reference.canonicalId===landed!.id)).toBe(false);
 });


 it('device-d12: the same current grant safely recovers a landed pending canonical note after exact derived-index loss',async()=>{
  const f=await fixture(),journal=new Database(f.journalPath);
  journal.prepare("INSERT INTO timeline_cards VALUES(3,?,?,'Recoverable source','SAME_GRANT_PENDING_OBSERVATION','','work','','{}',0)").run(NOW/1000-400,NOW/1000-200);journal.close();
  const write=f.writes.getMockImplementation()!;let landed:{path:string;id:string}|undefined,lost=false;
  f.writes.mockImplementation(async(input,options)=>{const receipt=await write(input,options);if(input.content.includes('SAME_GRANT_PENDING_OBSERVATION')&&!lost){landed={path:receipt.path,id:receipt.id};lost=true;throw new Error('Synthetic same-grant lost receipt');}return receipt;});
  const preview=await f.service.previewDate('2026-11-05');await f.service.commit(preview.token,preview.candidates.map(candidate=>candidate.candidateId));expect(landed).toBeDefined();
  const pending=f.ledger.currentEntries().find(entry=>entry.memoryId===landed!.id)!;expect(pending.pendingCreateAt).toBeDefined();
  const grant=f.store.read().sourceConsent!,file=join(f.memoryDir,landed!.path.replace(/^memory\//,'')),bytes=readFileSync(file);db.prepare('DELETE FROM agent_memory WHERE source=? AND source_id=?').run('obsidian-memory',landed!.path);
  const calls=f.writes.mock.calls.length,replay=await f.service.previewDate('2026-11-05'),selection=replay.candidates.filter(candidate=>candidate.summary.includes('SAME_GRANT_PENDING_OBSERVATION'));expect(selection).toHaveLength(1);
  await f.service.commit(replay.token,selection.map(candidate=>candidate.candidateId));expect(f.writes).toHaveBeenCalledTimes(calls+1);
  expect(f.store.read().sourceConsent!.consentGeneration).toBe(grant.consentGeneration);expect(hash(readFileSync(file))).toBe(hash(bytes));
  expect(db.prepare('SELECT owner_user_id FROM agent_memory WHERE source_id=?').get(landed!.path)).toEqual({owner_user_id:f.a.id});
  const recovered=f.ledger.currentEntries().find(entry=>entry.memoryId===landed!.id)!;expect(recovered.pendingCreateAt).toBeUndefined();expect(recovered.sourceProvenance).toMatchObject({canonicalOwnerUserId:f.a.id,canonicalProjectId:f.A.project.id});
  const page=await f.service.readQualifiedEvidence({...f.B.scope,limit:3000}),candidate=page.candidates.find(candidate=>candidate.reference.canonicalId===landed!.id);expect(candidate).toBeDefined();
  expect(await f.resolver().resolve({ownerUserId:f.b.id,projectId:f.B.project.id,candidate:candidate!})).toMatchObject({content:expect.stringContaining('SAME_GRANT_PENDING_OBSERVATION')});
 });

 it('device-d9: private recipient revocation during the actual active-tool await retires tool, final and provider release without revoking the shared source',async()=>{
  const f=await fixture(),projects=new ProjectsRepository(),sessions=new AgentSessionsRepository(),cwd=join(root,'private-recipient');mkdirSync(cwd);
  const project=projects.insert({name:'Private receiving workspace',cwd,ownerUserId:f.a.id,icon:null,vcs:{vcsRoot:null,vcsBranch:null,vcsDirty:false,vcsCheckedAt:null}});
  projects.setMember(project.id,f.a.id,f.b.id,true);
  db.prepare('UPDATE agent_sessions SET project_id=?,cwd=? WHERE id=?').run(project.id,cwd,f.B.session.id);
  const binding={...f.B.binding,projectId:project.id},scope=resolveAuthenticatedDayflowConsentScope(f.b.id,{schemaVersion:1,action:'grant',sessionId:f.B.session.id,projectId:project.id},sessions,projects)!.scope;
  const page=await f.service.readQualifiedEvidence({...scope,limit:3000});expect(page.candidates).toHaveLength(1);
  const records=new DayflowReceivingContextRepository(db);expect(records.append(binding,page.candidates)).toBe(true);expect(records.providerSessionScope(binding.sdkSessionId)).not.toBeNull();
  const {DayflowReceivingContextAuthorityService}=await import('../services/dayflow_receiving_context_authority');
  const verified={context:{sdkSessionId:binding.sdkSessionId,turnId:binding.sdkTurnId,toolCallId:'tool:private-receiver',agentName:'fixture-agent'}} as import('../security/trusted_mcp_call').VerifiedTrustedMcpCall;
  const active={sdkSessionId:binding.sdkSessionId,assistantId:binding.sdkTurnId,toolCallId:'tool:private-receiver',agentName:'fixture-agent',toolName:'rhythm_recent_dayflow_summaries',userMessageId:binding.sdkUserMessageId} as import('../services/opencode_client_service').ManagedActiveToolCall;
  const engine={getCurrentTrustedMcpToolCall:vi.fn(async()=>active)},authority=new DayflowReceivingContextAuthorityService({records,engine});
  const auth={user:f.b} as import('../middleware/auth_middleware').AuthContext;
  expect(await authority.resolve(auth,verified,'rhythm_recent_dayflow_summaries')).toMatchObject({ownerUserId:f.b.id,projectId:project.id});
  const entered=defer(),release=defer();engine.getCurrentTrustedMcpToolCall.mockImplementation(async()=>{entered.resolve();await release.promise;return active;});
  const attempt=authority.resolve(auth,verified,'rhythm_recent_dayflow_summaries');await entered.promise;projects.setMember(project.id,f.a.id,f.b.id,false);release.resolve();
  expect(await attempt).toBeNull();expect(records.activeSessionScope(binding.sdkSessionId)).toBeNull();expect(records.resolve(binding)).toBeNull();expect(records.finalAdmissionCurrent(binding,page.candidates)).toBe(false);expect(records.providerSessionScope(binding.sdkSessionId)).toBeNull();
  expect(resolveAuthenticatedDayflowConsentScope(f.b.id,{schemaVersion:1,action:'grant',sessionId:f.B.session.id,projectId:project.id},sessions,projects)).toBeNull();
  expect(f.authority.activeScope()).not.toBeNull(); // source is shared; recipient access was retired independently
  expect(records.activeSessionScope(f.A.binding.sdkSessionId)).not.toBeNull(); // unchanged legacy receiving scope remains valid
 });

});
