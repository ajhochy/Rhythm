import Database from 'better-sqlite3';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {setDb} from '../../database/db';
import {runMigrations} from '../../database/migrations';
import {createBodyHumanFixture,type BodyHumanFixture} from '../../__tests__/helpers/body_human_fixture';
import {writeDraftManagedSkill,draftsRoot,slugForSkillName} from '../rhythm_managed_skills';
import {evaluateHarvestedDrafts,_resetIdleEvaluationForTests} from '../harvested_skill_evaluator';
import {scoreSkillBody} from '../skill_refiner';
const {run}=vi.hoisted(()=>({run:vi.fn(async(_options:Record<string,unknown>)=>({sessionId:'inert-scoring-session',status:'done',result:'85 readable'}))}));
vi.mock('../agent_runner',()=>({run}));
vi.mock('../opencode_engine',()=>({opencodeClient:{isReady:false,reloadConfig:vi.fn(async()=>true)}}));
let db:Database.Database,h:BodyHumanFixture,file:string,bytes:Buffer,previousDb:Database.Database|null;
let extraDbs:Database.Database[]=[],freshSetDb:typeof setDb|undefined;
const name='finite-assessment',unknown=async()=>({score:0,unknown:true as const,reason:'unreadable'});
const good=()=>Promise.resolve({score:85,reason:'readable'});
const options=()=>({ownerUserId:h.actorId,countUses:()=>new Map([[name,3]])});
const row=()=>db.prepare('SELECT * FROM agent_org_proposals WHERE target_ref=?').get(`skill:${name}`) as Record<string,any>;
const review=()=>JSON.parse(row().provenance_json).review;
async function first(){await evaluateHarvestedDrafts({...options(),scorer:unknown});expect(review()).toMatchObject({status:'unknown',score:null});}
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return{promise,resolve};}
beforeEach(async()=>{
 db=new Database(':memory:');db.pragma('foreign_keys=ON');runMigrations(db);previousDb=setDb(db);extraDbs=[];freshSetDb=undefined;
 h=await createBodyHumanFixture();_resetIdleEvaluationForTests();run.mockClear();
 writeDraftManagedSkill({name,body:'# Exact retained draft\n\nDo the bounded task.\n',description:'Public test procedure',sourceSessionId:h.source.id,confidence:0.7});
 file=join(draftsRoot(),slugForSkillName(name),'SKILL.md');bytes=readFileSync(file);
});
afterEach(()=>{_resetIdleEvaluationForTests();vi.useRealTimers();h.dispose();setDb(previousDb);freshSetDb?.(previousDb);for(const owned of extraDbs)owned.close();db.close();});
describe('one finite passive legacy assessment retry',()=>{
 it('U01 records one readable retry with original key/audit intact, no target writes or third call',async()=>{
  await first();const initial=review(),scorer=vi.fn(good),target=db.prepare('SELECT * FROM agent_skills').all();
  expect(await evaluateHarvestedDrafts({...options(),scorer})).toMatchObject({evaluated:1,kept:0,disabled:0,rewriteNeeded:0});
  expect(review()).toMatchObject({attemptKey:initial.attemptKey,status:'complete',score:85,initialOutcome:initial,retry:{ordinal:1,status:'complete'}});
  await evaluateHarvestedDrafts({...options(),scorer});_resetIdleEvaluationForTests();await evaluateHarvestedDrafts({...options(),scorer});
  expect(scorer).toHaveBeenCalledTimes(1);expect(readFileSync(file)).toEqual(bytes);expect(db.prepare('SELECT * FROM agent_skills').all()).toEqual(target);
 });
 it('U02 a second unknown is terminal for unchanged material',async()=>{
  await first();const scorer=vi.fn(unknown);await evaluateHarvestedDrafts({...options(),scorer});const spent=row();
  expect(review()).toMatchObject({score:null,status:'unknown',retry:{ordinal:1,status:'unknown'}});
  await evaluateHarvestedDrafts({...options(),scorer});expect(scorer).toHaveBeenCalledTimes(1);expect(row()).toEqual(spent);expect(readFileSync(file)).toEqual(bytes);
 });
 it('U03 genuine zero is complete and never retry eligible',async()=>{
  const scorer=vi.fn(async()=>({score:0,reason:'genuine zero'}));await evaluateHarvestedDrafts({...options(),scorer});await evaluateHarvestedDrafts({...options(),scorer});
  expect(scorer).toHaveBeenCalledTimes(1);expect(review()).toMatchObject({status:'complete',score:0});expect(review().retry).toBeUndefined();expect(readFileSync(file)).toEqual(bytes);
 });
 it('U04 concurrent ticks share one reserved second attempt',async()=>{
  await first();const entered=deferred<void>(),done=deferred<Awaited<ReturnType<typeof good>>>();const scorer=vi.fn(()=>{entered.resolve();return done.promise;});
  const a=evaluateHarvestedDrafts({...options(),scorer});await Promise.race([entered.promise,a]);expect(scorer).toHaveBeenCalledTimes(1);expect(review().retry).toMatchObject({ordinal:1,status:'reserved'});
  const b=evaluateHarvestedDrafts({...options(),scorer});expect(b).toBe(a);done.resolve(await good());await Promise.all([a,b]);expect(scorer).toHaveBeenCalledTimes(1);expect(readFileSync(file)).toEqual(bytes);
 });
 for(const fault of ['proposal','source','file','root','database'] as const)it(`U05-${fault} paused retry cannot smear results onto changed context`,async()=>{
  await first();const entered=deferred<void>(),done=deferred<Awaited<ReturnType<typeof good>>>();
  const scorer=vi.fn(()=>{entered.resolve();return done.promise;});
  const pending=evaluateHarvestedDrafts({...options(),scorer});await Promise.race([entered.promise,pending]);expect(scorer).toHaveBeenCalledTimes(1);
  const oldManaged=process.env.RHYTHM_MANAGED_SKILLS_DIR;
  if(fault==='proposal')db.prepare("UPDATE agent_org_proposals SET rationale='concurrent edit',revision=revision+1 WHERE id=?").run(row().id);
  if(fault==='source')db.prepare("UPDATE agent_sessions SET name='changed source' WHERE id=?").run(h.source.id);
  if(fault==='file')writeFileSync(file,Buffer.concat([bytes,Buffer.from('\nIndependent edit\n')]));
  if(fault==='root'){const other=join(h.root,'other-managed');mkdirSync(other,{mode:0o700});process.env.RHYTHM_MANAGED_SKILLS_DIR=other;}
  if(fault==='database'){const other=new Database(db.serialize());extraDbs.push(other);setDb(other);}
  const held=row(),retained=readFileSync(file);done.resolve(await good());await pending;
  expect(row()).toEqual(held);expect(review()).toMatchObject({status:'unknown',score:null,retry:{ordinal:1,status:'reserved'}});expect(readFileSync(file)).toEqual(retained);
  process.env.RHYTHM_MANAGED_SKILLS_DIR=oldManaged;setDb(db);
 });
 it('U06 SQL-trigger proposal drift rolls back the reservation before any second scorer',async()=>{
  await first();const before=row(),scorer=vi.fn(good);
  let reached=false;db.function('reach_retry',()=>{reached=true;return 0;});
  db.exec(`CREATE TRIGGER drift_retry AFTER UPDATE OF provenance_json ON agent_org_proposals BEGIN SELECT reach_retry(); UPDATE agent_org_proposals SET risk='low' WHERE id=NEW.id; END`);
  await evaluateHarvestedDrafts({...options(),scorer});expect(reached).toBe(true);expect(scorer).not.toHaveBeenCalled();expect(row()).toEqual(before);expect(readFileSync(file)).toEqual(bytes);
 });
 it('U07 completion SQL-trigger drift rolls back result and preserves spent reservation',async()=>{
  await first();const entered=deferred<void>(),done=deferred<Awaited<ReturnType<typeof good>>>();
  const scorer=vi.fn(()=>{entered.resolve();return done.promise;});
  const pending=evaluateHarvestedDrafts({...options(),scorer});await Promise.race([entered.promise,pending]);expect(scorer).toHaveBeenCalledTimes(1);const reserved=row();
  db.exec(`CREATE TRIGGER drift_result AFTER UPDATE OF provenance_json ON agent_org_proposals BEGIN UPDATE agent_org_proposals SET title='trigger edit' WHERE id=NEW.id; END`);
  done.resolve(await good());await pending;expect(row()).toEqual(reserved);expect(readFileSync(file)).toEqual(bytes);
 });
 it('U08 timed-out second work stays fenced and its late result cannot produce a third attempt',async()=>{
  await first();vi.useFakeTimers();const entered=deferred<void>(),done=deferred<Awaited<ReturnType<typeof good>>>();const scorer=vi.fn(()=>{entered.resolve();return done.promise;});
  const pending=evaluateHarvestedDrafts({...options(),scorer,judgeTimeoutMs:10});await Promise.race([entered.promise,pending]);expect(scorer).toHaveBeenCalledTimes(1);await vi.advanceTimersByTimeAsync(11);await pending;
  expect(review()).toMatchObject({status:'timed-out',score:null,retry:{ordinal:1,status:'timed-out'}});const terminal=row();
  await evaluateHarvestedDrafts({...options(),scorer});done.resolve(await good());await Promise.resolve();await Promise.resolve();await evaluateHarvestedDrafts({...options(),scorer});
  expect(row()).toEqual(terminal);expect(scorer).toHaveBeenCalledTimes(1);expect(readFileSync(file)).toEqual(bytes);
 });
 it('U10 real default scoring binds the actual owner and suppresses hidden teacher retries',async()=>{
  await scoreSkillBody({name},'Exact scoring body',undefined,h.actorId);
  expect(run).toHaveBeenCalledTimes(1);expect(run.mock.calls[0][0]).toMatchObject({ownerUserId:h.actorId,suppressTeacherEscalation:true,allowedMcpsJson:'{}',allowedSkillsJson:'[]',category:'self_improvement'});
 });
 it('U11 thrown original scoring remains terminal, not an unreadable retry grant',async()=>{
  const scorer=vi.fn(async()=>{throw new Error('controlled scorer error');});await evaluateHarvestedDrafts({...options(),scorer});const terminal=row();
  expect(review()).toMatchObject({score:null,status:'unknown'});expect(review().retryEligible).toBeUndefined();
  await evaluateHarvestedDrafts({...options(),scorer});expect(scorer).toHaveBeenCalledTimes(1);expect(row()).toEqual(terminal);expect(readFileSync(file)).toEqual(bytes);
 });
 it('U12 actual AgentRunner error cannot be confused with a settled unreadable answer',async()=>{
  run.mockResolvedValueOnce({sessionId:'inert-scoring-session',status:'error',result:''});
  expect(await scoreSkillBody({name},'Exact scoring body',undefined,h.actorId)).toMatchObject({score:0,unknown:true,assessmentError:true});
  expect(run).toHaveBeenCalledTimes(1);
 });
 it('U09 a fresh module honors the durable spent slot without process-local retired keys',async()=>{
  await first();await evaluateHarvestedDrafts({...options(),scorer:unknown});expect(review().retry).toMatchObject({ordinal:1,status:'unknown'});const terminal=row();
  vi.resetModules();const freshDb=await import('../../database/db');freshSetDb=freshDb.setDb;freshDb.setDb(db);const fresh=await import('../harvested_skill_evaluator');const scorer=vi.fn(good);
  await fresh.evaluateHarvestedDrafts({...options(),scorer});fresh._resetIdleEvaluationForTests();expect(scorer).not.toHaveBeenCalled();expect(row()).toEqual(terminal);expect(readFileSync(file)).toEqual(bytes);
 });

});
