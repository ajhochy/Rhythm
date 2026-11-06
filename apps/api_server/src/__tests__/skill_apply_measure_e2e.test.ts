/** Legacy automatic apply/restore contracts migrated to human publication + passive evidence.
 * Real SQLite/files/P256/central service; singleton engine and judge are inert.
 * A held recovery is not a restored file or an engine discovery claim.
 */
import Database from 'better-sqlite3';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrations';
import { getDb, setDb } from '../database/db';
import { applyAndMeasure } from '../services/skill_apply';
import { stripFrontmatterBlock } from '../services/skill_frontmatter';
import { measureAppliedSkill, recoverStuckMeasurements, candidateHash } from '../services/skill_measurement';
import { createSkillPolicyHumanFixture, type SkillPolicyHumanFixture } from './helpers/skill_policy_human_fixture';
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false, reloadSkills: vi.fn(async () => []), reloadConfig: vi.fn(async () => true) } }));
let fixture: SkillPolicyHumanFixture;
let db: Database.Database;
let previous: ReturnType<typeof setDb>;
const NAME='Send the weekly staff email', PRIOR='# Send the weekly staff email\n\nOld vague body.\n', NEXT='# Send the weekly staff email\n\nRevised, clearer, complete body.\n';
beforeEach(async()=>{ db=new Database(':memory:');runMigrations(db);previous=setDb(db);fixture=await createSkillPolicyHumanFixture(); });
afterEach(()=>{fixture.dispose();setDb(previous);db.close();vi.unstubAllEnvs();vi.restoreAllMocks();});
const candidate=(name=NAME)=>({name,body:NEXT,confidence:0.8,source:'auto-refined'});
async function landed(name=NAME, prior=PRIOR, next=NEXT, exactPriorFile?:Buffer) {
 const location=fixture.seed(name,prior); if(exactPriorFile) writeFileSync(location,exactPriorFile); const before=readFileSync(location);
 expect(await applyAndMeasure({...candidate(name),body:next},{repo:fixture.repo,measure:vi.fn(()=>{throw new Error('No unattended measuring');})})).toBe('human-approval-required');
 expect(readFileSync(location)).toEqual(before);
 const published=await fixture.publish(name,next);
 // Historical measuring state is explicit fixture data; publication itself is active/passive.
 fixture.repo.update(published.skill.id,{status:'measuring',appliedForName:name,measureReason:`hash:${candidateHash(next)}`});
 return {...published,location,before,skill:fixture.repo.getById(published.skill.id)!};
}
async function grade(row: Awaited<ReturnType<typeof landed>>, baseline:number,post:number) {
 const write=vi.fn(),remove=vi.fn(),reload=vi.fn();
 const priorFile=JSON.parse(row.proposal.beforeSnapshotJson!).generatedSkillPublication.priorFile;
 const snapshot=Buffer.from(priorFile.bytesBase64,'base64');
 const result=await measureAppliedSkill(row.skill,{repo:fixture.repo,readSnapshot:()=>snapshot,
 scorer:async(_purpose,body)=>({score:body===snapshot.toString('utf8')?baseline:post,reason:'exact synthetic evidence'}),write,remove,reload});
 expect(write).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();expect(reload).not.toHaveBeenCalled();
 return result;
}
describe('signed skill publication, passive measurement and held restore',()=>{
 it('improving revision (post > baseline) → row ends status=active (apply→measure ran)',async()=>{
 const row=await landed(); expect(await grade(row,40,78)).toBe('kept');
 expect(fixture.repo.getById(row.skill.id)).toMatchObject({status:'active',baselineScore:40,postScore:78,body:NEXT});
 expect(readFileSync(row.location,'utf8')).toContain(NEXT);
 });
 it('non-improving signed revision stays held until a separate signed exact replacement restores prior bytes',async()=>{
 const row=await landed();const applied=readFileSync(row.location);
 expect(await grade(row,70,55)).toBe('awaiting-human');
 expect(fixture.repo.getById(row.skill.id)).toMatchObject({status:'measuring',baselineScore:70,postScore:55,body:NEXT});
 expect(fixture.repo.getById(row.skill.id)?.measureReason).toContain('[human-rollback-held]');expect(readFileSync(row.location)).toEqual(applied);
 // Human elects exact restoration as a new reviewed replacement; no automatic rollback grant.
 await fixture.publish(NAME,stripFrontmatterBlock(row.before.toString('utf8')));expect(readFileSync(row.location)).toEqual(row.before);
 });
 it('a non-applying outcome (no-target) is returned without measuring',async()=>{
 const measure=vi.fn();expect(await applyAndMeasure(candidate(),{repo:fixture.repo,listSkills:async()=>[],measure})).toBe('human-approval-required');
 expect(measure).not.toHaveBeenCalled();expect(fixture.repo.findByName(NAME)).toBeNull();
 });
 it('a row left measuring from a prior crash is visibly held without file mutation',async()=>{
 const row=await landed(); const before=readFileSync(row.location);const write=vi.fn(),remove=vi.fn(),reload=vi.fn();
 expect(await recoverStuckMeasurements({repo:fixture.repo,write,remove,reload})).toBe(0);
 expect(fixture.repo.getById(row.skill.id)).toMatchObject({status:'measuring',body:NEXT});
 expect(fixture.repo.getById(row.skill.id)?.measureReason).toContain('[human-rollback-held]');expect(readFileSync(row.location)).toEqual(before);
 expect(write).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();expect(reload).not.toHaveBeenCalled();
 });
 it('issue-798-c2: held managed restore needs separate signed publication and preserves exact prior bytes',async()=>{
 const exact=Buffer.from('---\nname: managed-byte-identity\ndescription: \"Original: exact formatting\"\n---\n\n# Original\n\nKeep trailing spaces.  \n');
 const row=await landed('managed-byte-identity','# Original\n\nKeep trailing spaces.  \n','# Revised\n\nThis should lose.\n',exact);expect(row.before).toEqual(exact);
 const applied=readFileSync(row.location);expect(await grade(row,90,10)).toBe('awaiting-human');expect(readFileSync(row.location)).toEqual(applied);
 await fixture.publish('managed-byte-identity','\n# Original\n\nKeep trailing spaces.  \n');expect(readFileSync(row.location)).toEqual(row.before);
 });
 it('issue-798-c3: unattended external skill remains byte-exact without an unapproved shadow',async()=>{
 const name='external-byte-identity';const dir=join(fixture.root,'external');mkdirSync(dir);const location=join(dir,'SKILL.md');
 const before=Buffer.from('---\nname: external-byte-identity\ndescription: External original\n---\n\n# External original\n');writeFileSync(location,before);
 const reloadSkills=vi.fn(),measure=vi.fn();expect(await applyAndMeasure({...candidate(name),body:'# Revised shadow\n'},
 {repo:fixture.repo,listSkills:async()=>[{name,location}],reloadSkills,measure})).toBe('human-approval-required');
 expect(readFileSync(location)).toEqual(before);expect(existsSync(join(fixture.managed,name))).toBe(false);expect(fixture.repo.findByName(name)).toBeNull();
 expect(reloadSkills).not.toHaveBeenCalled();expect(measure).not.toHaveBeenCalled();
 // Exact signed external shadow publication/removal remains an adapter gap; never fabricate a restore receipt.
 });
 it('issue-977-c6: signed file-backed restoration does not infer prior bytes from absent DB bodies/history',async()=>{
 const exact=Buffer.from('---\nname: file-backed-snapshot\ndescription: \"Preserve exact source bytes\"\n---\n\n# Original\n\nKeep this exact file-backed revision.  \n');
 const row=await landed('file-backed-snapshot','# Original\n\nKeep this exact file-backed revision.  \n','# Revised\n\nThis must await human restoration.\n',exact);expect(row.before).toEqual(exact);
 const applied=readFileSync(row.location);getDb().prepare('DELETE FROM agent_skill_versions WHERE skill_id=?').run(row.skill.id);
 getDb().prepare('UPDATE agent_skills SET body=NULL,base_version=NULL WHERE id=?').run(row.skill.id);
 row.skill=fixture.repo.getById(row.skill.id)!;expect(row.skill.body).toBeNull();expect(row.skill.baseVersion).toBeNull();expect(fixture.repo.listVersions(row.skill.id)).toEqual([]);
 expect(await grade(row,90,10)).toBe('awaiting-human');expect(readFileSync(row.location)).toEqual(applied);
 const receipt=JSON.parse(row.proposal.beforeSnapshotJson!).generatedSkillPublication;
 expect(Buffer.from(receipt.priorFile.bytesBase64,'base64')).toEqual(row.before);expect(fixture.repo.getById(row.skill.id)?.status).toBe('measuring');
 await fixture.publish('file-backed-snapshot','\n# Original\n\nKeep this exact file-backed revision.  \n');expect(readFileSync(row.location)).toEqual(row.before);
 });
});
