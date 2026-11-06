import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Whole real gateway; the only import is the closed native-signing seam.
async function legacyGatewayFixture({ token = 'synthetic-account', response, signer, capability } = {}) {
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
  const calls = []; const signatures = []; const capabilities = [];
  const gateway = module.namespace.createLiveOrgProposalsGateway('http://127.0.0.1:4098', token,
    async (url, init) => { calls.push({ url, init }); return response ? response(url, init) : Response.json({ id: 'proposal', status: 'reverted' }); },
    async input => { signatures.push(JSON.parse(JSON.stringify(input))); return signer ? signer(input) : { capability: 'synthetic-capability', signature: 'synthetic-signature' }; }, async () => { capabilities.push(true); return capability ? capability() : 'synthetic-capability'; });
  return { gateway, calls, signatures, capabilities };
}


const held = () => ({ kind: 'legacy-skill-preparation-v1', proposalRevision: 2, skillName: 'Owned draft', description: null,
  priorBody: 'Exact prior\n', candidateBody: 'Suggested replacement\n' });
const challenge = { proposalRevision: 3, decisionNonce: `org_3_${'d'.repeat(32)}`, payloadDigest: 'd'.repeat(64) };
function prepared(action, replacementBody) {
  const priorBody = held().priorBody; const reviewedBody = action === 'disable-legacy' ? null : action === 'replace-legacy' ? replacementBody : priorBody;
  return { id: 'p', status: 'proposed', kind: 'workflow-prompt-fix', humanApprovalChallenge: challenge, legacySkillPreparation: null,
    generatedSkillState: 'awaiting-human-review', generatedSkillReview: { kind: 'generated-skill-review-v1', contentState: 'complete', action,
      skillName: 'Owned draft', description: null, descriptionLength: 0, priorBody, priorLength: priorBody.length,
      reviewedBody, reviewedLength: reviewedBody?.length ?? 0, resultingStatus: action === 'disable-legacy' ? 'disabled' : 'active' } };
}
test('L-G01 each explicit action uses capability and exact held revision, without signing or application', async () => {
  for (const action of ['promote-legacy', 'replace-legacy', 'disable-legacy']) {
    const body = action === 'replace-legacy' ? 'Explicit entire replacement\n' : undefined;
    const { gateway, calls, signatures, capabilities } = await legacyGatewayFixture({ response: async () => Response.json(prepared(action, body)) });
    assert.equal(typeof gateway.prepareLegacySkill, 'function');
    const result = await gateway.prepareLegacySkill('p', held(), action, body);
    assert.equal(result.generatedSkillReview.action, action); assert.deepEqual(signatures, []); assert.equal(capabilities.length, 1);
    assert.equal(calls.length, 1); assert.equal(calls[0].url.endsWith('/p/prepare-generated-skill'), true);
    assert.equal(new Headers(calls[0].init.headers).get('Authorization'), 'Bearer synthetic-account');
    assert.equal(new Headers(calls[0].init.headers).get('X-Rhythm-Human-Approval'), 'synthetic-capability');
    assert.deepEqual(JSON.parse(calls[0].init.body), { proposalRevision: 2, action, ...(body ? { replacementBody: body } : {}) });
  }
});
test('L-G02 absent account, malformed display, implicit action and missing replacement stop before capability or HTTP', async () => {
  for (const [token, display, action, body] of [[null, held(), 'promote-legacy'], ['owner', {}, 'promote-legacy'],
    ['owner', { ...held(), extra: 'hidden' }, 'disable-legacy'], ['owner', held(), 'guess'], ['owner', held(), 'replace-legacy'],
    ['owner', held(), 'replace-legacy', 'x'.repeat(12001)], ['owner', held(), 'promote-legacy', 'changed']]) {
    const { gateway, calls, capabilities } = await legacyGatewayFixture({ token });
    assert.equal(typeof gateway.prepareLegacySkill, 'function');
    await assert.rejects(gateway.prepareLegacySkill('p', display, action, body), e => [401, 409].includes(e.status));
    assert.equal(capabilities.length, 0); assert.equal(calls.length, 0);
  }
});
test('L-G03 preparation cannot silently accept a changed action, target, prior, replacement or unrelated revision', async () => {
  for (const mutate of [r => { r.id = 'foreign'; }, r => { r.generatedSkillReview.action = 'promote-legacy'; },
    r => { r.generatedSkillReview.skillName = 'Foreign'; }, r => { r.generatedSkillReview.description = 'different'; r.generatedSkillReview.descriptionLength = 9; },
    r => { r.generatedSkillReview.priorBody = 'Changed\n'; r.generatedSkillReview.priorLength = 8; },
    r => { r.generatedSkillReview.reviewedBody = 'Changed\n'; r.generatedSkillReview.reviewedLength = 8; },
    r => { r.humanApprovalChallenge = { proposalRevision: 4, decisionNonce: `org_4_${'a'.repeat(32)}`, payloadDigest: 'a'.repeat(64) }; }]) {
    const row = prepared('replace-legacy', 'Explicit entire replacement\n'); mutate(row);
    const { gateway, signatures } = await legacyGatewayFixture({ response: async () => Response.json(row) });
    assert.equal(typeof gateway.prepareLegacySkill, 'function');
    await assert.rejects(gateway.prepareLegacySkill('p', held(), 'replace-legacy', 'Explicit entire replacement\n'), e => e.status === 409);
    assert.deepEqual(signatures, []);
  }
});
test('L-G04 held preparation data is copied before asynchronous capability acquisition', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }); const display = held();
  const { gateway, calls } = await legacyGatewayFixture({ capability: async () => { await gate; return 'synthetic-capability'; },
    response: async () => Response.json(prepared('promote-legacy')) });
  assert.equal(typeof gateway.prepareLegacySkill, 'function');
  const pending = gateway.prepareLegacySkill('p', display, 'promote-legacy'); display.proposalRevision = 999; display.priorBody = 'new';
  release(); await pending; assert.equal(JSON.parse(calls[0].init.body).proposalRevision, 2);
});
test('L-G05 a legacy recommendation is non-actionable until explicitly prepared', async () => {
  const row = { id: 'p', status: 'proposed', kind: 'refine-skill', legacySkillPreparation: held(),
    generatedSkillReview: { kind: 'generated-skill-review-v1', contentState: 'invalid' }, generatedSkillState: 'awaiting-human-review', humanApprovalChallenge: challenge };
  const { gateway } = await legacyGatewayFixture({ response: async () => Response.json([row]) });
  const displayed = (await gateway.list('proposed'))[0];
  assert.deepEqual(JSON.parse(JSON.stringify(displayed.legacySkillPreparation)), held());
  assert.equal(displayed.humanApprovalChallenge, null);
});
