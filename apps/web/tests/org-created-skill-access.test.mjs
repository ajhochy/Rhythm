import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Actual whole gateway. No provider, filesystem target or native approval effect.
async function fixture({token='synthetic-owner',response,capability}={}) {
  const context=vm.createContext({Headers,TextEncoder});
  const module=new vm.SourceTextModule(ts.transpileModule(readFileSync(new URL('../src/gateway/org-proposals.ts',import.meta.url),'utf8'),
    {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText,{context});
  await module.link(name=>{assert.equal(name,'../security/humanApprovalSigner');return new vm.SyntheticModule(['signApprovalDecision'],function(){
    this.setExport('signApprovalDecision',async()=>{throw new Error('No native signing in this fixture');});},{context});});
  await module.evaluate();
  const calls=[],signatures=[],capabilities=[];
  const gateway=module.namespace.createLiveOrgProposalsGateway('http://127.0.0.1:4098',token,async(url,init)=>{
    calls.push({url,init});return response(url,init);
  },async input=>{signatures.push(input);throw new Error('Preparation must not sign');},async()=>{
    capabilities.push(true);return capability?capability():'synthetic-desktop-capability';
  });
  return {gateway,calls,signatures,capabilities};
}
const plain=value=>JSON.parse(JSON.stringify(value));
const challenge=(revision=2)=>({proposalRevision:revision,payloadDigest:'a'.repeat(64),decisionNonce:`org_${revision}_${'a'.repeat(32)}`});
const review=(overrides={})=>({kind:'created-skill-access-v1',proposalRevision:2,skillName:'Owned new skill',profileId:'profile-A',profileLabel:'Owned profile',access:'review-available',catalog:'confirmed',...overrides});
const body=()=>({kind:'exact-body-review-v1',contentState:'complete',action:'create-skill',implicitProfileGrant:false,targets:[{
  role:'skill',title:'Owned new skill',before:{body:null,storedBody:null,description:null,status:'not-created',managedFile:'absent'},
  after:{body:'\nExact new procedure\n',storedBody:'Exact new procedure\n',description:'Created by workflow-prompt-fix (missing-skill diagnosis)',status:'active',managedFile:'present'},
}]});
const creator=()=>({id:'creator',kind:'workflow-prompt-fix',ownerUserId:41,status:'applied',revision:2,bodyReview:body(),
  ordinarySkillCreationState:'engine-catalog-confirmed',createdSkillAccessReview:review(),humanApprovalChallenge:challenge()});
const child=()=>({id:'new-scope',kind:'broaden-scope',ownerUserId:41,status:'proposed',revision:0,targetRef:'agent_config:profile-A',
  changeJson:JSON.stringify({agentConfigId:'profile-A',field:'allowedSkillsJson',add:['Owned new skill']}),humanApprovalChallenge:challenge(0),humanApprovalConditionalChallenge:null});

test('CS-G01 closed ordinary creation shows actual absence and complete rendered/new stored content, with no grant',async()=>{
  const row=creator();const {gateway}=await fixture({response:async()=>Response.json([row])});const shown=(await gateway.list('applied'))[0];
  assert.deepEqual(plain(shown.bodyReview),row.bodyReview);assert.deepEqual(plain(shown.createdSkillAccessReview),review());
  assert.equal(shown.ordinarySkillCreationState,'engine-catalog-confirmed');assert.equal(shown.changeJson,null);
  assert.equal(shown.bodyReview.implicitProfileGrant,false);assert.equal('allowedSkillsJson' in shown,false);
});
test('CS-G02 create is workflow-only; malformed before/result, hidden material and expansion never become actionable',async()=>{
  const changes=[r=>r.kind='refine-skill',r=>r.bodyReview.targets.push(plain(r.bodyReview.targets[0])),
    r=>r.bodyReview.targets[0].before.body='preexisting',r=>r.bodyReview.targets[0].before.storedBody='preexisting',
    r=>r.bodyReview.targets[0].before.description='preexisting',r=>r.bodyReview.targets[0].before.status='active',
    r=>r.bodyReview.targets[0].before.managedFile='present',r=>r.bodyReview.targets[0].after.status='disabled',
    r=>r.bodyReview.targets[0].after.managedFile='absent',r=>r.bodyReview.targets[0].after.body='',
    r=>r.bodyReview.targets[0].after.storedBody=null,r=>r.bodyReview.targets[0].after.filePath='/hidden',
    r=>r.bodyReview.implicitProfileGrant=true,r=>r.bodyReview.targets[0].after.body='x'.repeat(32769),
    r=>r.bodyReview={kind:'exact-body-review-v1',contentState:'expansion-required',action:'create-skill'}];
  for(const change of changes){const row=creator();change(row);const {gateway}=await fixture({response:async()=>Response.json([row])});
    const shown=(await gateway.list('proposed'))[0];assert.notEqual(shown.bodyReview.contentState,'complete');assert.equal(shown.humanApprovalChallenge,null);
    assert.equal(shown.createdSkillAccessReview,undefined);assert.equal(shown.ordinarySkillCreationState,undefined);}
});
test('CS-G03 rollback never accepts creation or deletion material even with a syntactically valid challenge',async()=>{
  for(const action of ['create-skill','delete-skill']){const row=creator();row.rollbackReview={...body(),action};row.humanRollbackChallenge=challenge();
    const {gateway,calls,signatures}=await fixture({response:async()=>Response.json([row])});const shown=(await gateway.list('applied'))[0];
    assert.equal(shown.rollbackReview,null);assert.equal(shown.humanRollbackChallenge,null);
    await assert.rejects(gateway.revert('creator',{rollbackReview:row.rollbackReview,humanRollbackChallenge:challenge()}),e=>e.status===409);
    assert.equal(calls.length,1);assert.equal(signatures.length,0);}
});
test('CS-G04 state flags alone, foreign domains, missing owner and malformed access projection are inert',async()=>{
  const changes=[r=>delete r.createdSkillAccessReview,r=>delete r.bodyReview,r=>delete r.ownerUserId,r=>r.ownerUserId=0,
    r=>r.generatedSkillReview={kind:'generated-skill-review-v1',contentState:'invalid'},
    r=>r.createdSkillAccessReview.extra='hidden',r=>r.createdSkillAccessReview.profileId='',r=>r.createdSkillAccessReview.profileLabel=null,r=>r.createdSkillAccessReview.profileId='x'.repeat(513),r=>r.createdSkillAccessReview.profileLabel='x'.repeat(201),
    r=>r.createdSkillAccessReview.skillName='Another skill',r=>r.createdSkillAccessReview.proposalRevision=3,
    r=>r.createdSkillAccessReview.proposalRevision=-1,r=>r.createdSkillAccessReview.catalog='ready',
    r=>r.createdSkillAccessReview.access='granted',r=>r.createdSkillAccessReview.access=['review-available'],r=>r.createdSkillAccessReview.catalog=['confirmed'],r=>r.createdSkillAccessReview.skillName='x'.repeat(201)];
  for(const change of changes){const row=creator();change(row);const {gateway}=await fixture({response:async()=>Response.json([row])});const shown=(await gateway.list('applied'))[0];
    assert.equal(shown.createdSkillAccessReview,undefined);assert.equal(shown.ordinarySkillCreationState,undefined);}
});
test('CS-G05 preparation holds displayed revision, uses bearer+desktop capability once and returns a separate unsigned scope proposal',async()=>{
  const {gateway,calls,signatures,capabilities}=await fixture({response:async()=>Response.json({kind:'prepared',proposal:child()})});
  assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');const result=await gateway.prepareCreatedSkillGrant('creator /?',review());
  assert.equal(result.kind,'prepared');assert.equal(result.proposal.id,'new-scope');assert.deepEqual(plain(result.proposal.humanApprovalChallenge),challenge(0));
  assert.deepEqual(JSON.parse(result.proposal.changeJson),{agentConfigId:'profile-A',field:'allowedSkillsJson',add:['Owned new skill']});
  assert.equal(calls.length,1);assert.equal(calls[0].url,'http://127.0.0.1:4098/agent-org-proposals/creator%20%2F%3F/prepare-created-skill-grant');
  assert.equal(new Headers(calls[0].init.headers).get('Authorization'),'Bearer synthetic-owner');
  assert.equal(new Headers(calls[0].init.headers).get('X-Rhythm-Human-Approval'),'synthetic-desktop-capability');
  assert.equal(calls[0].init.method,'POST');assert.deepEqual(JSON.parse(calls[0].init.body),{proposalRevision:2});
  assert.equal(capabilities.length,1);assert.deepEqual(signatures,[]);
});
test('CS-G06 held, malformed and accountless preparation stop before any capability or transport',async()=>{
  for(const [token,display] of [[null,review()],['owner',{}],['owner',review({extra:'hidden'})],['owner',review({access:'held'})],
    ['owner',review({profileId:null})]]){
    const {gateway,calls,capabilities,signatures}=await fixture({token,response:async()=>Response.json({kind:'prepared',proposal:child()})});
    assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');await assert.rejects(gateway.prepareCreatedSkillGrant('creator',display),e=>[401,409].includes(e.status));
    assert.equal(calls.length,0);assert.equal(capabilities.length,0);assert.equal(signatures.length,0);}
});
test('CS-G07 missing desktop capability fails before HTTP and never falls back to signing',async()=>{
  const {gateway,calls,signatures}=await fixture({capability:async()=>'',response:async()=>Response.json({kind:'prepared',proposal:child()})});
  assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');await assert.rejects(gateway.prepareCreatedSkillGrant('creator',review()),e=>e.status===503);
  assert.equal(calls.length,0);assert.equal(signatures.length,0);
});
test('CS-G08 reviewed input is copied before the awaited capability acquisition',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});const displayed=review();
  const {gateway,calls}=await fixture({capability:async()=>{await gate;return 'synthetic-desktop-capability';},response:async()=>Response.json({kind:'prepared',proposal:child()})});
  assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');const pending=gateway.prepareCreatedSkillGrant('creator',displayed);
  displayed.proposalRevision=999;displayed.profileId='foreign';displayed.skillName='Changed';release();await pending;
  assert.deepEqual(JSON.parse(calls[0].init.body),{proposalRevision:2});
});
test('CS-G09 malformed/wrong-domain/drifted prepared rows fail closed without signing or another request',async()=>{
  const changes=[r=>r.proposal.id='creator',r=>r.proposal.kind='workflow-prompt-fix',r=>r.proposal.status='active',
    r=>r.proposal.targetRef='agent_config:other',r=>delete r.proposal.ownerUserId,r=>r.proposal.humanApprovalChallenge=null,
    r=>r.proposal.humanApprovalChallenge=challenge(1),r=>r.proposal.humanApprovalConditionalChallenge=challenge(0),
    r=>r.proposal.changeJson=JSON.stringify({agentConfigId:'other',field:'allowedSkillsJson',add:['Owned new skill']}),
    r=>r.proposal.changeJson=JSON.stringify({agentConfigId:'profile-A',field:'allowedMcpsJson',add:['Owned new skill']}),
    r=>r.proposal.changeJson=JSON.stringify({agentConfigId:'profile-A',field:'allowedSkillsJson',add:['Owned new skill','extra']}),
    r=>r.proposal.changeJson=JSON.stringify({agentConfigId:'profile-A',field:'allowedSkillsJson',add:['Owned new skill'],remove:['existing']}),
    r=>r.proposal.bodyReview=body(),r=>r.proposal.generatedSkillState='catalog-confirmed',r=>r.extra='hidden'];
  for(const change of changes){const response={kind:'prepared',proposal:child()};change(response);
    const {gateway,calls,signatures}=await fixture({response:async()=>Response.json(response)});assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');
    await assert.rejects(gateway.prepareCreatedSkillGrant('creator',review()),e=>e.status===409);assert.equal(calls.length,1);assert.equal(signatures.length,0);}
});
test('CS-G10 exact no-op variants remain no-ops; changed or hidden no-op responses are rejected',async()=>{
  for(const [access,result] of [['already-authorized','already-authorized'],['no-profile','no-profile']]){
    const displayed=review(access==='no-profile'?{access,profileId:null,profileLabel:null}:{access});
    const {gateway,calls,signatures}=await fixture({response:async()=>Response.json({kind:result})});assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');
    assert.deepEqual(plain(await gateway.prepareCreatedSkillGrant('creator',displayed)),{kind:result});assert.equal(calls.length,1);assert.equal(signatures.length,0);
  }
  for(const response of [{kind:'prepared'},{kind:'no-profile',proposal:child()},{kind:'already-authorized',granted:true}]){
    const {gateway,signatures}=await fixture({response:async()=>Response.json(response)});assert.equal(typeof gateway.prepareCreatedSkillGrant,'function');
    await assert.rejects(gateway.prepareCreatedSkillGrant('creator',review()),e=>e.status===409);assert.equal(signatures.length,0);
  }
});

