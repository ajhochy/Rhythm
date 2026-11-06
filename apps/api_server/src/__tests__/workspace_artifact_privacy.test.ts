import Database from 'better-sqlite3';
import express from 'express';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';

const byteBoundary=vi.hoisted(()=>({streams:new Map<string,import('node:stream').Readable>(),opened:new Map<string,()=>void>()}));
vi.mock('node:fs',async importOriginal=>{
 const actual=await importOriginal<typeof import('node:fs')>();
 return {...actual,createReadStream:(file:Parameters<typeof actual.createReadStream>[0],options?:Parameters<typeof actual.createReadStream>[1])=>{
  const stream=byteBoundary.streams.get(String(file));if(stream){byteBoundary.opened.get(String(file))?.();return stream;}return actual.createReadStream(file,options);
 }};
});
vi.mock('../services/opencode_engine',()=>({opencodeClient:{deleteSession:vi.fn(async()=>true),removeWorktree:vi.fn(async()=>true)},opencodeSessionMap:new Map<string,string>()}));
const deferred=<T=void>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return{promise,resolve};};

describe('private workspace artifact composition',()=>{
 let db:Database.Database,previous:Database.Database|null,root:string,baseUrl:string,close:(()=>Promise<void>)|undefined;
 let A:{id:number;token:string},B:typeof A,C:typeof A;
 let projects:import('../repositories/projects_repository').ProjectsRepository,sessions:import('../repositories/agent_sessions_repository').AgentSessionsRepository,designs:import('../repositories/agent_designs_repository').AgentDesignsRepository,store:import('../services/media_artifact_store').MediaArtifactStore;
 let project:import('../models/project').Project,a:import('../models/agent_session').AgentSession,b:typeof a;
 let aFile:string,bFile:string,legacyFile:string,mediaA:import('../services/media_artifact_store').MediaArtifact,mediaB:typeof mediaA;
 const pending=new Set<Promise<Response>>(),aborters=new Set<AbortController>(),releases:Array<()=>void>=[];
 const headers=(actor?:typeof A)=>({'Content-Type':'application/json',...(actor?{Authorization:`Bearer ${actor.token}`}:{})});
 const request=(url:string,actor?:typeof A,method='GET',body?:unknown)=>{
  const abort=new AbortController();aborters.add(abort);
  const result=fetch(baseUrl+url,{method,headers:{...headers(actor),'X-Rhythm-Project-ID':project.id},signal:abort.signal,...(body===undefined?{}:{body:JSON.stringify(body)})});pending.add(result);
  const settled=()=>{pending.delete(result);aborters.delete(abort);};void result.then(settled,settled);return result;
 };
 const revoke=()=>request(`/projects/${project.id}/members/${B.id}`,A,'DELETE');
 beforeEach(async()=>{
  vi.restoreAllMocks();vi.resetAllMocks();vi.resetModules();byteBoundary.streams.clear();byteBoundary.opened.clear();
  root=mkdtempSync(path.join(tmpdir(),'workspace-artifact-privacy-'));vi.stubEnv('HOME',root);vi.stubEnv('DB_CLIENT','sqlite');vi.stubEnv('AGENT_LOCAL','true');vi.stubEnv('ARTIFACT_STORAGE_ROOT',path.join(root,'media'));
  const {runMigrations}=await import('../database/migrations'),{setDb}=await import('../database/db');db=new Database(':memory:');db.pragma('foreign_keys=ON');runMigrations(db);previous=setDb(db);
  const {UsersRepository}=await import('../repositories/users_repository'),{SessionsRepository}=await import('../repositories/sessions_repository'),{ProjectsRepository}=await import('../repositories/projects_repository'),{AgentSessionsRepository}=await import('../repositories/agent_sessions_repository'),{AgentDesignsRepository}=await import('../repositories/agent_designs_repository'),{MediaArtifactStore}=await import('../services/media_artifact_store');
  const users=new UsersRepository(),auth=new SessionsRepository();const actors=[];for(const label of ['Owner A','Member B','Other C']){const user=users.create({name:label,email:`${label.replaceAll(' ','-')}@example.invalid`});actors.push({id:user.id,token:(await auth.createAsync(user.id)).token});}[A,B,C]=actors;
  projects=new ProjectsRepository();sessions=new AgentSessionsRepository();designs=new AgentDesignsRepository();store=new MediaArtifactStore();
  const cwd=path.join(root,'Downloads','Rhythm Studio','private-project');mkdirSync(cwd,{recursive:true});project=projects.insert({name:'Private project',cwd,ownerUserId:A.id,icon:null,vcs:{vcsRoot:null,vcsBranch:null,vcsDirty:false,vcsCheckedAt:null}});projects.setMember(project.id,A.id,B.id,true);
  a=sessions.insert({agentKind:'claude-code',taskId:null,cwd,projectId:project.id,ownerUserId:A.id,name:'A private conversation'});b=sessions.insert({agentKind:'claude-code',taskId:null,cwd,projectId:project.id,ownerUserId:B.id,name:'B private conversation'});sessions.setSdkSessionId(a.id,'sdk:artifact-a');sessions.setSdkSessionId(b.id,'sdk:artifact-b');a=sessions.findById(a.id)!;b=sessions.findById(b.id)!;
  aFile=path.join(cwd,'a.png');bFile=path.join(cwd,'b.png');legacyFile=path.join(root,'Downloads','Rhythm Studio','legacy.png');writeFileSync(aFile,'A_PRIVATE_IMAGE');writeFileSync(bFile,'B_PRIVATE_IMAGE');writeFileSync(legacyFile,'LEGACY_IMAGE');
  mediaA=await store.registerGeneratedMediaFile({filePath:aFile,project:project.id,session:a.id});mediaB=await store.registerGeneratedMediaFile({filePath:bFile,project:project.id,session:b.id});
  const {opencodeClient,opencodeSessionMap}=await import('../services/opencode_engine');Object.assign(opencodeClient,{deleteSession:vi.fn(async()=>true),removeWorktree:vi.fn(async()=>true)});opencodeSessionMap.clear();opencodeSessionMap.set(a.id,a.sdkSessionId!);opencodeSessionMap.set(b.id,b.sdkSessionId!);
  const {streamBridge}=await import('../services/opencode_stream_bridge');vi.spyOn(streamBridge,'stopStream').mockImplementation(()=>undefined);
  const {mediaArtifactsRouter}=await import('../routes/media_artifacts_routes'),{default:agentDesignsRouter}=await import('../routes/agentDesignsRoutes'),{projectsRouter}=await import('../routes/projects_routes'),{agentSessionsRouter}=await import('../routes/agent_sessions_routes'),{errorHandler}=await import('../middleware/error_handler');
  const app=express();app.use(express.json());app.use('/artifacts',mediaArtifactsRouter);app.use('/agent-designs',agentDesignsRouter);app.use('/projects',projectsRouter);app.use('/agent-sessions',agentSessionsRouter);app.use(errorHandler);({baseUrl,close}=await startTestServer(app));
 });
 afterEach(async()=>{
  for(const release of releases.splice(0))release();for(const source of byteBoundary.streams.values())source.destroy();
  const deadline=setTimeout(()=>{for(const abort of aborters)abort.abort();},1500);try{await Promise.allSettled([...pending]);}finally{clearTimeout(deadline);for(const abort of aborters)abort.abort();aborters.clear();}
  await close?.();const {setDb}=await import('../database/db');setDb(previous);db.close();rmSync(root,{recursive:true,force:true});vi.restoreAllMocks();vi.unstubAllEnvs();vi.resetModules();
 });
 const seedDesign=(sessionId:string|null,filePath:string|null=aFile)=>designs.createAsync({title:'PRIVATE_DESIGN_SENTINEL',provider:'local',artifactType:'png',...(filePath?{filePath}:{artifactUrl:'https://example.invalid/private-output.png'}),...(sessionId?{sessionId}:{})});

 it('artifact-p1: project membership never grants another owner Gallery metadata, bytes or pin writes',async()=>{
  expect(((await(await request('/artifacts',A)).json()) as Array<{id:string}>).map((row:{id:string})=>row.id)).toEqual([mediaA.id]);
  expect(((await(await request('/artifacts',B)).json()) as Array<{id:string}>).map((row:{id:string})=>row.id)).toEqual([mediaB.id]);
  for(const [actor,artifact] of [[undefined,mediaA],[B,mediaA],[A,mediaB],[C,mediaB]] as const){expect((await request(`/artifacts/${artifact.id}`,actor)).status).toBe(404);expect((await request(`/artifacts/${artifact.id}/pin`,actor,'PATCH',{pinned:true})).status).toBe(404);}
  const own=await request(`/artifacts/${mediaA.id}`,A);expect(own.status).toBe(200);expect(await own.text()).toBe('A_PRIVATE_IMAGE');expect((await request(`/artifacts/${mediaB.id}/pin`,B,'PATCH',{pinned:true})).status).toBe(200);
  expect(await store.findProjectArtifact(mediaA.id,project.id)).toMatchObject({pinned:false});
 });

 it('artifact-p2: revocation retires own Gallery discovery, list, byte and pin access while owner remains admitted',async()=>{
  expect((await request('/artifacts/projects',B)).status).toBe(200);expect((await revoke()).status).toBe(204);
  expect(await(await request('/artifacts/projects',B)).json()).toEqual([]);expect(await(await request('/artifacts',B)).json()).toEqual([]);
  expect((await request(`/artifacts/${mediaB.id}`,B)).status).toBe(404);expect((await request(`/artifacts/${mediaB.id}/pin`,B,'PATCH',{pinned:true})).status).toBe(404);
  expect(await store.findProjectArtifact(mediaB.id,project.id)).toMatchObject({pinned:false});expect((await request(`/artifacts/${mediaA.id}`,A)).status).toBe(200);
 });

 it('artifact-p3: private orphan, NULL owner and wrong-project canonical mappings fail closed; known legacy orphan bytes retain policy',async()=>{
  const nullOwner=sessions.insert({agentKind:'claude-code',taskId:null,cwd:project.cwd,projectId:project.id,ownerUserId:null,name:'unowned'});
  for(const [id,session,scope] of [['orphan','missing:session',project.id],['nullowner',nullOwner.id,project.id],['mismatch',a.id,'legacy:project']] as const){db.prepare('INSERT INTO media_artifacts(id,project,session,mime,size,checksum,created_at,storage_key,pinned) VALUES(?,?,?,?,?,?,?,?,0)').run(id,scope,session,mediaA.mime,mediaA.size,mediaA.checksum,mediaA.createdAt,mediaA.storageKey);for(const actor of [undefined,A,B]){const result=await fetch(`${baseUrl}/artifacts/${id}`,{headers:{...headers(actor),'X-Rhythm-Project-ID':scope}});expect(result.status).toBe(404);}}
  const legacy=await store.registerGeneratedMediaFile({filePath:legacyFile,project:'legacy:project',session:'missing:legacy'});const response=await fetch(`${baseUrl}/artifacts/${legacy.id}`,{headers:{'X-Rhythm-Project-ID':'legacy:project'}});expect(response.status).toBe(200);expect(await response.text()).toBe('LEGACY_IMAGE');
 });

 it('artifact-p4: design metadata, mutations and local/remote previews require the actual session owner even for a project member',async()=>{
  const local=await seedDesign(a.id),remote=await seedDesign(a.id,null);
  for(const design of [local,remote])for(const actor of [undefined,B,C]){expect((await request(`/agent-designs/${design.id}`,actor)).status).toBe(404);expect((await request(`/agent-designs/${design.id}`,actor,'PATCH',{title:'stolen'})).status).toBe(404);expect((await request(`/agent-designs/${design.id}`,actor,'DELETE')).status).toBe(404);}
  expect(JSON.stringify(await(await request('/agent-designs',B)).json())).not.toContain('PRIVATE_DESIGN_SENTINEL');expect(JSON.stringify(await(await request('/agent-designs')).json())).not.toContain('PRIVATE_DESIGN_SENTINEL');expect((await request(`/agent-designs/${local.id}/artifact`,B)).status).toBe(404);
  expect((await request(`/agent-designs/${local.id}`,A,'PATCH',{title:'Owner edited'})).status).toBe(200);expect((await request(`/agent-designs/${local.id}/artifact`,A)).status).toBe(200);
 });

 it('artifact-p5: private-file creation cannot manufacture a global orphan or borrow another owner session',async()=>{
  const before=db.prepare('SELECT count(*) AS count FROM agent_designs').get();
  for(const [actor,sessionId] of [[undefined,undefined],[A,undefined],[B,a.id],[A,'missing:session']] as const){expect((await request('/agent-designs',actor,'POST',{title:'Invalid private draft',provider:'local',localPath:aFile,...(sessionId?{sessionId}:{})})).status).toBe(404);}
  expect(db.prepare('SELECT count(*) AS count FROM agent_designs').get()).toEqual(before);
  expect((await request('/agent-designs',A,'POST',{title:'Owned private design',provider:'local',localPath:aFile,sessionId:a.id})).status).toBe(201);
  expect((await request('/agent-designs',undefined,'POST',{title:'Manual legacy design',provider:'local',localPath:legacyFile})).status).toBe(201);
 });

 it('artifact-p6: a revocation across actual design lookup await blocks metadata and a subsequent SQL mutation',async()=>{
  const design=await seedDesign(b.id,bFile),before=db.prepare('SELECT * FROM agent_designs WHERE id=?').get(design.id);
  const {AgentDesignsRepository}=await import('../repositories/agent_designs_repository');const original=AgentDesignsRepository.prototype.findByIdAsync,entered=deferred(),release=deferred();releases.push(()=>release.resolve());
  vi.spyOn(AgentDesignsRepository.prototype,'findByIdAsync').mockImplementation(async function(this: import('../repositories/agent_designs_repository').AgentDesignsRepository,id){const row=await original.call(this,id);if(id===design.id){entered.resolve();await release.promise;}return row;});
  const patch=request(`/agent-designs/${design.id}`,B,'PATCH',{title:'Late private mutation'});await Promise.race([entered.promise,patch.then(()=>{throw new Error('Request settled before owned lookup suspension');})]);await revoke();release.resolve();expect((await patch).status).toBe(404);expect(db.prepare('SELECT * FROM agent_designs WHERE id=?').get(design.id)).toEqual(before);
 });

 it('artifact-p7: pin authorization is repeated after its actual metadata lookup await before SQL',async()=>{
  const {MediaArtifactStore}=await import('../services/media_artifact_store');const original=MediaArtifactStore.prototype.findProjectArtifact,entered=deferred(),release=deferred();releases.push(()=>release.resolve());
  vi.spyOn(MediaArtifactStore.prototype,'findProjectArtifact').mockImplementation(async function(this: import('../services/media_artifact_store').MediaArtifactStore,id,scope){const row=await original.call(this,id,scope);if(id===mediaB.id){entered.resolve();await release.promise;}return row;});
  const patch=request(`/artifacts/${mediaB.id}/pin`,B,'PATCH',{pinned:true});await Promise.race([entered.promise,patch.then(()=>{throw new Error('Pin settled before owned lookup suspension');})]);await revoke();release.resolve();expect((await patch).status).toBe(404);expect(db.prepare('SELECT pinned FROM media_artifacts WHERE id=?').get(mediaB.id)).toEqual({pinned:0});
 });

 it('artifact-p8: a live private media stream closes on actual HTTP revocation before a queued later chunk can leak',async()=>{
  const first=Buffer.from('FIRST_PRIVATE_CHUNK'),second=Buffer.from('SECOND_MUST_BE_HELD');writeFileSync(bFile,Buffer.concat([first,second]));const media=await store.registerGeneratedMediaFile({filePath:bFile,project:project.id,session:b.id});
  const source=new Readable({read(){}}),opened=deferred(),storage=store.resolveStoragePath(media.storageKey);byteBoundary.streams.set(storage,source);byteBoundary.opened.set(storage,()=>opened.resolve());
  const {appEvents}=await import('../utils/app_events'),listeners=appEvents.listenerCount('workspace.project_access_revoked');
  const reading=request(`/artifacts/${media.id}`,B);await Promise.race([opened.promise,reading.then(()=>{throw new Error('HTTP stream settled before controlled owned source opened');})]);source.push(first);const response=await reading;expect(response.status).toBe(200);const reader=response.body!.getReader();
  try{let received=Buffer.alloc(0);while(received.length<first.length){const part=await reader.read();expect(part.done).toBe(false);received=Buffer.concat([received,Buffer.from(part.value!)]);}expect(received.toString()).toBe(first.toString());expect((await revoke()).status).toBe(204);source.push(second);source.push(null);const rest=await reader.read().catch(()=>({done:true,value:undefined}));expect(rest.done).toBe(true);expect(rest.value).toBeUndefined();await vi.waitFor(()=>expect(appEvents.listenerCount('workspace.project_access_revoked')).toBe(listeners));}finally{await reader.cancel().catch(()=>{});}
 });

 it('artifact-p9: thumbnail generation await cannot expose a poster after membership loss',async()=>{
  const video=path.join(project.cwd,'private.mp4'),poster=path.join(root,'owned-poster.png');writeFileSync(video,'synthetic-video');writeFileSync(poster,'PRIVATE_POSTER');const design=await designs.createAsync({title:'Private video',provider:'local',artifactType:'mp4',filePath:video,sessionId:b.id});
  const artifacts=await import('../services/agent_design_artifacts'),entered=deferred(),release=deferred<string>();releases.push(()=>release.resolve(poster));vi.spyOn(artifacts,'generateLocalVideoPoster').mockImplementation(async()=>{entered.resolve();return release.promise;});
  const reading=request(`/agent-designs/${design.id}/thumbnail`,B);await Promise.race([entered.promise,reading.then(()=>{throw new Error('Thumbnail settled before owned OS boundary');})]);await revoke();release.resolve(poster);const response=await reading;expect(response.status).toBe(404);expect(await response.text()).not.toContain('PRIVATE_POSTER');
 });

 it('artifact-p10: private referenced session deletion holds before SDK/stream effects and leaves the project anchor protected',async()=>{
  const {opencodeClient}=await import('../services/opencode_engine'),{streamBridge}=await import('../services/opencode_stream_bridge');await seedDesign(a.id,null);
  expect((await request(`/agent-sessions/${a.id}/hard`,A,'DELETE')).status).toBe(409);expect(opencodeClient.deleteSession).not.toHaveBeenCalled();expect(streamBridge.stopStream).not.toHaveBeenCalled();expect(sessions.findById(a.id)).not.toBeNull();expect((await request(`/projects/${project.id}`,A,'DELETE')).status).toBe(409);
 });

 it('artifact-p11: direct private and atomic bulk deletion hold, while ordinary legacy and cleared own records delete normally',async()=>{
  const legacyCwd=path.join(root,'legacy-workspace');mkdirSync(legacyCwd);const legacy=sessions.insert({agentKind:'claude-code',taskId:null,cwd:legacyCwd,ownerUserId:A.id,name:'Legacy deletable'});db.prepare("UPDATE agent_sessions SET status='closed',created_at='2020-01-01T00:00:00.000Z' WHERE id IN (?,?)").run(a.id,legacy.id);
  expect(()=>sessions.deleteById(a.id)).toThrow();expect(()=>sessions.deleteOlderThan('2021-01-01T00:00:00.000Z')).toThrow();expect(sessions.findById(a.id)).not.toBeNull();expect(sessions.findById(legacy.id)).not.toBeNull();
  db.prepare('DELETE FROM media_artifacts WHERE session=? OR session=?').run(a.id,a.sdkSessionId);db.prepare('DELETE FROM agent_designs WHERE session_id=? OR session_id=?').run(a.id,a.sdkSessionId);
  expect(sessions.deleteOlderThan('2021-01-01T00:00:00.000Z')).toBe(2);expect(sessions.findById(a.id)).toBeNull();expect(sessions.findById(legacy.id)).toBeNull();
 });

 it('artifact-p12: global folder mutation cannot unfile or rename another private owner artifacts',async()=>{
  const design=await seedDesign(a.id),folder=await designs.createFolderAsync('Manual folder');await designs.updateAsync(design.id,{folderId:folder.id});
  expect((await request(`/agent-designs/folders/${folder.id}`,B,'PATCH',{name:'Foreign changed'})).status).toBe(404);expect((await request(`/agent-designs/folders/${folder.id}`,B,'DELETE')).status).toBe(404);
  expect(await designs.findByIdAsync(design.id)).toMatchObject({folderId:folder.id});expect(await designs.findFolderAsync(folder.id)).toMatchObject({name:'Manual folder'});
  expect((await request(`/agent-designs/folders/${folder.id}`,A,'DELETE')).status).toBe(204);expect(await designs.findByIdAsync(design.id)).toMatchObject({folderId:null});
 });

 it('artifact-p13: design insert completed before revoke is retained truthfully but no later registration or response exposure occurs',async()=>{
  const {AgentDesignsRepository}=await import('../repositories/agent_designs_repository'),{MediaArtifactStore}=await import('../services/media_artifact_store');const original=AgentDesignsRepository.prototype.createAsync,entered=deferred(),release=deferred();releases.push(()=>release.resolve());
  vi.spyOn(AgentDesignsRepository.prototype,'createAsync').mockImplementation(async function(this: import('../repositories/agent_designs_repository').AgentDesignsRepository,input){const result=await original.call(this,input);entered.resolve();await release.promise;return result;});const registration=vi.spyOn(MediaArtifactStore.prototype,'registerGeneratedMediaFile');
  const creating=request('/agent-designs',B,'POST',{title:'Authorized before revoke',provider:'local',localPath:bFile,sessionId:b.id});await Promise.race([entered.promise,creating.then(()=>{throw new Error('Create settled before owned insert boundary');})]);await revoke();release.resolve();expect((await creating).status).toBe(404);expect(registration).not.toHaveBeenCalled();expect(db.prepare('SELECT count(*) AS count FROM agent_designs WHERE title=?').get('Authorized before revoke')).toEqual({count:1});
 });

 it('artifact-p14: changed durable design/session binding after lookup cannot authorize a mutation from an old snapshot',async()=>{
  const design=await seedDesign(b.id,bFile),{AgentDesignsRepository}=await import('../repositories/agent_designs_repository');const original=AgentDesignsRepository.prototype.findByIdAsync,entered=deferred(),release=deferred();releases.push(()=>release.resolve());
  vi.spyOn(AgentDesignsRepository.prototype,'findByIdAsync').mockImplementation(async function(this: import('../repositories/agent_designs_repository').AgentDesignsRepository,id){const result=await original.call(this,id);if(id===design.id){entered.resolve();await release.promise;}return result;});
  const patch=request(`/agent-designs/${design.id}`,B,'PATCH',{title:'Stale owner write'});await Promise.race([entered.promise,patch.then(()=>{throw new Error('Update settled before owned binding suspension');})]);db.prepare('UPDATE agent_designs SET session_id=? WHERE id=?').run(a.id,design.id);release.resolve();expect((await patch).status).toBe(404);expect(db.prepare('SELECT title,session_id FROM agent_designs WHERE id=?').get(design.id)).toEqual({title:'PRIVATE_DESIGN_SENTINEL',session_id:a.id});
 });

 it('artifact-p15: private deletion preflight includes SDK-keyed references before recursive engine deletion',async()=>{
  db.prepare('UPDATE media_artifacts SET session=? WHERE id=?').run(a.sdkSessionId,mediaA.id);await seedDesign(a.sdkSessionId,null);const {opencodeClient}=await import('../services/opencode_engine');
  expect((await request(`/agent-sessions/${a.id}/hard`,A,'DELETE')).status).toBe(409);expect(opencodeClient.deleteSession).not.toHaveBeenCalled();expect(()=>sessions.deleteById(a.id)).toThrow();
 });

 it('artifact-p16: an actual recorded private worktree path cannot be used for an unbound global design',async()=>{
  const worktree=path.join(root,'Downloads','Rhythm Studio','actual-worktree');mkdirSync(worktree);db.prepare('UPDATE agent_sessions SET worktree_path=? WHERE id=?').run(worktree,a.id);const file=path.join(worktree,'worktree-image.png');writeFileSync(file,'PRIVATE_WORKTREE_IMAGE');
  const before=db.prepare('SELECT count(*) AS count FROM agent_designs').get();expect((await request('/agent-designs',A,'POST',{title:'Unbound worktree design',provider:'local',localPath:file})).status).toBe(404);expect(db.prepare('SELECT count(*) AS count FROM agent_designs').get()).toEqual(before);
  expect((await request('/agent-designs',A,'POST',{title:'Owned worktree design',provider:'local',localPath:file,sessionId:a.id})).status).toBe(201);
 });

 it('artifact-p17: current private owner keeps exact range bytes and status while another owner remains denied',async()=>{
  const response=await fetch(`${baseUrl}/artifacts/${mediaA.id}`,{headers:{...headers(A),'X-Rhythm-Project-ID':project.id,Range:'bytes=0-0'}});expect(response.status).toBe(206);expect(response.headers.get('Content-Range')).toBe(`bytes 0-0/${mediaA.size}`);expect(await response.text()).toBe('A');
  expect((await fetch(`${baseUrl}/artifacts/${mediaA.id}`,{headers:{...headers(B),'X-Rhythm-Project-ID':project.id,Range:'bytes=0-0'}})).status).toBe(404);
 });


 it('artifact-p18: synchronous private attachment registration cannot forge an orphan or outlive membership',async()=>{
  const before=db.prepare('SELECT count(*) AS count FROM media_artifacts').get();expect(()=>store.registerAttachmentBytesSync({bytes:Buffer.from('UNBOUND_PRIVATE_ATTACHMENT'),mime:'image/png',project:project.id,session:'missing:session'})).toThrow();expect(db.prepare('SELECT count(*) AS count FROM media_artifacts').get()).toEqual(before);
  const attachment=store.registerAttachmentBytesSync({bytes:Buffer.from('OWNED_PRIVATE_ATTACHMENT'),mime:'image/png',project:project.id,session:b.id});expect((await request(`/artifacts/${attachment.id}`,B)).status).toBe(200);expect((await request(`/artifacts/${attachment.id}`,A)).status).toBe(404);
  await revoke();expect(()=>store.registerAttachmentBytesSync({bytes:Buffer.from('REVOKED_ATTACHMENT'),mime:'image/png',project:project.id,session:b.id})).toThrow();
 });

 it('artifact-p19: a known SDK input is persisted as actual local identity and remains private after SDK rotation',async()=>{
  const response=await request('/agent-designs',A,'POST',{title:'Canonical source identity',provider:'local',artifactUrl:'https://example.invalid/sdk-output.png',sessionId:a.sdkSessionId});expect(response.status).toBe(201);const design=await response.json() as {id:string;sessionId:string};expect(design.sessionId).toBe(a.id);
  const media=await store.registerGeneratedMediaFile({filePath:aFile,project:project.id,session:a.sdkSessionId!});expect(media.session).toBe(a.id);
  sessions.setSdkSessionId(a.id,'sdk:rotated-artifact-a');expect((await request(`/agent-designs/${design.id}`,A)).status).toBe(200);expect((await request(`/agent-designs/${design.id}`,B)).status).toBe(404);expect((await request(`/artifacts/${media.id}`,A)).status).toBe(200);expect((await request(`/artifacts/${media.id}`,B)).status).toBe(404);
 });

 it('artifact-p20: recursive SDK deletion is held by an actual descendant private artifact before the root stream stops',async()=>{
  db.prepare('DELETE FROM media_artifacts WHERE session=?').run(a.id);const child=sessions.insert({agentKind:'claude-code',taskId:null,cwd:project.cwd,projectId:project.id,ownerUserId:A.id,parentSessionId:a.id,name:'Owned descendant'});sessions.setSdkSessionId(child.id,'sdk:artifact-child');await seedDesign(child.id,null);
  const {opencodeClient}=await import('../services/opencode_engine'),{streamBridge}=await import('../services/opencode_stream_bridge');expect((await request(`/agent-sessions/${a.id}/hard`,A,'DELETE')).status).toBe(409);expect(opencodeClient.deleteSession).not.toHaveBeenCalled();expect(streamBridge.stopStream).not.toHaveBeenCalled();expect(sessions.findById(child.id)).not.toBeNull();
 });


 it('artifact-p21: forbidden private create paths do not disclose existence through validation errors',async()=>{
  for(const localPath of [aFile,path.join(project.cwd,'not-present.png')])for(const actor of [undefined,B]){
   const response=await request('/agent-designs',actor,'POST',{title:'Private path probe',provider:'local',localPath,sessionId:a.id});expect(response.status).toBe(404);
  }
 });


 it('artifact-p22: a stored private project remains private even when its session cwd is elsewhere and artifact project is forged legacy',async()=>{
  const cwd=path.join(root,'elsewhere');mkdirSync(cwd);db.prepare('UPDATE agent_sessions SET cwd=? WHERE id=?').run(cwd,a.id);
  db.prepare('INSERT INTO media_artifacts(id,project,session,mime,size,checksum,created_at,storage_key,pinned) VALUES(?,?,?,?,?,?,?,?,0)').run('outside-cwd-mismatch','legacy:forged',a.id,mediaA.mime,mediaA.size,mediaA.checksum,mediaA.createdAt,mediaA.storageKey);
  for(const actor of [undefined,A,B])expect((await fetch(`${baseUrl}/artifacts/outside-cwd-mismatch`,{headers:{...headers(actor),'X-Rhythm-Project-ID':'legacy:forged'}})).status).toBe(404);
  await expect(store.registerGeneratedMediaFile({filePath:legacyFile,project:'legacy:forged',session:a.id})).rejects.toThrow();
 });


 it('artifact-p23: exact existing private SDK-keyed anchors are preserved as local IDs before an SDK rotation',async()=>{
  const design=await seedDesign(a.sdkSessionId,null);db.prepare('UPDATE media_artifacts SET session=? WHERE id=?').run(a.sdkSessionId,mediaA.id);
  const old=a.sdkSessionId;sessions.setSdkSessionId(a.id,'sdk:reconnected-private');
  expect(db.prepare('SELECT session_id FROM agent_designs WHERE id=?').get(design.id)).toEqual({session_id:a.id});expect(db.prepare('SELECT session FROM media_artifacts WHERE id=?').get(mediaA.id)).toEqual({session:a.id});expect(sessions.findById(a.id)?.sdkSessionId).toBe('sdk:reconnected-private');
  expect((await request(`/agent-designs/${design.id}`,B)).status).toBe(404);expect((await request(`/agent-designs/${design.id}`,A)).status).toBe(200);expect(old).not.toBe(a.id);
 });

 it.each(['anchor','sdk'] as const)('artifact-p24: %s SQL-trigger mutation rolls back full anchor and SDK postimages',async stage=>{
  const design=await seedDesign(a.sdkSessionId,null);const beforeSession=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id),beforeDesigns=db.prepare('SELECT * FROM agent_designs ORDER BY id').all(),beforeMedia=db.prepare('SELECT * FROM media_artifacts ORDER BY id').all();
  let reached=0;db.function('record_artifact_rotation_fault',()=>{reached++;return 0;});
  if(stage==='anchor')db.exec(`CREATE TRIGGER artifact_rotation_fault AFTER UPDATE OF session_id ON agent_designs WHEN NEW.id='${design.id}' BEGIN SELECT record_artifact_rotation_fault(); UPDATE agent_designs SET title='TRIGGER_CHANGED_PRIVATE_TITLE' WHERE id=NEW.id; END`);
  else db.exec(`CREATE TRIGGER artifact_rotation_fault AFTER UPDATE OF sdk_session_id ON agent_sessions WHEN NEW.id='${a.id}' BEGIN SELECT record_artifact_rotation_fault(); UPDATE media_artifacts SET pinned=1 WHERE id='${mediaA.id}'; END`);
  let error:unknown;try{sessions.setSdkSessionId(a.id,'sdk:trigger-rotation');}catch(caught){error=caught;}expect(error).toMatchObject({statusCode:409});expect(reached).toBe(1);
  expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id)).toEqual(beforeSession);expect(db.prepare('SELECT * FROM agent_designs ORDER BY id').all()).toEqual(beforeDesigns);expect(db.prepare('SELECT * FROM media_artifacts ORDER BY id').all()).toEqual(beforeMedia);
 });

 it('artifact-p25: ambiguous actual old-SDK association holds rotation without anchor or session writes',async()=>{
  await seedDesign(a.sdkSessionId,null);const duplicate=sessions.insert({agentKind:'claude-code',taskId:null,cwd:project.cwd,projectId:project.id,ownerUserId:A.id,name:'Ambiguous actual SDK'});sessions.setSdkSessionId(duplicate.id,a.sdkSessionId!);
  const before=db.prepare('SELECT * FROM agent_sessions ORDER BY id').all(),rows=db.prepare('SELECT * FROM agent_designs ORDER BY id').all();let error:unknown;try{sessions.setSdkSessionId(a.id,'sdk:ambiguous-rotation');}catch(caught){error=caught;}expect(error).toMatchObject({statusCode:409});expect(db.prepare('SELECT * FROM agent_sessions ORDER BY id').all()).toEqual(before);expect(db.prepare('SELECT * FROM agent_designs ORDER BY id').all()).toEqual(rows);
 });

 it('artifact-p26: ordinary legacy SDK-keyed records do not gain owner or local-ID backfill during rotation',async()=>{
  const cwd=path.join(root,'legacy-rotation');mkdirSync(cwd);const legacy=sessions.insert({agentKind:'claude-code',taskId:null,cwd,ownerUserId:A.id,name:'Ordinary legacy'});sessions.setSdkSessionId(legacy.id,'sdk:legacy-before');const design=await seedDesign('sdk:legacy-before',null),before=await designs.findByIdAsync(design.id);sessions.setSdkSessionId(legacy.id,'sdk:legacy-after');expect(await designs.findByIdAsync(design.id)).toEqual(before);expect(sessions.findById(legacy.id)?.sdkSessionId).toBe('sdk:legacy-after');
 });

 it('artifact-p27: canonical private media-key collision holds the complete SDK transition without merging or deleting either record',async()=>{
  await seedDesign(a.sdkSessionId,null);db.prepare('INSERT INTO media_artifacts(id,project,session,mime,size,checksum,created_at,storage_key,pinned) VALUES(?,?,?,?,?,?,?,?,0)').run('sdk-collision',project.id,a.sdkSessionId,mediaA.mime,mediaA.size,mediaA.checksum,mediaA.createdAt,mediaA.storageKey);
  const before=db.prepare('SELECT * FROM media_artifacts ORDER BY id').all(),session=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id),designRows=db.prepare('SELECT * FROM agent_designs ORDER BY id').all();let error:unknown;try{sessions.setSdkSessionId(a.id,'sdk:collision-rotation');}catch(caught){error=caught;}expect(error).toMatchObject({statusCode:409});expect(db.prepare('SELECT * FROM media_artifacts ORDER BY id').all()).toEqual(before);expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id)).toEqual(session);expect(db.prepare('SELECT * FROM agent_designs ORDER BY id').all()).toEqual(designRows);
 });


 // V2: these are real SQLite trigger/context and real controller await seams.
 it.each([
  ['anchor','membership'],['sdk','membership'],['anchor','database'],['sdk','database'],
 ] as const)('artifact-v2-rotation: %s/%s retirement rolls back the complete owned transaction',async(stage,fault)=>{
  const design=await seedDesign(b.sdkSessionId,bFile);
  db.prepare('UPDATE media_artifacts SET session=? WHERE id=?').run(b.sdkSessionId,mediaB.id);
  const {setDb,getDb}=await import('../database/db');
  const snapshot=(handle:Database.Database)=>({
   sessions:handle.prepare('SELECT * FROM agent_sessions ORDER BY id').all(),
   designs:handle.prepare('SELECT * FROM agent_designs ORDER BY id').all(),
   media:handle.prepare('SELECT * FROM media_artifacts ORDER BY id').all(),
   projects:handle.prepare('SELECT * FROM projects ORDER BY id').all(),
   members:handle.prepare('SELECT * FROM workspace_project_members ORDER BY project_id,user_id').all(),
   ownership:handle.prepare('SELECT * FROM mobile_opencode_resource_owners ORDER BY resource_kind,resource_id').all(),
   relay:handle.prepare('SELECT * FROM relay_outbox ORDER BY seq').all(),
  });
  const before=snapshot(db),other=new Database(db.serialize()),otherBefore=snapshot(other);
  let reached=0,error:unknown,retired=false;
  db.function('artifact_retire_context',()=>{reached++;if(fault==='database')setDb(other);return 0;});
  const retirement=fault==='membership'?`DELETE FROM workspace_project_members WHERE project_id='${project.id}' AND user_id=${B.id};`:'';
  if(stage==='anchor')db.exec(`CREATE TRIGGER artifact_context_fault AFTER UPDATE OF session_id ON agent_designs WHEN NEW.id='${design.id}' BEGIN SELECT artifact_retire_context(); ${retirement} END`);
  else db.exec(`CREATE TRIGGER artifact_context_fault AFTER UPDATE OF sdk_session_id ON agent_sessions WHEN NEW.id='${b.id}' BEGIN SELECT artifact_retire_context(); ${retirement} END`);
  try{
   try{sessions.setSdkSessionId(b.id,'sdk:retired-artifact-context');}catch(caught){error=caught;}
   retired=getDb()===other;
   expect(reached).toBe(1);
   expect(error).toMatchObject({statusCode:409});
   expect(retired).toBe(fault==='database');
   expect(snapshot(db)).toEqual(before);
   expect(snapshot(other)).toEqual(otherBefore);
  }finally{setDb(db);other.close();}
 });

 it.each([
  ['sdk','missing'],['sdk','replacement'],['worktree','sdk-changed'],
 ] as const)('artifact-v2-destroy: %s/%s retires the exact deletion anchor before later effects',async(stage,fault)=>{
  // The original no-artifact private session is genuinely deletable. Only its
  // identity changes while the actual external SDK/worktree call is suspended.
  db.prepare('DELETE FROM media_artifacts WHERE session IN (?,?)').run(a.id,a.sdkSessionId);
  const worktree=path.join(root,'owned-deletion-worktree');mkdirSync(worktree);
  db.prepare('UPDATE agent_sessions SET worktree_path=? WHERE id=?').run(worktree,a.id);
  const before=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id) as Record<string,unknown>;
  const {opencodeClient,opencodeSessionMap}=await import('../services/opencode_engine');
  const entered=deferred(),release=deferred();releases.push(()=>release.resolve());
  if(stage==='sdk')vi.mocked(opencodeClient.deleteSession).mockImplementationOnce(async()=>{entered.resolve();await release.promise;return true;});
  else vi.mocked(opencodeClient.removeWorktree).mockImplementationOnce(async()=>{entered.resolve();await release.promise;return true;});
  const deletion=request(`/agent-sessions/${a.id}/hard?removeWorktree=true`,A,'DELETE');
  await Promise.race([entered.promise,deletion.then(()=>{throw new Error('Deletion settled before the actual owned await');})]);
  if(fault==='missing')db.prepare('DELETE FROM agent_sessions WHERE id=?').run(a.id);
  else if(fault==='replacement'){
   db.prepare('DELETE FROM agent_sessions WHERE id=?').run(a.id);
   const replacement={...before,created_at:'2099-01-01T00:00:00.000Z'};
   const columns=Object.keys(replacement);
   db.prepare(`INSERT INTO agent_sessions(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...columns.map(column=>replacement[column as keyof typeof replacement]));
  }else db.prepare('UPDATE agent_sessions SET sdk_session_id=? WHERE id=?').run('sdk:new-deletion-owner-generation',a.id);
  const retained=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id);
  release.resolve();const response=await deletion;
  expect(response.status).toBe(404);
  expect(opencodeClient.deleteSession).toHaveBeenCalledTimes(1);
  expect(opencodeClient.removeWorktree).toHaveBeenCalledTimes(stage==='sdk'?0:1);
  expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id)).toEqual(retained);
  expect(opencodeSessionMap.get(a.id)).toBe(a.sdkSessionId);
 });

 it('artifact-v2-status: a legitimate status update does not retire the immutable deletion anchor',async()=>{
  db.prepare('DELETE FROM media_artifacts WHERE session IN (?,?)').run(a.id,a.sdkSessionId);
  const worktree=path.join(root,'owned-status-worktree');mkdirSync(worktree);
  db.prepare('UPDATE agent_sessions SET worktree_path=? WHERE id=?').run(worktree,a.id);
  const {opencodeClient}=await import('../services/opencode_engine');
  const entered=deferred(),release=deferred();releases.push(()=>release.resolve());
  vi.mocked(opencodeClient.deleteSession).mockImplementationOnce(async()=>{entered.resolve();await release.promise;return true;});
  const deletion=request(`/agent-sessions/${a.id}/hard?removeWorktree=true`,A,'DELETE');
  await Promise.race([entered.promise,deletion.then(()=>{throw new Error('Deletion settled before the status-change seam');})]);
  db.prepare("UPDATE agent_sessions SET status='closed',updated_at='2099-02-01T00:00:00.000Z' WHERE id=?").run(a.id);
  release.resolve();expect((await deletion).status).toBe(204);
  expect(opencodeClient.removeWorktree).toHaveBeenCalledTimes(1);
  expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(a.id)).toBeUndefined();
 });

});
