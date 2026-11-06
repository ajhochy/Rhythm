import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Whole real gateway; the only import is the closed native-signing seam.
async function rollbackGatewayFixture({ token = 'synthetic-account', response, signer } = {}) {
  const source = readFileSync(new URL('../src/gateway/org-proposals.ts', import.meta.url), 'utf8');
  const context = vm.createContext({ Headers, TextEncoder });
  const module = new vm.SourceTextModule(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText, { context });
  await module.link(name => {
    assert.equal(name, '../security/humanApprovalSigner');
    return new vm.SyntheticModule(['signApprovalDecision'], function () {
      this.setExport('signApprovalDecision', async () => { throw new Error('No native bridge'); });
    }, { context });
  });
  await module.evaluate();
  const calls = []; const signatures = [];
  const gateway = module.namespace.createLiveOrgProposalsGateway('http://127.0.0.1:4098', token,
    async (url, init) => { calls.push({ url, init }); return response ? response(url, init) : Response.json({ id: 'proposal', status: 'reverted' }); },
    async input => { signatures.push(JSON.parse(JSON.stringify(input))); return signer ? signer(input) : { capability: 'synthetic-capability', signature: 'synthetic-signature' }; });
  return { gateway, calls, signatures };
}
const challenge = { proposalRevision: 8, decisionNonce: `org_8_${'d'.repeat(32)}`, payloadDigest: 'd'.repeat(64) };
const review = { action: 'rollback', targetType: 'agent_config', targetId: 'profile', profileLabel: 'Release reviewer',
  field: 'system_prompt', currentValue: 'Current <instructions>', restoredValue: 'Previous instructions' };
const displayed = () => ({ rollbackReview: structuredClone(review), humanRollbackChallenge: { ...challenge } });