test('CS-G11 pending catalog still permits metadata-only preparation and NULL-owned admin views retain existing policy',async()=>{
  for(const catalog of ['pending','confirmed']){
    const row=creator();row.ownerUserId=null;row.createdSkillAccessReview.catalog=catalog;
    row.ordinarySkillCreationState=catalog==='pending'?'pending':'engine-catalog-confirmed';
    const prepared=child();prepared.ownerUserId=null;
    const {gateway,calls,signatures}=await fixture({response:async(url)=>Response.json(url.includes('?status=')?[row]:{kind:'prepared',proposal:prepared})});
    const shown=(await gateway.list('applied'))[0];assert.deepEqual(plain(shown.createdSkillAccessReview),row.createdSkillAccessReview);
    assert.equal(shown.ordinarySkillCreationState,row.ordinarySkillCreationState);
    const result=await gateway.prepareCreatedSkillGrant('creator',shown.createdSkillAccessReview);assert.equal(result.kind,'prepared');
    assert.equal(calls.length,2);assert.equal(signatures.length,0);
  }
});

test('CS-G12 an exact failed dedup child remains a separate signable review, not an applied grant',async()=>{
  const proposal=child();proposal.status='failed';proposal.revision=7;proposal.humanApprovalChallenge=challenge(7);
  const {gateway,calls,signatures}=await fixture({response:async()=>Response.json({kind:'prepared',proposal})});
  const result=await gateway.prepareCreatedSkillGrant('creator',review());assert.equal(result.kind,'prepared');
  assert.equal(result.proposal.status,'failed');assert.deepEqual(plain(result.proposal.humanApprovalChallenge),challenge(7));
  assert.equal(calls.length,1);assert.equal(signatures.length,0);
});

