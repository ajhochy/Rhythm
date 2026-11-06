import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Whole real gateway; the only import is the closed native-signing seam.
async function generatedGatewayFixture({ token = 'synthetic-account', response, signer } = {}) {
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
const preview = () => ({ kind: 'generated-skill-review-v1', contentState: 'complete', action: 'refine',
  skillName: 'Reviewed skill', description: 'Exact description', descriptionLength: 17,
  priorBody: 'Prior instructions\n', priorLength: 19, reviewedBody: 'Reviewed instructions\n', reviewedLength: 22, resultingStatus: 'active' });
const row = () => ({ id: 'proposal', kind: 'refine-skill', status: 'proposed', generatedSkillReview: preview(),
  generatedSkillState: 'awaiting-human-review', humanApprovalChallenge: { ...challenge },
  changeJson: '{"hidden":"custody"}', beforeSnapshotJson: 'hidden snapshot', provenanceJson: 'hidden provenance' });
test('G-G01 exact closed text is retained, custody is dropped, and only the held challenge is signed', async () => {
  const current = row(); const { gateway, calls, signatures } = await generatedGatewayFixture({ response: async (_url, init) =>
    Response.json(init.method === 'POST' ? { ...current, status: 'applied', generatedSkillState: 'committed-pending-reload' } : [current]) });
  const displayed = (await gateway.list('proposed'))[0];
  assert.deepEqual(JSON.parse(JSON.stringify(displayed.generatedSkillReview)), preview());
  assert.equal(displayed.changeJson, null); assert.equal('beforeSnapshotJson' in displayed, false); assert.equal('provenanceJson' in displayed, false);
  const result = await gateway.approve(displayed.id, false, undefined, displayed.humanApprovalChallenge);
  assert.equal(result.generatedSkillState, 'committed-pending-reload'); assert.equal(result.humanApprovalChallenge, null);
  assert.deepEqual(signatures, [{ approvalId: 'proposal', status: 'approved', decisionNonce: challenge.decisionNonce, payloadDigest: challenge.payloadDigest }]);
  assert.equal(calls.length, 2); assert.deepEqual(JSON.parse(calls[1].init.body), { ...challenge, signature: 'synthetic-signature' });
});
test('G-G02 malformed, missing, oversized and extra-field reviews lose all signing authority', async () => {
  const faults = [
    r => { delete r.generatedSkillReview; }, r => { r.generatedSkillReview = null; },
    r => { r.generatedSkillReview.priorBody = undefined; }, r => { r.generatedSkillReview.reviewedBody = null; },
    r => { r.generatedSkillReview.reviewedBody = 'x'.repeat(12001); r.generatedSkillReview.reviewedLength = 12001; },
    r => { r.generatedSkillReview.description = 'x'.repeat(1001); r.generatedSkillReview.descriptionLength = 1001; },
    r => { r.generatedSkillReview.root = '/hidden/root'; }, r => { r.generatedSkillReview.resultingStatus = 'disabled'; },
    r => { r.generatedSkillReview.priorLength++; }, r => { r.generatedSkillReview.action = 'run-command'; },
    r => { r.generatedSkillReview.contentState = 'expansion-required'; }, r => { r.generatedSkillReview.skillName = 'wrong\nname'; },
    r => { r.generatedSkillReview = { kind: 'generated-skill-review-v1', contentState: 'invalid' }; },
  ];
  for (const fault of faults) {
    const current = row(); fault(current);
    const { gateway, calls, signatures } = await generatedGatewayFixture({ response: async () => Response.json([current]) });
    const displayed = (await gateway.list('proposed'))[0];
    assert.equal(displayed.generatedSkillReview?.contentState, 'invalid'); assert.equal(displayed.humanApprovalChallenge, null);
    assert.equal(displayed.humanApprovalConditionalChallenge, null); assert.equal(displayed.changeJson, null);
    await assert.rejects(gateway.approve(displayed.id, false, undefined, displayed.humanApprovalChallenge), e => e.status === 409);
    assert.equal(calls.length, 1); assert.equal(signatures.length, 0);
  }
});
test('G-G03 explicit oversized state is safe, untruncated and never actionable', async () => {
  const current = row(); current.generatedSkillReview = { ...preview(), contentState: 'expansion-required',
    description: null, priorBody: null, reviewedBody: null, reviewedLength: 12001 };
  const { gateway } = await generatedGatewayFixture({ response: async () => Response.json([current]) });
  const displayed = (await gateway.list('proposed'))[0];
  assert.equal(displayed.generatedSkillReview.contentState, 'expansion-required');
  assert.equal(displayed.generatedSkillReview.reviewedBody, null); assert.equal(displayed.humanApprovalChallenge, null);
});
test('G-G04 disable and new-skill null bodies have distinct exact meanings; promotion cannot change prior text', async () => {
  for (const action of ['create', 'disable-legacy', 'promote-legacy']) {
    const current = row(); current.kind = 'workflow-prompt-fix'; const p = current.generatedSkillReview; p.action = action;
    if (action === 'create') { p.priorBody = null; p.priorLength = 0; }
    if (action === 'disable-legacy') { p.reviewedBody = null; p.reviewedLength = 0; p.resultingStatus = 'disabled'; }
    if (action === 'promote-legacy') { p.reviewedBody = p.priorBody; p.reviewedLength = p.priorLength; }
    const { gateway } = await generatedGatewayFixture({ response: async () => Response.json([current]) });
    assert.equal((await gateway.list('proposed'))[0].generatedSkillReview.contentState, 'complete');
    if (action === 'promote-legacy') {
      p.reviewedBody = 'Different text'; p.reviewedLength = p.reviewedBody.length;
      assert.equal((await gateway.list('proposed'))[0].humanApprovalChallenge, null);
    }
  }
});
test('G-G05 terminal or reconciliation state never regains approval from an injected challenge', async () => {
  for (const [status, state] of [['applied', 'committed-pending-reload'], ['reconciliation-required', 'reconciliation-required'], ['rejected', 'review-required']]) {
    const current = { ...row(), status, generatedSkillState: state };
    const { gateway } = await generatedGatewayFixture({ response: async () => Response.json([current]) });
    const displayed = (await gateway.list(status))[0];
    assert.equal(displayed.generatedSkillState, state); assert.equal(displayed.humanApprovalChallenge, null);
  }
});

test('G-G06 mixed proposal kind and generated action never retain a signing challenge', async () => {
  for (const action of ['refine', 'create', 'promote-legacy', 'replace-legacy', 'disable-legacy']) {
    const current = row(); const p = current.generatedSkillReview; p.action = action;
    current.kind = action === 'refine' ? 'workflow-prompt-fix' : 'refine-skill';
    if (action === 'create') { p.priorBody = null; p.priorLength = 0; }
    if (action === 'disable-legacy') { p.reviewedBody = null; p.reviewedLength = 0; p.resultingStatus = 'disabled'; }
    if (action === 'promote-legacy') { p.reviewedBody = p.priorBody; p.reviewedLength = p.priorLength; }
    const { gateway, calls, signatures } = await generatedGatewayFixture({ response: async () => Response.json([current]) });
    const displayed = (await gateway.list('proposed'))[0];
    assert.equal(displayed.generatedSkillReview.contentState, 'invalid');
    assert.equal(displayed.humanApprovalChallenge, null); assert.equal(displayed.humanApprovalConditionalChallenge, null);
    await assert.rejects(gateway.approve(displayed.id, false, undefined, displayed.humanApprovalChallenge), e => e.status === 409);
    assert.equal(calls.length, 1); assert.equal(signatures.length, 0);
  }
});

test('G-G07 catalog-confirmed is a terminal observation with no signing authority or custody export', async () => {
  const current = { ...row(), status: 'applied', generatedSkillState: 'catalog-confirmed' };
  const { gateway, signatures, calls } = await generatedGatewayFixture({ response: async () => Response.json([current]) });
  const displayed = (await gateway.list('applied'))[0];
  assert.equal(displayed.generatedSkillState, 'catalog-confirmed');
  assert.equal(displayed.humanApprovalChallenge, null); assert.equal(displayed.humanApprovalConditionalChallenge, null);
  assert.equal(displayed.changeJson, null); assert.equal('beforeSnapshotJson' in displayed, false);
  await assert.rejects(gateway.approve(displayed.id, false, undefined, displayed.humanApprovalChallenge), e => e.status === 409);
  assert.equal(signatures.length, 0); assert.equal(calls.length, 1);
});