test('R-G01 rollback sends only the exact displayed challenge through the existing signed native action', async () => {
  const { gateway, calls, signatures } = await rollbackGatewayFixture();
  await gateway.revert('proposal', displayed());
  assert.deepEqual(signatures, [{ approvalId: 'proposal', status: 'approved', decisionNonce: challenge.decisionNonce, payloadDigest: challenge.payloadDigest }]);
  assert.equal(calls.length, 1); // No fetch-latest behind the displayed decision.
  assert.equal(calls[0].url, 'http://127.0.0.1:4098/agent-org-proposals/proposal/revert');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(new Headers(calls[0].init.headers).get('Authorization'), 'Bearer synthetic-account');
  assert.equal(new Headers(calls[0].init.headers).get('X-Rhythm-Human-Approval'), 'synthetic-capability');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ...challenge, signature: 'synthetic-signature' });
});
test('R-G02 rollback requires account and a complete displayed preview before invoking the signer', async () => {
  for (const [token, decision, status] of [[null, displayed(), 401], ['owner', undefined, 409], ['owner', { humanRollbackChallenge: challenge }, 409]]) {
    const { gateway, calls, signatures } = await rollbackGatewayFixture({ token });
    await assert.rejects(gateway.revert('proposal', decision), error => error.status === status);
    assert.equal(calls.length, 0); assert.equal(signatures.length, 0);
  }
});
test('R-G03 rollback rejects malformed or incomplete preview/challenge pairs without signing', async () => {
  const faults = [
    d => { d.rollbackReview.action = 'apply'; }, d => { d.rollbackReview.targetType = 'file'; },
    d => { d.rollbackReview.field = 'command'; }, d => { d.rollbackReview.restoredValue = { execute: 'no' }; },
    d => { d.rollbackReview.restoredValue = 'x'.repeat(32769); }, d => { d.rollbackReview.extra = 'hidden'; },
    d => { d.humanRollbackChallenge.proposalRevision = -1; }, d => { d.humanRollbackChallenge.decisionNonce = 'wrong'; },
    d => { d.humanRollbackChallenge.signature = 'untrusted'; }, d => { delete d.rollbackReview.currentValue; },
  ];
  for (const fault of faults) {
    const decision = displayed(); fault(decision);
    const { gateway, calls, signatures } = await rollbackGatewayFixture();
    await assert.rejects(gateway.revert('proposal', decision), error => error.status === 409);
    assert.equal(calls.length, 0); assert.equal(signatures.length, 0);
  }
});
test('R-G04 list retains exact readable values and drops malformed rollback authority', async () => {
  const row = { id: 'proposal', kind: 'refine-config', status: 'active', ...displayed(), rollbackUnavailableReason: null, rollbackUnavailableMessage: null };
  const { gateway, signatures } = await rollbackGatewayFixture({ response: async () => Response.json([row]) });
  const first = (await gateway.list('active'))[0];
  assert.deepEqual(JSON.parse(JSON.stringify(first.rollbackReview)), review);
  assert.deepEqual(JSON.parse(JSON.stringify(first.humanRollbackChallenge)), challenge);
  row.rollbackReview.extra = 'not reviewed';
  const malformed = (await gateway.list('active'))[0];
  assert.equal(malformed.rollbackReview, null); assert.equal(malformed.humanRollbackChallenge, null);
  assert.equal(signatures.length, 0);
});
test('R-G05 absent or rejected native signing never sends a rollback', async () => {
  for (const signer of [async () => null, async () => { throw new Error('cancelled'); }]) {
    const { gateway, calls } = await rollbackGatewayFixture({ signer });
    await assert.rejects(gateway.revert('proposal', displayed()), error => error.status === 503);
    assert.equal(calls.length, 0);
  }
});
test('R-G06 every refused HTTP outcome and false successful row stays a visible failure', async () => {
  for (const status of [401, 403, 404, 409, 503]) {
    const { gateway } = await rollbackGatewayFixture({ response: async () => Response.json({ error: { code: 'CONFLICT' } }, { status }) });
    await assert.rejects(gateway.revert('proposal', displayed()), error => error.status === status);
  }
  for (const body of [{ id: 'proposal', status: 'active' }, { id: 'foreign', status: 'reverted' }, null]) {
    const { gateway } = await rollbackGatewayFixture({ response: async () => Response.json(body) });
    await assert.rejects(gateway.revert('proposal', displayed()), error => error.status === 409);
  }
});
test('R-G07 the held decision is copied before awaiting the signer', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const { gateway, calls } = await rollbackGatewayFixture({ signer: async () => { await gate; return { capability: 'synthetic-capability', signature: 'synthetic-signature' }; } });
  const decision = displayed(); const pending = gateway.revert('proposal', decision);
  decision.humanRollbackChallenge.payloadDigest = 'e'.repeat(64);
  decision.humanRollbackChallenge.decisionNonce = `org_8_${'e'.repeat(32)}`;
  release(); await pending;
  assert.equal(typeof calls[0].init.body, 'string');
  assert.deepEqual(JSON.parse(calls[0].init.body), { ...challenge, signature: 'synthetic-signature' });
});

test('R-G08 exact delegation roster and an unset NULL value retain the displayed signed decision', async () => {
  for (const restoredValue of [null, '[ "existing" ]']) {
    const decision = { ...displayed(), rollbackReview: { ...review, field: 'allowedDelegatesJson', currentValue: '["specialist"]', restoredValue } };
    const row = {id:'proposal',kind:'grant-delegation',status:'active',...decision};
    const { gateway, calls, signatures } = await rollbackGatewayFixture({ response: async (_url,init) => Response.json(init?.method==='POST'?{id:'proposal',status:'reverted'}:[row]) });
    const actual = (await gateway.list('active'))[0];
    assert.deepEqual(JSON.parse(JSON.stringify(actual.rollbackReview)),decision.rollbackReview);
    await gateway.revert('proposal',{rollbackReview:actual.rollbackReview,humanRollbackChallenge:actual.humanRollbackChallenge});
    assert.equal(signatures.length,1);assert.equal(calls.length,2);
    assert.deepEqual(JSON.parse(calls[1].init.body),{...challenge,signature:'synthetic-signature'});
  }
});

