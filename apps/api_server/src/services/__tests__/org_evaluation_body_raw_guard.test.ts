/** Existing real export: original-source RED must reach actual row/file write,
 * not a missing new API. Historical JSON is deliberately not a grant. */
import Database from 'better-sqlite3';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {setDb} from '../../database/db';
import {runMigrations} from '../../database/migrations';
import {AgentSkillsRepository} from '../../repositories/agent_skills_repository';
import {AgentCookbookRepository} from '../../repositories/agent_cookbook_repository';
import {createBodyHumanFixture,type BodyHumanFixture} from '../../__tests__/helpers/body_human_fixture';
import {revertOrgEvaluationBodyAsync} from '../org_evaluation_body_appliers';
vi.mock('../opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,reloadConfig:vi.fn(async()=>true)}}));
let db:Database.Database,old:ReturnType<typeof setDb>,h:BodyHumanFixture;
beforeEach(async()=>{db=new Database(':memory:');runMigrations(db);old=setDb(db);h=await createBodyHumanFixture();});
afterEach(()=>{h.dispose();setDb(old);db.close();vi.restoreAllMocks();});
it('BRaw01 real recipe raw reverter refuses historical JSON without separate human authority',async()=>{
 const r=await new AgentCookbookRepository().createAsync({title:'Real recipe',ownerUserId:h.actorId,stepsJson:'["current"]'}),p=await h.persist({kind:'refine-recipe',risk:'high',title:'No grant',targetRef:`recipe:${r.id}`,changeJson:JSON.stringify({recipeId:r.id,priorStepsJson:'["historical"]',revisedStepsJson:'["current"]'})});
 db.prepare("UPDATE agent_org_proposals SET status='measuring',before_snapshot_json=?,revision=revision+1 WHERE id=?").run(JSON.stringify({recipeId:r.id,priorStepsJson:'["historical"]',expectedAppliedStepsJson:'["current"]'}),p.id);const actual=(await h.proposals.findByIdAsync(p.id))!,row=db.prepare('SELECT * FROM agent_cookbook WHERE id=?').get(r.id),proposalRow=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id);
 await expect(revertOrgEvaluationBodyAsync(actual)).rejects.toMatchObject({code:'FORBIDDEN',message:'Current human rollback authority is required'});expect(db.prepare('SELECT * FROM agent_cookbook WHERE id=?').get(r.id)).toEqual(row);expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id)).toEqual(proposalRow);
});
it('BRaw02 real consolidation raw reverter refuses historical bytes without separate human authority',async()=>{
 const repo=new AgentSkillsRepository(),a=repo.create({title:'raw-first',body:'MERGED',status:'active'}),b=repo.create({title:'raw-second',body:'B',status:'retired'}),file=join(h.managed,a.title,'SKILL.md'),applied='---\nname: raw-first\n---\nMERGED\n';mkdirSync(join(h.managed,a.title));writeFileSync(file,applied);
 const p=await h.persist({kind:'consolidate-skill',risk:'high',title:'No grant',targetRef:`skill:${a.id}`,changeJson:'{}'}),snapshot={survivorSkillId:a.id,survivorPriorBody:'A',survivorPriorStatus:'active',retiredSkillId:b.id,retiredPriorBody:'B',retiredPriorStatus:'active',survivorManagedBytesBase64:Buffer.from('---\nname: raw-first\n---\nA\n').toString('base64'),retiredManagedBytesBase64:Buffer.from('---\nname: raw-second\n---\nB\n').toString('base64'),appliedSurvivorManagedBytesBase64:Buffer.from(applied).toString('base64'),expectedAppliedBody:'MERGED'};
 db.prepare("UPDATE agent_org_proposals SET status='measuring',before_snapshot_json=?,revision=revision+1 WHERE id=?").run(JSON.stringify(snapshot),p.id);const actual=(await h.proposals.findByIdAsync(p.id))!,rows=db.prepare('SELECT * FROM agent_skills ORDER BY id').all(),proposalRow=db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id);
 await expect(revertOrgEvaluationBodyAsync(actual)).rejects.toMatchObject({code:'FORBIDDEN',message:'Current human rollback authority is required'});expect(db.prepare('SELECT * FROM agent_skills ORDER BY id').all()).toEqual(rows);expect(readFileSync(file,'utf8')).toBe(applied);expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(p.id)).toEqual(proposalRow);
});
