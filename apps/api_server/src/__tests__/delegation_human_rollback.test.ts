/** Exact delegation adapter contracts; no model, engine or installer transport. */
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrations';
import { getDb, setDb } from '../database/db';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { createHumanApplierFixture, type HumanApplierFixture } from './helpers/org_proposal_human_applier_fixture';
import { orgProposalRollbackView } from '../security/org_proposal_rollback_authority';
import { revertProposal } from '../services/org_proposal_apply';
import { applyApprovedProposalAsync } from '../services/org_proposal_apply_service';
import { writeAgentProfileFile, agentProfileProjectionBytesEquivalent } from '../services/opencode_agent_writer';
const { failProjection } = vi.hoisted(() => ({ failProjection: { value: false } }));
vi.mock('../services/agent_profile_projection_service', async importOriginal => {
 const real=await importOriginal<typeof import('../services/agent_profile_projection_service')>();
 return {...real,projectAgentProfileAfterWrite:(config: Parameters<typeof real.projectAgentProfileAfterWrite>[0],cause: Parameters<typeof real.projectAgentProfileAfterWrite>[1])=>
   failProjection.value?{kind:'blocked',revision:config.revision}:real.projectAgentProfileAfterWrite(config,cause)};
});
vi.mock('../services/opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,reloadConfig:vi.fn(async()=>true)}}));
let db:Database.Database, previous:ReturnType<typeof setDb>, h:HumanApplierFixture;
let configs:AgentConfigsRepository, proposals:AgentOrgProposalsRepository;
beforeEach(async()=>{
 vi.stubEnv('VITEST','');vi.stubEnv('NODE_ENV','development');
 db=new Database(':memory:');runMigrations(db);previous=setDb(db);
 h=await createHumanApplierFixture();await h.registerAll();configs=new AgentConfigsRepository();proposals=new AgentOrgProposalsRepository();failProjection.value=false;
});
afterEach(()=>{h.dispose();setDb(previous);db.close();vi.unstubAllEnvs();vi.restoreAllMocks();});
const raw=(id:string)=>db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(id);
async function landed(kind:'grant-delegation'|'expand-delegation'='grant-delegation',prior:string|null=null){
 const manager=configs.insert({id:'delegation-manager',label:'Exact delegation manager',icon:'x',isAgent:true,isManager:true,systemPrompt:'Preserve this manager body.',modelProvider:'openai',modelId:'fixture-model',allowedDelegatesJson:prior});
 configs.insert({id:'specialist',label:'Specialist',icon:'x',isAgent:true,systemPrompt:'Specialist task.'});
 configs.insert({id:'existing',label:'Existing specialist',icon:'x',isAgent:true,systemPrompt:'Existing task.'});
 const file=join(h.home,'.config','opencode','agents',`${manager.id}.md`);
 expect(writeAgentProfileFile(manager)).toBe('written'); const priorFile=readFileSync(file);
 const p=await h.persist({kind,risk:'high',ownerUserId:h.actorId,title:'Exact delegation grant',targetRef:`agent_config:${manager.id}`,
   changeJson:JSON.stringify({agentConfigId:manager.id,allowed_delegates_json:{add:['specialist']}})});
 const result=await h.apply(p);expect(result.postApplyTarget).toEqual({profileId:manager.id,changeType:'tool'});
 expect(JSON.parse(result.beforeSnapshotJson!)).toEqual({agentConfigId:manager.id,field:'allowedDelegatesJson',priorValue:prior});
 expect(readFileSync(file,'utf8')).toContain('specialist');
 const applied=(await proposals.findByIdAsync(p.id))!;
 if(applied.status==='applied') await proposals.updateStatusAsync(p.id,'measuring');
 return {p:(await proposals.findByIdAsync(p.id))!,file,priorFile,managerId:manager.id};
}
function view(p:Awaited<ReturnType<typeof landed>>['p']){return orgProposalRollbackView(p,{id:h.actorId,role:'admin'});}
async function tampered(row:Awaited<ReturnType<typeof landed>>,snapshot:unknown,change?:unknown){
 db.prepare('UPDATE agent_org_proposals SET before_snapshot_json=?,change_json=?,revision=revision+1 WHERE id=?').run(JSON.stringify(snapshot),change===undefined?row.p.changeJson:JSON.stringify(change),row.p.id);
 const current=(await proposals.findByIdAsync(row.p.id))!;expect(view(current).humanRollbackChallenge).toBeNull();
 expect(view(current).rollbackUnavailableReason).toMatch(/^rollback-/);expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe('["specialist"]');
}
describe('delegation exact signed restoration',()=>{
 it('delegation-c1: grant restores the exact unset NULL roster after a separate displayed human decision',async()=>{
  const row=await landed();expect(view(row.p).rollbackReview).toMatchObject({field:'allowedDelegatesJson',currentValue:'["specialist"]',restoredValue:null});
  const authority=await h.human.rollbackAuthority(row.p);expect(await revertProposal(row.p,{rollbackAuthority:authority})).toBe('reverted');
  expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBeNull();expect(agentProfileProjectionBytesEquivalent(readFileSync(row.file,'utf8'),row.priorFile.toString('utf8'))).toBe(true);
  expect((await proposals.findByIdAsync(row.p.id))?.status).toBe('reverted');expect(await revertProposal(row.p,{rollbackAuthority:authority})).toBe('human-approval-required');
 });
 it('delegation-c2: expansion restores the exact prior JSON bytes, not an inferred empty roster',async()=>{
  const prior='[ "existing" ]';const row=await landed('expand-delegation',prior);expect(view(row.p).rollbackReview).toMatchObject({restoredValue:prior});
  expect(await revertProposal(row.p,{rollbackAuthority:await h.human.rollbackAuthority(row.p)})).toBe('reverted');
  expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe(prior);expect(agentProfileProjectionBytesEquivalent(readFileSync(row.file,'utf8'),row.priorFile.toString('utf8'))).toBe(true);
 });
 it('delegation-c3: unattended rollback cannot change exact target, file or proposal',async()=>{
  const row=await landed();const target=configs.getById(row.managerId),bytes=readFileSync(row.file),proposal=raw(row.p.id);
  expect(await revertProposal(row.p)).toBe('human-approval-required');expect(configs.getById(row.managerId)).toEqual(target);expect(readFileSync(row.file)).toEqual(bytes);expect(raw(row.p.id)).toEqual(proposal);
 });
 it('delegation-c4: a serializable fake token cannot restore',async()=>{
  const row=await landed();expect(await revertProposal(row.p,{rollbackAuthority:{kind:'org-proposal-rollback-authority'}})).toBe('human-approval-required');expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe('["specialist"]');
 });
 it('delegation-c5: actual current postimage must equal prior plus the exact reviewed additions',async()=>{
  const row=await landed();configs.update(row.managerId,{allowedDelegatesJson:'["existing","specialist"]'});expect(view(row.p).humanRollbackChallenge).toBeNull();expect(view(row.p).rollbackUnavailableReason).toBe('rollback-current-postimage-changed');
 });
 it('delegation-c6: object-shaped prior roster never receives a generic JSON restoration exception',async()=>{
  const row=await landed();await tampered(row,{agentConfigId:row.managerId,field:'allowedDelegatesJson',priorValue:'{"specialist":true}'});
 });
 it('delegation-c7: change and snapshot must name the exact same manager',async()=>{
  const row=await landed();await tampered(row,{agentConfigId:'other-manager',field:'allowedDelegatesJson',priorValue:null});
 });
 it('delegation-c8: undeclared change fields cannot acquire delegation authority',async()=>{
  const row=await landed();await tampered(row,JSON.parse(row.p.beforeSnapshotJson!),{...JSON.parse(row.p.changeJson!),configPatch:{field:'system_prompt',value:'unreviewed'}});
 });
 it('delegation-c9: malformed additions never acquire restoration authority',async()=>{
  const row=await landed();await tampered(row,JSON.parse(row.p.beforeSnapshotJson!),{agentConfigId:row.managerId,allowed_delegates_json:{add:['specialist',7]}});
 });
 it('delegation-c10: an extra forged postimage in the legacy snapshot cannot override derivation',async()=>{
  const row=await landed();await tampered(row,{...JSON.parse(row.p.beforeSnapshotJson!),expectedAppliedValue:'["specialist"]'});
 });
 it('delegation-c11: target ABA retires an otherwise valid signed grant',async()=>{
  const row=await landed();const token=await h.human.rollbackAuthority(row.p);configs.update(row.managerId,{allowedDelegatesJson:'[]'});configs.update(row.managerId,{allowedDelegatesJson:'["specialist"]'});const target=configs.getById(row.managerId);
  expect(await revertProposal(row.p,{rollbackAuthority:token})).toBe('conflict');expect(configs.getById(row.managerId)).toEqual(target);
 });
 it('delegation-c12: independent file edits after the human signature are retained',async()=>{
  const row=await landed();const token=await h.human.rollbackAuthority(row.p);writeFileSync(row.file,'Independent human file.\n');expect(await revertProposal(row.p,{rollbackAuthority:token})).toBe('conflict');expect(readFileSync(row.file,'utf8')).toBe('Independent human file.\n');expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe('["specialist"]');
 });
 it('delegation-c13: proposal material retirement after signing cannot be overwritten',async()=>{
  const row=await landed();const token=await h.human.rollbackAuthority(row.p);db.prepare('UPDATE agent_org_proposals SET change_json=?,revision=revision+1 WHERE id=?').run('{"changed":true}',row.p.id);const current=raw(row.p.id);
  expect(await revertProposal(row.p,{rollbackAuthority:token})).toBe('conflict');expect(raw(row.p.id)).toEqual(current);expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe('["specialist"]');
 });
 it('delegation-c14: active database retirement after signing refuses before writes',async()=>{
  const row=await landed();const token=await h.human.rollbackAuthority(row.p);const other=new Database(':memory:');setDb(other);
  try{expect(await revertProposal(row.p,{rollbackAuthority:token})).toBe('conflict');}finally{setDb(db);other.close();}expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe('["specialist"]');
 });
 it('delegation-c15: a missing actual profile file offers no rollback challenge',async()=>{
  const row=await landed();const {renameSync}=await import('node:fs');renameSync(row.file,row.file+'.retained');expect(existsSync(row.file)).toBe(false);expect(view(row.p).humanRollbackChallenge).toBeNull();expect(view(row.p).rollbackUnavailableReason).toBe('rollback-missing-file-preimage-adapter-required');
 });
 it('delegation-c16: a divergent current canonical file offers no rollback challenge',async()=>{
  const row=await landed();writeFileSync(row.file,readFileSync(row.file,'utf8')+'\nIndependent extra content.\n');expect(view(row.p).humanRollbackChallenge).toBeNull();expect(view(row.p).rollbackUnavailableReason).toBe('rollback-profile-projection-divergent');
 });
 it('delegation-c17: a blocked postapply projection is held with exact snapshot and no enrollment',async()=>{
  const row=await landed();const before=readFileSync(row.file);configs.insert({id:'second',label:'Second',icon:'x',isAgent:true,systemPrompt:'Second task.'});
  const p=await h.persist({kind:'expand-delegation',risk:'high',ownerUserId:h.actorId,title:'Second addition',targetRef:`agent_config:${row.managerId}`,changeJson:JSON.stringify({agentConfigId:row.managerId,allowed_delegates_json:{add:['second']}})});
  failProjection.value=true;const finalizePostApply=vi.fn(async()=>{throw new Error('Held projection must not enroll');});
  const result=await applyApprovedProposalAsync({proposal:p,authority:await h.human.authority(p),decidedByUserId:h.actorId,finalizePostApply,measure:vi.fn(async()=> 'skipped' as const)});
  expect(result).toMatchObject({kind:'reconciliation-required',durable:true});expect(finalizePostApply).not.toHaveBeenCalled();
  expect(configs.getById(row.managerId)?.allowedDelegatesJson).toBe('["specialist","second"]');expect(readFileSync(row.file)).toEqual(before);
  expect(JSON.parse((await proposals.findByIdAsync(p.id))!.beforeSnapshotJson!)).toEqual({agentConfigId:row.managerId,field:'allowedDelegatesJson',priorValue:'["specialist"]'});
 });
 it('delegation-c18: actual target SQL postimage drift aborts the approval transaction before projection',async()=>{
  const row=await landed();configs.insert({id:'second',label:'Second',icon:'x',isAgent:true,systemPrompt:'Second task.'});const target=configs.getById(row.managerId),bytes=readFileSync(row.file);
  db.exec("CREATE TRIGGER change_delegation_postimage AFTER UPDATE OF allowed_delegates_json ON agent_configs WHEN NEW.id='delegation-manager' BEGIN UPDATE agent_configs SET system_prompt='Trigger drift' WHERE id=NEW.id; END");
  const p=await h.persist({kind:'expand-delegation',risk:'high',ownerUserId:h.actorId,title:'Fenced addition',targetRef:`agent_config:${row.managerId}`,changeJson:JSON.stringify({agentConfigId:row.managerId,allowed_delegates_json:{add:['second']}})});
  await expect(applyApprovedProposalAsync({proposal:p,authority:await h.human.authority(p),decidedByUserId:h.actorId,measure:async()=> 'skipped'})).rejects.toThrow(/delegation.*postimage/i);
  expect(configs.getById(row.managerId)).toEqual(target);expect(readFileSync(row.file)).toEqual(bytes);expect((await proposals.findByIdAsync(p.id))?.status).toBe('failed');
 });
});
