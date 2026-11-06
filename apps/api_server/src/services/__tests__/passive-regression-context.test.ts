/** Actual SQLite passive evidence contracts; no target writer or provider transport. */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../config/env';
import { getDb, setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { AgentOrgExperimentsRepository } from '../../repositories/agent_org_experiments_repository';
import { measureProposal } from '../org_proposal_measure';
import { createScopeDeltaV2Snapshot } from '../scope_mutation_contract';
let db:Database.Database, previous:ReturnType<typeof setDb>, calibration:boolean;
const extras:Database.Database[]=[];
beforeEach(()=>{db=new Database(':memory:');runMigrations(db);db.exec("INSERT OR IGNORE INTO users(id,name,email) VALUES(1,'Fixture owner','passive-owner@fixture.invalid'),(99,'Competing owner','passive-other@fixture.invalid')");previous=setDb(db);calibration=env.calibrationEnabled;env.calibrationEnabled=true;});
afterEach(()=>{setDb(previous);env.calibrationEnabled=calibration;for(const item of extras.splice(0))item.close();db.close();});
const raw=(connection=db)=>connection.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get('passive-proposal');
const target=()=>db.prepare('SELECT * FROM agent_configs WHERE id=?').get('passive-target');
const observations=(connection=db)=>connection.prepare('SELECT * FROM calibration_observations ORDER BY source_event_id').all();
async function seed(verified=false){
 const configs=new AgentConfigsRepository();configs.insert({id:'passive-target',label:'Passive target',icon:'x',systemPrompt:'Actual unchanged target'});
 const repo=new AgentOrgProposalsRepository();await repo.createAsync({id:'passive-proposal',kind:'refine-config',risk:'low',ownerUserId:1,title:'Actual passive failure',
  changeJson:JSON.stringify({configPatch:{agentConfigId:'passive-target'},sessionIds:['public-synthetic-session'],evidence:[{category:'retry-loop'}]}),
  beforeSnapshotJson:JSON.stringify({agentConfigId:'passive-target',field:'system_prompt',priorValue:'Prior target'}),diagnosisConfidence:0.8,diagnosisConfidenceVersion:'diagnosis-confidence-v1'});
 await repo.updateStatusAsync('passive-proposal','applied');await repo.updateStatusAsync('passive-proposal','measuring');
 if(verified){const p=(await repo.findByIdAsync('passive-proposal'))!;await repo.setOutcomeStatusAtRevisionAsync({proposalId:p.id,expectedRevision:p.revision,outcomeStatus:'verified'});}
 return (await repo.findByIdAsync('passive-proposal'))!;
}
async function experiment(id:string){
 const repo=new AgentOrgExperimentsRepository();const value=await repo.declareAsync({id,proposalId:'passive-proposal',adapter:'single-replay',
  evidenceBundleJson:JSON.stringify({version:'proposal-evidence-v2',sourceEvidence:{sessionIds:['public-synthetic-session'],eventIds:[]},
   counterEvidenceSearch:{query:'q',searchedAt:'2026-08-20T00:00:00.000Z',contradictingCount:0,method:'same-profile-ledger-scan',coverage:1},
   target:{ref:'agent_config:passive-target',hash:'sha256:abc'},expectedOutcome:'better',primaryMetric:{name:'objective-success-rate',direction:'increase'},guardrails:['terminal-error-rate'],
   experimentAdapter:'single-replay',rollbackRule:'restore',generatorVersion:'gen-passive',confidenceCalibrationVersion:'confidence-v1',initialConfidence:0.8,
   detectorVersion:'det-passive',treatmentVersion:'system-prompt-v1',metricVersion:'metric-passive'}),baselineSpecJson:'{}',candidateSpecJson:'{}',assignmentKey:id,
  stoppingRule:{minSamplesPerCohort:1,minEffect:0.1},maxExposure:2});await repo.recordDecisionAsync(value.id,'promote','Recorded before this diagnostic');return value;
}
function otherWithSameRow(){
 const other=new Database(':memory:');runMigrations(other);other.exec("INSERT OR IGNORE INTO users(id,name,email) VALUES(1,'Fixture owner','passive-owner@fixture.invalid'),(99,'Competing owner','passive-other@fixture.invalid')");extras.push(other);const row=raw() as Record<string,unknown>;
 other.prepare(`INSERT INTO agent_org_proposals (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.values(row));return other;
}
const failed=async()=>({status:'failed' as const,reason:'Actual controlled reproduction'});
describe('exact passive regression handoff',()=>{
 it('P01 failed rerun retains target/status/snapshot and stamps only observed diagnostic regression',async()=>{
  const p=await seed(),before=target();expect(await measureProposal(p,{rerunScenario:failed})).toBe('awaiting-human');
  expect(raw()).toMatchObject({status:p.status,before_snapshot_json:p.beforeSnapshotJson,outcome_status:'regressed'});expect(target()).toEqual(before);expect(observations()).toEqual([]);
 });
 it('P02 verified result stays verified with one actual captured experiment observation and no target change',async()=>{
  const p=await seed(true),e=await experiment('first-experiment'),before=target();expect(await measureProposal(p,{rerunScenario:failed})).toBe('awaiting-human');
  const held=(await new AgentOrgProposalsRepository().findByIdAsync(p.id))!;expect(held.outcomeStatus).toBe('verified');expect(held.status).toBe(p.status);expect(held.beforeSnapshotJson).toBe(p.beforeSnapshotJson);
  expect(observations()).toHaveLength(1);expect(observations()[0]).toMatchObject({owner_id:1,experiment_id:e.id,source_event_id:`post-deploy-regression:${e.id}`,post_deploy_regression:1});
  expect(await measureProposal(held,{rerunScenario:async()=>{throw new Error('Held rows must not rerun');}})).toBe('awaiting-human');expect(observations()).toHaveLength(1);expect(target()).toEqual(before);
 });
 it('P03 throwing rerun leaves the full actual row and target untouched',async()=>{
  const p=await seed(),before=raw(),t=target();expect(await measureProposal(p,{rerunScenario:async()=>{throw new Error('Controlled unavailable runner');}})).toBe('skipped');expect(raw()).toEqual(before);expect(target()).toEqual(t);expect(observations()).toEqual([]);
 });
 it('P04 proposal revision/material changed during rerun is not overwritten',async()=>{
  const p=await seed();let changed:unknown;expect(await measureProposal(p,{rerunScenario:async()=>{db.prepare('UPDATE agent_org_proposals SET title=?,revision=revision+1 WHERE id=?').run('New independent revision',p.id);changed=raw();return failed();}})).toBe('skipped');expect(raw()).toEqual(changed);expect(observations()).toEqual([]);
 });
 it('P05 same ID and revision in a replacement DB cannot receive an old failure',async()=>{
  const p=await seed(),other=otherWithSameRow(),before=raw(),otherBefore=raw(other);try{
   expect(await measureProposal(p,{rerunScenario:async()=>{setDb(other);return failed();}})).toBe('skipped');
  }finally{setDb(db);}expect(raw()).toEqual(before);expect(raw(other)).toEqual(otherBefore);expect(observations()).toEqual([]);expect(observations(other)).toEqual([]);
 });
 it('P06 AFTER UPDATE owner/material drift rolls back the whole held evidence write',async()=>{
  const p=await seed(),before=raw(),t=target();db.exec("CREATE TRIGGER passive_owner_drift AFTER UPDATE OF measure_reason ON agent_org_proposals WHEN NEW.id='passive-proposal' BEGIN UPDATE agent_org_proposals SET owner_user_id=99, title='Trigger changed material' WHERE id=NEW.id; END");
  expect(await measureProposal(p,{rerunScenario:failed})).toBe('skipped');expect(raw()).toEqual(before);expect(target()).toEqual(t);expect(observations()).toEqual([]);
 });
 it('P07 a trigger retiring the registered DB rolls back only the bound original transaction',async()=>{
  const p=await seed(),other=otherWithSameRow(),before=raw(),otherBefore=raw(other);db.function('retire_passive_context',()=>{setDb(other);return 0;});
  db.exec("CREATE TRIGGER retire_passive AFTER UPDATE OF measure_reason ON agent_org_proposals BEGIN SELECT retire_passive_context(); END");
  try{expect(await measureProposal(p,{rerunScenario:failed})).toBe('skipped');}finally{setDb(db);}expect(raw()).toEqual(before);expect(raw(other)).toEqual(otherBefore);expect(observations()).toEqual([]);expect(observations(other)).toEqual([]);
 });
 it('P08 a new experiment during the rerun cannot receive or rebase old regression evidence',async()=>{
  const p=await seed(true);await experiment('old-experiment');const before=raw();expect(await measureProposal(p,{rerunScenario:async()=>{await experiment('new-experiment');return failed();}})).toBe('skipped');expect(raw()).toEqual(before);expect(observations()).toEqual([]);
  expect(db.prepare('SELECT id FROM agent_org_experiments ORDER BY id').all()).toEqual([{id:'new-experiment'},{id:'old-experiment'}]);
 });
 it('P09 calibration INSERT trigger cannot commit an observation beside a changed proposal',async()=>{
  const p=await seed(true);await experiment('captured-experiment');const before=raw(),t=target();db.exec("CREATE TRIGGER passive_observation_drift AFTER INSERT ON calibration_observations BEGIN UPDATE agent_org_proposals SET title='Changed during observation',revision=revision+1 WHERE id=NEW.proposal_id; END");
  expect(await measureProposal(p,{rerunScenario:failed})).toBe('skipped');expect(raw()).toEqual(before);expect(target()).toEqual(t);expect(observations()).toEqual([]);
 });
 it('P10 unknown numeric scores may hold but do not invent regression or calibration',async()=>{
  const p=await seed();db.prepare('UPDATE agent_org_proposals SET kind=?,change_json=?,revision=revision+1 WHERE id=?').run('refine-skill',JSON.stringify({skillName:'public-fixture',priorBody:'old',revisedBody:'new'}),p.id);
  const body=(await new AgentOrgProposalsRepository().findByIdAsync(p.id))!;expect(await measureProposal(body,{scoreSkillBody:async()=>({score:0,unknown:true,reason:'Unknown controlled observation'})})).toBe('awaiting-human');expect(raw()).toMatchObject({status:'measuring',outcome_status:'unproven'});expect(observations()).toEqual([]);
 });
 it('P11 a rejected held write has no diagnostic or calibration side effect',async()=>{
  const p=await seed(true);await experiment('held-failure');const before=raw();db.exec("CREATE TRIGGER reject_passive_hold BEFORE UPDATE OF measure_reason ON agent_org_proposals BEGIN SELECT RAISE(ABORT,'Controlled hold failure'); END");
  expect(await measureProposal(p,{rerunScenario:failed})).toBe('skipped');expect(raw()).toEqual(before);expect(observations()).toEqual([]);
 });
 it('P12 a real functional veto keeps exact applied scope and records regressed without rollback',async()=>{
  const configs=new AgentConfigsRepository();const change=JSON.stringify({agentConfigId:'passive-target',field:'allowedMcpsJson',remove:['dead']});
  const snapshot=createScopeDeltaV2Snapshot('passive-target','allowedMcpsJson','["rhythm","dead"]',['dead'],'prune-scope',change);
  configs.insert({id:'passive-target',label:'Passive scope',icon:'x',allowedMcpsJson:snapshot.expectedAppliedValue});
  const repo=new AgentOrgProposalsRepository();await repo.createAsync({id:'passive-proposal',kind:'prune-scope',risk:'low',ownerUserId:1,title:'Actual functional veto',changeJson:change,beforeSnapshotJson:JSON.stringify(snapshot),targetRef:'passive-target'});
  db.prepare("UPDATE agent_org_proposals SET status='measuring' WHERE id=?").run('passive-proposal');const p=(await repo.findByIdAsync('passive-proposal'))!,before=target();
  expect(await measureProposal(p,{exercisedTools:async()=>new Set(['dead'])})).toBe('awaiting-human');expect(target()).toEqual(before);expect(raw()).toMatchObject({status:'measuring',before_snapshot_json:p.beforeSnapshotJson,outcome_status:'regressed'});
 });
});
