import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as packageBuild from '../scripts/package-mac.mjs';
const { assertPackagedModuleGraph } = packageBuild;
// Old source has no copy filter. Keep that exact permissive absence observable in RED.
const isRuntimePackageInput = packageBuild.isRuntimePackageInput ?? (() => true);

test('API runtime copy excludes test trees, credential fixture derivatives and environment files',async()=>{
 const root=await mkdtemp(join(tmpdir(),'rhythm-package-input-boundary-'));
 try{
  const source=join(root,'source'),target=join(root,'target'),visited=[];
  await mkdir(join(source,'__tests__','helpers'),{recursive:true});
  await mkdir(join(source,'services'));
  await writeFile(join(source,'services','runtime.js'),'module.exports = 1;');
  // Inert public fixture, never the actual compiler-only helper or its output.
  await writeFile(join(source,'__tests__','helpers','human_approval_test_credentials.js'),'synthetic omitted');
  await writeFile(join(source,'human_approval_test_credentials.js.map'),'synthetic omitted');
  await writeFile(join(source,'.env.local'),'synthetic omitted');
  await cp(source,target,{recursive:true,filter:path=>{visited.push(path);return isRuntimePackageInput(path,true);}});
  assert.equal(await readFile(join(target,'services','runtime.js'),'utf8'),'module.exports = 1;');
  await assert.rejects(access(join(target,'__tests__')));
  await assert.rejects(access(join(target,'human_approval_test_credentials.js.map')));
  await assert.rejects(access(join(target,'.env.local')));
  assert(visited.includes(join(source,'__tests__')));
  assert(!visited.some(path=>path.startsWith(join(source,'__tests__')+'/')));
 }finally{await rm(root,{recursive:true,force:false});}
});
for(const dependency of ['human_approval_test_credentials.js','human_approval_test_credentials.js.map','.env.local','__tests__/helper.js']){
 test('packaged runtime graph refuses forbidden dependency before reading: '+dependency,async()=>{
  const root=await mkdtemp(join(tmpdir(),'rhythm-package-graph-boundary-'));
  try{
   await writeFile(join(root,'main.mjs'),"import fixture from './"+dependency+"';\n");
   // The forbidden target need not exist: the lexical guard must win over ENOENT.
   await assert.rejects(assertPackagedModuleGraph(root,['main.mjs']),/Forbidden packaged runtime dependency/);
  }finally{await rm(root,{recursive:true,force:false});}
 });
}
test('packaged graph still requires ordinary runtime dependencies',async()=>{
 const root=await mkdtemp(join(tmpdir(),'rhythm-package-graph-positive-'));
 try{
  await writeFile(join(root,'main.mjs'),"import value from './runtime.mjs';\n");
  await assert.rejects(assertPackagedModuleGraph(root,['main.mjs']),/missing runtime modules/);
  await writeFile(join(root,'runtime.mjs'),'export default 1;\n');
  await assertPackagedModuleGraph(root,['main.mjs']);
 }finally{await rm(root,{recursive:true,force:false});}
});
