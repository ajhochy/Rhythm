import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Executes the complete gateway without a browser, key store, network or listener.
async function gateway(token, signer) {
  const source = readFileSync(new URL('../src/gateway/org-proposals.ts', import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  const context = vm.createContext({ Headers, TextEncoder });
  const module = new vm.SourceTextModule(output, { context });
  await module.link((specifier) => {
    assert.equal(specifier, '../security/humanApprovalSigner');
    return new vm.SyntheticModule(['humanApprovalCapability', 'signApprovalDecision'], function () {
      this.setExport('humanApprovalCapability', async () => { throw new Error('Native bridge unavailable'); });
      this.setExport('signApprovalDecision', async () => { throw new Error('Native bridge unavailable'); });
    }, { context });
  });
  await module.evaluate();
  const calls = [];
  const instance = module.namespace.createLiveOrgProposalsGateway('http://127.0.0.1:4098', token,
    async (url, init) => { calls.push({ url, init }); return Response.json({ id: 'proposal', status: 'applied' }); }, signer);
  return { instance, calls };
}

test('human approval gateway requires an account before releasing desktop authority', async () => {
  let reads = 0;
  const { instance, calls } = await gateway(undefined, async () => { reads++; return 'synthetic-capability'; });
  await assert.rejects(instance.approve('proposal'), (error) => error.status === 401);
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
});

const challenge = {
  proposalRevision: 7,
  decisionNonce: `org_7_${'c'.repeat(32)}`,
  payloadDigest: 'c'.repeat(64),
};

test('human approval gateway never signs or sends an undisplayed proposal state', async () => {
  let reads = 0;
  const { instance, calls } = await gateway('synthetic-owner-session', async () => {
    reads++;
    return { capability: 'synthetic-capability', signature: 'synthetic-signature' };
  });
  await assert.rejects(instance.approve('proposal'), (error) => error.status === 409);
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
});

test('human approval gateway fails closed when the native capability is absent or unavailable', async () => {
  for (const capability of [async () => '', async () => { throw new Error('Bridge closed'); }]) {
    const { instance, calls } = await gateway('synthetic-owner-session', capability);
    await assert.rejects(instance.approve('proposal', false, undefined, challenge), (error) => error.status === 503);
    assert.equal(calls.length, 0);
  }
});

test('human approval gateway signs the exact displayed revision and preserves evaluated and tool confirmation', async () => {
  let reads = 0;
  let signed;
  const { instance, calls } = await gateway('synthetic-owner-session', async (input) => {
    reads++; signed = JSON.parse(JSON.stringify(input));
    return { capability: 'synthetic-capability', signature: 'synthetic-signature' };
  });
  const proof = { expectedEvaluationId: 'evaluation', finalCandidateHash: 'a'.repeat(64), originalHash: 'b'.repeat(64) };
  await instance.approve('proposal id', true, proof, challenge);
  assert.equal(reads, 1);
  assert.deepEqual(signed, { approvalId: 'proposal id', status: 'approved', decisionNonce: challenge.decisionNonce, payloadDigest: challenge.payloadDigest });
  assert.equal(calls[0].url, 'http://127.0.0.1:4098/agent-org-proposals/proposal%20id/approve');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(new Headers(calls[0].init.headers).get('Authorization'), 'Bearer synthetic-owner-session');
  assert.equal(new Headers(calls[0].init.headers).get('X-Rhythm-Human-Approval'), 'synthetic-capability');
  assert.deepEqual(JSON.parse(calls[0].init.body), { toolSafetyConfirmation: 'approve-conditional-tool-install', ...proof, ...challenge, signature: 'synthetic-signature' });
  await instance.reject('proposal');
  await assert.rejects(instance.revert('proposal'), (error) => error.status === 409);
  assert.equal(reads, 1);
  assert.equal(calls.slice(1).every(({ init }) => !new Headers(init.headers).has('X-Rhythm-Human-Approval')), true);
});
