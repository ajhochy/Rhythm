/** Actual HTTP/SQLite fence contracts; no engine/provider or native-projection claim. */
import Database from 'better-sqlite3';
import express from 'express';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false,
  listSkills: vi.fn(async () => []), reloadSkills: vi.fn(async () => undefined), reloadConfig: vi.fn(async () => undefined) },
  opencodeSessionMap: new Map<string, string>() }));
let db: Database.Database, previous: Database.Database | null, root: string, baseUrl: string, close: (() => Promise<void>) | undefined;
let owner: number, foreign: number, sourceId: string, configId: string, headers: Record<string,string>, human: OrgProposalRouteHuman;
let repo: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
let configs: import('../repositories/agent_configs_repository').AgentConfigsRepository;
beforeEach(async () => {
  vi.resetModules(); root=realpathSync(mkdtempSync(join(realpathSync(tmpdir()),'queued-source-fence-')));
  mkdirSync(join(root,'skills')); vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR',join(root,'skills')); vi.stubEnv('AGENT_LOCAL','true');
  vi.doMock('../services/org_proposal_measure',async original=>({...await original<typeof import('../services/org_proposal_measure')>(),measureProposal:vi.fn(async()=>undefined)}));
  const { runMigrations }=await import('../database/migrations');const { setDb }=await import('../database/db');
  db=new Database(':memory:');runMigrations(db);previous=setDb(db);
  const { UsersRepository }=await import('../repositories/users_repository');const { SessionsRepository }=await import('../repositories/sessions_repository');
  owner=new UsersRepository().create({name:'Queue owner',email:'queue-owner@example.invalid',role:'admin'}).id;
  foreign=new UsersRepository().create({name:'Foreign source owner',email:'foreign-source@example.invalid'}).id;
  const account=await new SessionsRepository().createAsync(owner);human=await createOrgProposalRouteHuman();headers={Authorization:`Bearer ${account.token}`,...human.capabilityHeader};
  const { AgentConfigsRepository }=await import('../repositories/agent_configs_repository');configs=new AgentConfigsRepository();
  // A disabled non-agent target exercises real DB scope lifecycle and its actual
  // not-applicable projection branch, without an engine or native file promise.
  configId=configs.insert({label:'Queue fence target',icon:'shield',enabled:false,isAgent:false,
    systemPrompt:'OLD',allowedSkillsJson:'["before"]'}).id;
  const { AgentSessionsRepository }=await import('../repositories/agent_sessions_repository');
  sourceId=new AgentSessionsRepository().insert({agentKind:'codex',taskId:null,profileId:configId as never,ownerUserId:owner,cwd:root,name:'Immutable queue source'}).id;
  const { AgentOrgProposalsRepository }=await import('../repositories/agent_org_proposals_repository');repo=new AgentOrgProposalsRepository(db);
  const {registerAllProposalAppliers}=await import('../services/org_proposal_appliers_wiring');registerAllProposalAppliers();
  const {default:router}=await import('../routes/org_proposals_routes');const {errorHandler}=await import('../middleware/error_handler');
  const app=express();app.use(express.json());app.use('/agent-org-proposals',router);app.use(errorHandler);({baseUrl,close}=await startTestServer(app));
});
afterEach(async()=>{await close?.();human?.restore();const {setDb}=await import('../database/db');setDb(previous??null);db?.close();
  vi.doUnmock('../services/org_proposal_measure');vi.restoreAllMocks();vi.unstubAllEnvs();vi.resetModules();rmSync(root,{recursive:true,force:true});});