test('CS-G13 complete creation never retains injected inverse authority, and creation description is complete',async()=>{
  const row=creator();row.rollbackReview={...body(),action:'restore-skill-body'};row.humanRollbackChallenge=challenge();
  // The injected restore is itself well-formed and belongs to workflow-prompt-fix;
  // creation domain, not a malformed restore shape, must suppress it.
  const {gateway,calls,signatures}=await fixture({response:async()=>Response.json([row])});
  const shown=(await gateway.list('applied'))[0];assert.equal(shown.bodyReview.contentState,'complete');
  assert.equal(shown.bodyReview.action,'create-skill');assert.equal(shown.rollbackReview,null);assert.equal(shown.humanRollbackChallenge,null);
  await assert.rejects(gateway.revert('creator',{rollbackReview:shown.rollbackReview,humanRollbackChallenge:shown.humanRollbackChallenge}),e=>e.status===409);
  assert.equal(calls.length,1);assert.equal(signatures.length,0);
  const missingDescription=creator();missingDescription.bodyReview.targets[0].after.description=null;
  const negative=await fixture({response:async()=>Response.json([missingDescription])});const held=(await negative.gateway.list('applied'))[0];
  assert.equal(held.bodyReview.contentState,'invalid');assert.equal(held.humanApprovalChallenge,null);
  assert.equal(held.createdSkillAccessReview,undefined);assert.equal(held.ordinarySkillCreationState,undefined);
});