const taskReview = {action:'rollback',targetType:'scheduled_task',targetId:'task',profileLabel:'Weekly digest',field:'scheduledTime',currentValue:'09:00',restoredValue:'07:00',currentNextRunAt:'2026-10-24T09:00:00.000Z',restoredNextRunAt:'2026-10-24T07:00:00.000Z'};
test('R-G09 all five task fields retain exact displayed material and sign only the held challenge', async () => {
  for (const field of ['prompt','description','agentConfigId','scheduledTime','cronExpression']) {
    const timing=['scheduledTime','cronExpression'].includes(field);
    const r={...taskReview,field}; if(!timing){delete r.currentNextRunAt;delete r.restoredNextRunAt;r.restoredValue=field==='prompt'?'Prior <instructions>':null;}
    const row={id:'proposal',kind:'refine-task',status:'measuring',rollbackReview:r,humanRollbackChallenge:challenge};
    const {gateway,calls,signatures}=await rollbackGatewayFixture({response:async(_url,init)=>Response.json(init?.method==='POST'?{id:'proposal',status:'reverted'}:[row])});
    const actual=(await gateway.list('measuring'))[0];assert.deepEqual(JSON.parse(JSON.stringify(actual.rollbackReview)),r);
    await gateway.revert('proposal',{rollbackReview:actual.rollbackReview,humanRollbackChallenge:actual.humanRollbackChallenge});
    assert.equal(signatures.length,1);assert.equal(calls.length,2);assert.deepEqual(JSON.parse(calls[1].init.body),{...challenge,signature:'synthetic-signature'});
  }
});
test('R-G10 malformed task shapes or mixed proposal kinds drop both review and signing challenge', async () => {
  const faults=[r=>{r.field='allowedDelegatesJson';},r=>{delete r.currentNextRunAt;},r=>{delete r.restoredNextRunAt;},r=>{r.restoredNextRunAt=null;},r=>{r.restoredNextRunAt='tomorrow';},r=>{r.currentNextRunAt='2026-02-30T00:00:00.000Z';},r=>{r.restoredValue=null;},r=>{r.currentValue=null;},r=>{r.field='prompt';},r=>{r.extra='hidden';},r=>{r.currentValue='x'.repeat(32769);}];
  for(const fault of faults){const r=structuredClone(taskReview);fault(r);const row={id:'proposal',kind:'refine-task',rollbackReview:r,humanRollbackChallenge:challenge};const {gateway,calls,signatures}=await rollbackGatewayFixture({response:async()=>Response.json([row])});const actual=(await gateway.list('measuring'))[0];assert.equal(actual.rollbackReview,null);assert.equal(actual.humanRollbackChallenge,null);await assert.rejects(gateway.revert('proposal',{rollbackReview:r,humanRollbackChallenge:challenge}));assert.equal(signatures.length,0);assert.equal(calls.length,1);}
  for(const [kind,r] of [['refine-config',taskReview],['refine-task',review]]){const {gateway}=await rollbackGatewayFixture({response:async()=>Response.json([{id:'proposal',kind,rollbackReview:r,humanRollbackChallenge:challenge}])});const row=(await gateway.list('active'))[0];assert.equal(row.rollbackReview,null);assert.equal(row.humanRollbackChallenge,null);}
});

test('R-G11 array enum values cannot become a signable config or task rollback',async()=>{
 for(const r of [{...review,field:['system_prompt']},{...taskReview,field:['prompt'],currentNextRunAt:undefined,restoredNextRunAt:undefined}]){
  const raw=JSON.parse(JSON.stringify(r));const row={id:'proposal',kind:raw.targetType==='scheduled_task'?'refine-task':'refine-config',rollbackReview:raw,humanRollbackChallenge:challenge};
  const {gateway,calls,signatures}=await rollbackGatewayFixture({response:async()=>Response.json([row])});
  const actual=(await gateway.list('active'))[0];assert.equal(actual.rollbackReview,null);assert.equal(actual.humanRollbackChallenge,null);
  await assert.rejects(gateway.revert('proposal',{rollbackReview:raw,humanRollbackChallenge:challenge}));assert.equal(signatures.length,0);assert.equal(calls.length,1);
 }
});