async function repair() {
 const {agentOrgProposalToJson}=await import('../models/agent_org_proposal');const config=configs.getById(configId)!;
 const original=await repo.createAsync({kind:'refine-config',risk:'high',status:'active',ownerUserId:owner,targetRef:`agent_config:${configId}`,title:'Exact landed source'});
 const proposal=await repo.createAsync({kind:'refine-config',risk:'high',ownerUserId:owner,targetRef:`agent_config:${configId}`,title:'Queued repair',
  changeJson:JSON.stringify({configPatch:{agentConfigId:configId,field:'system_prompt',value:'NEW'}}),
  beforeSnapshotJson:JSON.stringify({agentConfigId:configId,field:'system_prompt',priorValue:'OLD',expectedAppliedValue:'NEW'}),
  provenanceJson:JSON.stringify({source:'post-apply-repair',humanReviewRequired:true,expectedTargetRevision:config.revision,
    originalProposalId:original.id,originalProposalRevision:original.revision,originalProposalOwnerUserId:owner,
    originalProposalTargetRef:original.targetRef,originalProposalDigest:createHash('sha256').update(JSON.stringify(agentOrgProposalToJson(original))).digest('hex')})});
 return {proposal,original,config};
}
async function reuse() {
 const config=configs.getById(configId)!;const proposal=await repo.createAsync({kind:'broaden-scope',risk:'high',ownerUserId:owner,targetRef:`agent_config:${configId}`,title:'Queued exact reuse',
  changeJson:JSON.stringify({agentConfigId:configId,field:'allowedSkillsJson',add:['after']}),
  provenanceJson:JSON.stringify({source:'automatic-skill-reuse',humanReviewRequired:true,sourceSessionId:sourceId,
    expectedSourceOwnerUserId:owner,expectedSourceConfigId:configId,expectedTargetRevision:config.revision,expectedPriorValue:config.allowedSkillsJson})});return{proposal,config};
}
async function approve(proposal:Awaited<ReturnType<typeof repo.createAsync>>) {
 const decision=await human.displayedDecision(baseUrl,headers,proposal.id);return fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/approve`,{
 method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(decision)});
}
function target(){return configs.getById(configId)!;}
function scope(){return target().allowedSkillsJson;}
async function mutateAfterScopeClaim(change:()=>void) {
 const {AgentOrgProposalsRepository}=await import('../repositories/agent_org_proposals_repository');const original=AgentOrgProposalsRepository.prototype.claimScopeApprovedWithSnapshotAsync;
 vi.spyOn(AgentOrgProposalsRepository.prototype,'claimScopeApprovedWithSnapshotAsync').mockImplementation(async function(this:InstanceType<typeof AgentOrgProposalsRepository>,input){
  const claimed=await original.call(this,input);if(claimed)change();return claimed;});
}
async function evidenceCandidate() {
 const {writeManagedSkill}=await import('../services/rhythm_managed_skills');writeManagedSkill({name:'evidence-skill',body:'OLD'});
 const {queueSkillReviewCandidate}=await import('../services/skill_refiner');
 return (await queueSkillReviewCandidate({name:'evidence-skill',priorBody:'OLD',body:'NEW',sourceSessionId:sourceId,source:'fixture'}))!;
}
describe('queued target/source fences at actual HTTP and SQLite writer handoff',()=>{
 it('fence-c1: exact current repair source/target can apply after genuine human confirmation',async()=>{const {proposal}=await repair();expect((await approve(proposal)).status).toBe(200);expect(target().systemPrompt).toBe('NEW');});
 it('fence-c2: changed original owner cannot be freshly blessed by signing the unchanged queued repair',async()=>{const {proposal,original}=await repair();db.prepare('UPDATE agent_org_proposals SET owner_user_id=? WHERE id=?').run(foreign,original.id);
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(target().systemPrompt).toBe('OLD');});
 it('fence-c3: original revision ABA invalidates queued repair even when its visible fields return',async()=>{const {proposal,original}=await repair();db.prepare('UPDATE agent_org_proposals SET revision=revision+2 WHERE id=?').run(original.id);
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(target().systemPrompt).toBe('OLD');});
 it('fence-c4: changed queued target value/revision is not treated as a fresh repair preimage',async()=>{const {proposal}=await repair();configs.update(configId,{systemPrompt:'HUMAN'});expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(target().systemPrompt).toBe('HUMAN');});
 it('fence-c5: actual target-update trigger changing original source rolls both writes back',async()=>{const {proposal,original}=await repair();const before=target();
  db.prepare(`CREATE TRIGGER retire_repair_source BEFORE UPDATE OF system_prompt ON agent_configs WHEN NEW.system_prompt='NEW' BEGIN UPDATE agent_org_proposals SET revision=revision+1 WHERE id='${original.id}'; END`).run();
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(target().systemPrompt).toBe('OLD');expect(target().revision).toBe(before.revision);expect((await repo.findByIdAsync(original.id))?.revision).toBe(original.revision);});
 it('fence-c11: changed original target cannot redirect a queued repair owned by the same human',async()=>{const {proposal,original}=await repair();
  db.prepare('UPDATE agent_org_proposals SET target_ref=? WHERE id=?').run('agent_config:different-source-target',original.id);
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(target().systemPrompt).toBe('OLD');});
 it('fence-c12: unverifiable historical repair provenance remains held instead of being freshly inferred',async()=>{const {proposal}=await repair();const provenance=JSON.parse(proposal.provenanceJson!);
  delete provenance.originalProposalDigest;delete provenance.originalProposalRevision;
  db.prepare('UPDATE agent_org_proposals SET provenance_json=? WHERE id=?').run(JSON.stringify(provenance),proposal.id);
  expect((await approve((await repo.findByIdAsync(proposal.id))!)).status).toBeGreaterThanOrEqual(400);expect(target().systemPrompt).toBe('OLD');});
 it('fence-c6: exact source and queued scope pair can commit under genuine human confirmation',async()=>{const{proposal}=await reuse();expect((await approve(proposal)).status).toBe(200);expect(JSON.parse(scope()!)).toEqual(['before','after']);});
 it('fence-c7: changed source owner after awaited scope claim prevents the target transaction',async()=>{const{proposal,config}=await reuse();await mutateAfterScopeClaim(()=>db.prepare('UPDATE agent_sessions SET owner_user_id=? WHERE id=?').run(foreign,sourceId));
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(scope()).toBe(config.allowedSkillsJson);expect(target().revision).toBe(config.revision);});
 it('fence-c8: target revision ABA after preparation/claim cannot replace queued frozen revision',async()=>{const{proposal,config}=await reuse();await mutateAfterScopeClaim(()=>db.prepare('UPDATE agent_configs SET revision=revision+2 WHERE id=?').run(configId));
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(scope()).toBe(config.allowedSkillsJson);expect(target().revision).toBe(config.revision+2);});
 it('fence-c9: target bytes changed after claim preserve the human scope rather than merge again',async()=>{const{proposal}=await reuse();await mutateAfterScopeClaim(()=>configs.update(configId,{allowedSkillsJson:'["human"]'}));
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(scope()).toBe('["human"]');});
 it('fence-c10: source owner changed by actual scope UPDATE trigger rolls target and source back atomically',async()=>{const{proposal,config}=await reuse();
  db.prepare(`CREATE TRIGGER retire_reuse_source BEFORE UPDATE OF allowed_skills_json ON agent_configs WHEN NEW.allowed_skills_json LIKE '%after%' BEGIN UPDATE agent_sessions SET owner_user_id=${foreign} WHERE id='${sourceId}'; END`).run();
  expect((await approve(proposal)).status).toBeGreaterThanOrEqual(400);expect(scope()).toBe(config.allowedSkillsJson);expect(target().revision).toBe(config.revision);expect(db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(sourceId)).toEqual({owner_user_id:owner});});
 it('fence-c13: transferred candidate source starts no judge even while proposal owner is unchanged',async()=>{const p=await evidenceCandidate();const {evaluateHarvestedDrafts}=await import('../services/harvested_skill_evaluator');
  db.prepare('UPDATE agent_sessions SET owner_user_id=? WHERE id=?').run(foreign,sourceId);const scorer=vi.fn(async()=>({score:99,reason:'Must not score'}));
  await evaluateHarvestedDrafts({ownerUserId:owner,proposalsRepo:repo,scorer});expect(scorer).not.toHaveBeenCalled();expect((await repo.findByIdAsync(p.id))?.revision).toBe(p.revision);});
 it('fence-c14: paused candidate judge cannot land evidence or continue after source transfer',async()=>{const p=await evidenceCandidate();const {evaluateHarvestedDrafts}=await import('../services/harvested_skill_evaluator');
  let release!:(score:{score:number;reason:string})=>void;const wait=new Promise<{score:number;reason:string}>(r=>{release=r;});const scorer=vi.fn(()=>wait);
  const run=evaluateHarvestedDrafts({ownerUserId:owner,proposalsRepo:repo,scorer});await vi.waitFor(()=>expect(scorer).toHaveBeenCalledTimes(1));
  db.prepare('UPDATE agent_sessions SET owner_user_id=? WHERE id=?').run(foreign,sourceId);release({score:99,reason:'Late foreign-source evidence'});await run;
  expect((await repo.findByIdAsync(p.id))?.revision).toBe(p.revision);expect((await repo.findByIdAsync(p.id))?.provenanceJson).toBe(p.provenanceJson);
  await evaluateHarvestedDrafts({ownerUserId:owner,proposalsRepo:repo,scorer});expect(scorer).toHaveBeenCalledTimes(1);});
 it('fence-c15: actual evidence metadata trigger transfer rolls back source and score and is not retried',async()=>{const p=await evidenceCandidate();const {evaluateHarvestedDrafts}=await import('../services/harvested_skill_evaluator');
  db.prepare(`CREATE TRIGGER retire_candidate_evidence BEFORE UPDATE OF provenance_json ON agent_org_proposals WHEN NEW.id='${p.id}' BEGIN UPDATE agent_sessions SET owner_user_id=${foreign} WHERE id='${sourceId}'; END`).run();
  const scorer=vi.fn(async()=>({score:99,reason:'Reviewed while source was owned'}));await evaluateHarvestedDrafts({ownerUserId:owner,proposalsRepo:repo,scorer});
  expect((await repo.findByIdAsync(p.id))?.revision).toBe(p.revision);expect((await repo.findByIdAsync(p.id))?.provenanceJson).toBe(p.provenanceJson);
  expect(db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(sourceId)).toEqual({owner_user_id:owner});
  await evaluateHarvestedDrafts({ownerUserId:owner,proposalsRepo:repo,scorer});expect(scorer).toHaveBeenCalledTimes(1);});

});
