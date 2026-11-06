// Actual AI config evaluated with closed imports; no app/fixture/port/model.
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
const configURL=new URL('./packaged/packaged-ai-playwright.config.ts',import.meta.url);
const BASE_ARRAY="const aiTestMatch = [\n  'packaged-ai-*.spec.ts',\n  'packaged-zz-ai-coverage-gaps.spec.ts',\n  'packaged-sessions.spec.ts',\n  'packaged-session-project-scope.spec.ts',\n  'packaged-conversation.spec.ts',\n  'packaged-rhythm-primary-chat.spec.ts',\n  'packaged-coordinator-*.spec.ts',\n  'packaged-session-transport-*.spec.ts',\n  'packaged-w2-*.spec.ts',\n  'packaged-w3-*.spec.ts',\n  'packaged-w4-*.spec.ts', 'packaged-w5-*.spec.ts', 'packaged-w6-*.spec.ts', 'packaged-w7-*.spec.ts',\n  'packaged-approval-expiry.spec.ts',\n  'packaged-model-router.spec.ts',\n];";
const EXPECTED=["packaged-ai-*.spec.ts", "packaged-zz-ai-coverage-gaps.spec.ts", "packaged-sessions.spec.ts", "packaged-session-project-scope.spec.ts", "packaged-conversation.spec.ts", "packaged-rhythm-primary-chat.spec.ts", "packaged-coordinator-*.spec.ts", "packaged-session-transport-*.spec.ts", "packaged-w2-*.spec.ts", "packaged-w3-*.spec.ts", "packaged-w4-*.spec.ts", "packaged-w5-*.spec.ts", "packaged-w6-*.spec.ts", "packaged-w7-*.spec.ts", "packaged-approval-expiry.spec.ts", "packaged-model-router.spec.ts"];
const DIAGNOSTIC='packaged-diagnostic-usage-known-input.spec.ts';
const plain=x=>JSON.parse(JSON.stringify(x));
async function load(flag){
 const env=flag===undefined?{}:{RHYTHM_PACKAGED_NON_QUALIFYING:flag};
 const context=vm.createContext({URL,process:{env}});
 const code=ts.transpileModule(readFileSync(configURL,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 const module=new vm.SourceTextModule(code,{context,initializeImportMeta(meta){meta.url=configURL.href;}});
 const imports={'@playwright/test':{defineConfig:value=>value},'node:url':{fileURLToPath},'./packaged-playwright.config':{default:{workers:1,retries:0}}};
 await module.link(name=>{assert.ok(Object.hasOwn(imports,name),'Unapproved config import: '+name);const values=imports[name];return new vm.SyntheticModule(Object.keys(values),function(){for(const [k,v]of Object.entries(values))this.setExport(k,v);},{context});});
 await module.evaluate();return module.namespace.default;
}
function matches(pattern,file){return new RegExp('^'+pattern.split('*').map(part=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(file);}
test('UD01 ordinary qualification preserves every exact original pattern/project/grep and unfiltered coverage selection',async()=>{
 const c=await load();assert.deepEqual(plain(c.testMatch),EXPECTED);assert.equal(c.metadata.rhythmRunClassification,'qualification');assert.equal(c.metadata.rhythmNonQualifying,'false');
 assert.equal(c.metadata.rhythmReportRoot,'playwright-report/ai-behavior');assert.equal(c.metadata.rhythmReportReceipt,'test-results/ai-behavior.json');
 assert.deepEqual(plain(c.projects.map(p=>p.name)),['no-model','paid-model']);for(const p of c.projects)assert.equal(p.testMatch,c.testMatch);
 assert.equal(c.projects[0].grep.source,'@tier:no-model\\b');assert.equal(c.projects[1].grep.source,'@tier:paid-model\\b');
 assert.equal(c.testMatch.some(pattern=>matches(pattern,DIAGNOSTIC)),false);assert.equal(c.testMatch.includes('packaged-zz-ai-coverage-gaps.spec.ts'),true);
});
test('UD02 existing diagnostic mode alone adds the literal dedicated file while preserving all original patterns',async()=>{
 const c=await load('1');assert.deepEqual(plain(c.testMatch),[...EXPECTED,DIAGNOSTIC]);assert.equal(c.testMatch.filter(x=>x===DIAGNOSTIC).length,1);
 assert.equal(c.metadata.rhythmRunClassification,'diagnostic');assert.equal(c.metadata.rhythmNonQualifying,'true');assert.equal(c.metadata.rhythmReportRoot,'playwright-report/diagnostic/ai-behavior');
 for(const p of c.projects)assert.equal(p.testMatch,c.testMatch);assert.equal(c.testMatch.some(pattern=>matches(pattern,DIAGNOSTIC)),true);
});
test('UD03 unset, empty, zero and nonliteral truthy values cannot broaden qualification discovery',async()=>{
 for(const flag of [undefined,'','0','true','yes']){const c=await load(flag);assert.deepEqual(plain(c.testMatch),EXPECTED);assert.equal(c.metadata.rhythmRunClassification,'qualification');}
});
test('UD04 renamed real spec remains no-model only, has no old AI duplicate and never enters paid selection',async()=>{
 assert.equal(existsSync(new URL('./packaged/packaged-ai-usage-known-input.spec.ts',import.meta.url)),false,'old AI prefix would impose an artificial prerequisite on unfiltered qualification');
 const spec=readFileSync(new URL('./packaged/'+DIAGNOSTIC,import.meta.url),'utf8'),title=/^const title = '([^']+)';$/m.exec(spec)?.[1];assert.equal(typeof title,'string');
 for(const flag of [undefined,'1']){const c=await load(flag),noModel=c.projects.find(p=>p.name==='no-model'),paid=c.projects.find(p=>p.name==='paid-model');
  assert.equal(noModel.grep.test(title),true);assert.equal(paid.grep.test(title),false);
  assert.equal(noModel.testMatch.some(pattern=>matches(pattern,DIAGNOSTIC))&&noModel.grep.test(title),flag==='1');
  assert.equal(paid.testMatch.some(pattern=>matches(pattern,DIAGNOSTIC))&&paid.grep.test(title),false);}
});
test('UD05 source original array literal stays byte-identical; all existing pattern families remain represented',async()=>{
 const source=readFileSync(configURL,'utf8'),array=/const aiTestMatch = \[[\s\S]*?\n\];/.exec(source)?.[0];assert.equal(array,BASE_ARRAY);
 const ordinary=await load(),diagnostic=await load('1');for(const pattern of EXPECTED){const existing=pattern.replace('*','existing-owned-case');assert.equal(ordinary.testMatch.some(p=>matches(p,existing)),true);assert.equal(diagnostic.testMatch.some(p=>matches(p,existing)),true);}
});