const bodyState={body:'Current <instructions>\n',description:'Current description',storedBody:'Saved DB text',status:'active',managedFile:'present'};
const exactBody={kind:'exact-body-review-v1',contentState:'complete',action:'refine-skill',implicitProfileGrant:false,targets:[{role:'skill',title:'Exact procedure',before:bodyState,after:{...bodyState,body:'Reviewed result\n',storedBody:'Reviewed result\n'}}]};
test('B-G01 normal body list preserves complete exact readable material and suppresses custody JSON',async()=>{
 const raw={id:'proposal',kind:'refine-skill',status:'proposed',bodyReview:exactBody,humanApprovalChallenge:challenge,changeJson:'PRIVATE_CUSTODY_SENTINEL'};
 const {gateway,signatures}=await rollbackGatewayFixture({response:async()=>Response.json([raw])});const row=(await gateway.list('proposed'))[0];
 assert.deepEqual(JSON.parse(JSON.stringify(row.bodyReview)),exactBody);assert.equal(row.changeJson,null);assert.deepEqual(JSON.parse(JSON.stringify(row.humanApprovalChallenge)),challenge);assert.equal(signatures.length,0);
});
test('B-G02 incomplete, oversized, wrong-kind or wrong-scalar body material cannot retain a signing challenge',async()=>{
 const faults=[r=>{r.action=['refine-skill'];},r=>{r.targets[0].before.managedFile=['present'];},r=>{r.targets[0].before.managedFile='absent';},r=>{r.targets.push(structuredClone(r.targets[0]));},r=>{r.targets[0].before.extra='PRIVATE_PATH';},r=>{r.implicitProfileGrant=true;},r=>{r.targets[0].before.body='x'.repeat(32769);},r=>{r.targets[0].before.body='😀'.repeat(16000);r.targets[0].after.body='😀'.repeat(16000);},r=>{r.action='restore-skill-body';}];
 for(const fault of faults){const body=structuredClone(exactBody);fault(body);const {gateway,calls,signatures}=await rollbackGatewayFixture({response:async()=>Response.json([{id:'proposal',kind:'refine-skill',bodyReview:body,humanApprovalChallenge:challenge}])});const row=(await gateway.list('proposed'))[0];assert.equal(row.bodyReview.contentState,'invalid');assert.equal(row.humanApprovalChallenge,null);await assert.rejects(gateway.approve('proposal',false,undefined,row.humanApprovalChallenge));assert.equal(signatures.length,0);assert.equal(calls.length,1);}
 for(const body of [undefined,{kind:'exact-body-review-v1',contentState:'invalid'},{kind:'exact-body-review-v1',contentState:'expansion-required',action:'refine-skill'}]){const {gateway}=await rollbackGatewayFixture({response:async()=>Response.json([{id:'proposal',kind:'refine-skill',bodyReview:body,humanApprovalChallenge:challenge}])});const row=(await gateway.list('proposed'))[0];assert.equal(row.humanApprovalChallenge,null);}
 const {gateway}=await rollbackGatewayFixture({response:async()=>Response.json([{id:'proposal',kind:'refine-recipe',bodyReview:exactBody,humanApprovalChallenge:challenge}])});assert.equal((await gateway.list('proposed'))[0].humanApprovalChallenge,null);
});
test('B-G03 two complete survivor/retired targets are required for consolidation and exact restoration',async()=>{
 const body={...exactBody,action:'restore-consolidation',targets:[{...exactBody.targets[0],role:'survivor'},{...exactBody.targets[0],role:'retired',title:'Other procedure',before:{...bodyState,body:null,managedFile:'absent',status:'retired'},after:bodyState}]};
 const row={id:'proposal',kind:'consolidate-skill',status:'measuring',rollbackReview:body,humanRollbackChallenge:challenge};
 const {gateway,calls,signatures}=await rollbackGatewayFixture({response:async(_url,init)=>Response.json(init?.method==='POST'?{id:'proposal',status:'reverted'}:[row])});const shown=(await gateway.list('measuring'))[0];assert.deepEqual(JSON.parse(JSON.stringify(shown.rollbackReview)),body);await gateway.revert('proposal',{rollbackReview:shown.rollbackReview,humanRollbackChallenge:shown.humanRollbackChallenge});assert.equal(signatures.length,1);assert.equal(calls.length,2);assert.deepEqual(JSON.parse(calls[1].init.body),{...challenge,signature:'synthetic-signature'});
 for(const targets of [[body.targets[0]],[body.targets[1],body.targets[0]],[body.targets[0],{...body.targets[1],title:body.targets[0].title}]]){const bad={...body,targets};const f=await rollbackGatewayFixture({response:async()=>Response.json([{...row,rollbackReview:bad}])});const value=(await f.gateway.list('measuring'))[0];assert.equal(value.rollbackReview,null);assert.equal(value.humanRollbackChallenge,null);}
});
