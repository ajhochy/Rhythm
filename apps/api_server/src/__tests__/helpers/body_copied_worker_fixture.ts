import Database from 'better-sqlite3';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync,lstatSync,readdirSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {expect} from 'vitest';
import {env} from '../../config/env';
import {setDb} from '../../database/db';
import {runMigrations} from '../../database/migrations';
import {prepareEvaluationWorkerFilesystem,buildEvaluationWorkerEnvironment,type EvaluationWorkerInput} from '../../services/org_evaluation_runtime';
import {openIsolatedOrgEvaluationDatabase} from '../../security/org_proposal_human_authority';
/** Actual copied SQLite opener + actual producer environment; no worker-looking in-memory admission. */
export async function withBodyCopiedWorker<T>(seed:(db:Database.Database,config:string)=>T,run:(fixture:{db:Database.Database;root:string;workerRoot:string;seed:T})=>Promise<void>){
 const parent=realpathSync(tmpdir());if(parent!=='/private/tmp'&&!parent.startsWith('/private/tmp/'))throw new Error('Parent-owned private TMPDIR required');
 const root=mkdtempSync(join(parent,'body-copied-worker-'));chmodSync(root,0o700);
 const fixtureRoot=join(root,'fixture'),fixtureDb=join(fixtureRoot,'rhythm.db'),fixtureConfig=join(fixtureRoot,'config'),workerRoot=join(root,'worker');
 mkdirSync(fixtureConfig,{recursive:true,mode:0o700});
 const source=new Database(fixtureDb);runMigrations(source);const priorDb=setDb(source);let seeded:T;
 try{seeded=seed(source,fixtureConfig);}finally{setDb(priorDb);source.close();}
 chmodSync(fixtureDb,0o400);writeFileSync(join(fixtureConfig,'opencode.json'),JSON.stringify({mcp:{'fixture-noop':{type:'local',command:['/usr/bin/true']}}}),{mode:0o400});
 // The seed creates only this nonce-owned config tree. Seal every ordinary
 // file before admission; never weaken the real worker's read-only validator.
 const seal=(entry:string):void=>{const st=lstatSync(entry);if(st.isSymbolicLink())throw new Error('Fixture seed symlink refused');if(st.isDirectory()){for(const child of readdirSync(entry))seal(join(entry,child));}else if(st.isFile()&&st.nlink===1)chmodSync(entry,0o400);else throw new Error('Fixture seed must be ordinary single-link files');};
 seal(fixtureConfig);
 const original=readFileSync(fixtureDb),oldEnv={...process.env},oldDb=env.dbClient,oldHome=homedir(),guard=process.env.NODE_OPTIONS;
 let db:Database.Database|undefined;let registered:ReturnType<typeof setDb>|undefined;
 try{
  const input:EvaluationWorkerInput={candidateId:'body-private-fixture',kind:'consolidate-skill',targetRef:'skill:fixture',fixtureRoot,fixtureDb,fixtureConfig,workerRoot,enginePort:62101,providerRelayUrl:'http://127.0.0.1:62102/agent-org-proposals/evaluations/provider/fixture_only/v1'};
  const prepared=prepareEvaluationWorkerFilesystem(input),workerEnv=buildEvaluationWorkerEnvironment(input,prepared,join(root,'opencode'),'synthetic-private-relay-never-used');
  for(const key of Object.keys(process.env))if(key!=='NODE_OPTIONS')delete process.env[key];for(const [key,value]of Object.entries(workerEnv))if(value!==undefined)process.env[key]=value;
  // The producer preserves NODE_OPTIONS; guard custody is asserted, never changed.
  expect(process.env.NODE_OPTIONS).toBe(guard);Object.assign(env,{dbClient:'sqlite'});
  if(resolve(homedir())!==prepared.homePath)throw new Error('Actual native HOME requires api-forks');
  db=openIsolatedOrgEvaluationDatabase({workerRoot,dbPath:prepared.dbPath});registered=setDb(db);
  await run({db,root,workerRoot,seed:seeded!});expect(readFileSync(fixtureDb)).toEqual(original);
 }finally{
  if(registered!==undefined)setDb(registered);db?.close();
  for(const key of Object.keys(process.env))if(key!=='NODE_OPTIONS')delete process.env[key];Object.assign(process.env,oldEnv);Object.assign(env,{dbClient:oldDb});expect(homedir()).toBe(oldHome);expect(process.env.NODE_OPTIONS).toBe(guard);
  // Retain owned copied fixture evidence for parent cleanup, on either outcome.
 }
}
