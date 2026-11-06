import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

test('composed desktop gateway preserves private session and human approval auth while ordinary profile reads keep local transport', async () => {
  assert.match(process.env.HOME ?? '', /\/rhythm-qualification\/handoff-2026-11-02\/final-web-gateway-[^/]+\/home$/);
  const vite = await createServer({ configFile: false, envDir: process.env.HOME,
    // The gateway's sole runtime import from the UI package is the real
    // RhythmGatewayError re-export. Load its defining module; no UI is mounted.
    resolve: { alias: { '@ajhochy/rhythm-workspace-ui': fileURLToPath(new URL('../../../packages/rhythm-workspace-ui/src/domain/types.ts', import.meta.url)) } },
    cacheDir: `${process.env.TMPDIR}/vite`, server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom' });
  const previousWindow = globalThis.window;
  try {
    const challenge = { proposalRevision: 3, decisionNonce: `org_3_${'d'.repeat(32)}`, payloadDigest: 'd'.repeat(64) };
    let signed;
    globalThis.window = { rhythmShell: { humanApproval: {
      signDecision: async (approvalId, status, decisionNonce, payloadDigest) => {
        signed = { approvalId, status, decisionNonce, payloadDigest };
        return { capability: 'synthetic-desktop-capability', signature: 'synthetic-signature' };
      },
    } } };
    const calls = [];
    const { createLiveGateway } = await vite.ssrLoadModule('/src/gateway/index.ts');
    const gateway = createLiveGateway({ apiBase: 'http://127.0.0.1:4098', engineBase: 'http://127.0.0.1:4097',
      expectedApiBase: 'http://127.0.0.1:4098', expectedEngineBase: 'http://127.0.0.1:4097',
      productionApiBase: 'https://api.example.test', taskToken: 'synthetic-owner-session' },
    async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json(init?.method === 'POST' ? { id: 'proposal', status: String(url).endsWith('/revert') ? 'reverted' : 'applied' } : []);
    });
    await gateway.domains.sessions.list();
    await gateway.domains.orgProposals.list('proposed');
    await gateway.domains.orgProposals.approve('proposal', false, undefined, challenge);
    assert.equal(calls.length, 3);
    assert.equal(new Headers(calls[0].init?.headers).get('Authorization'), 'Bearer synthetic-owner-session');
    assert.equal(new Headers(calls[1].init?.headers).get('Authorization'), 'Bearer synthetic-owner-session');
    assert.equal(calls[2].url, 'http://127.0.0.1:4098/agent-org-proposals/proposal/approve');
    assert.equal(new Headers(calls[2].init?.headers).get('Authorization'), 'Bearer synthetic-owner-session');
    assert.equal(new Headers(calls[2].init?.headers).get('X-Rhythm-Human-Approval'), 'synthetic-desktop-capability');
    assert.deepEqual(signed, { approvalId: 'proposal', status: 'approved', decisionNonce: challenge.decisionNonce, payloadDigest: challenge.payloadDigest });
    assert.deepEqual(JSON.parse(calls[2].init.body), { ...challenge, signature: 'synthetic-signature' });
    const rollbackReview = { action: 'rollback', targetType: 'agent_config', targetId: 'profile', profileLabel: 'Reviewed profile',
      field: 'system_prompt', currentValue: 'Current instructions', restoredValue: 'Previous instructions' };
    await gateway.domains.orgProposals.revert('proposal', { rollbackReview, humanRollbackChallenge: challenge });
    assert.equal(calls.length, 4);
    assert.equal(calls[3].url, 'http://127.0.0.1:4098/agent-org-proposals/proposal/revert');
    assert.equal(new Headers(calls[3].init.headers).get('Authorization'), 'Bearer synthetic-owner-session');
    assert.equal(new Headers(calls[3].init.headers).get('X-Rhythm-Human-Approval'), 'synthetic-desktop-capability');
    assert.deepEqual(JSON.parse(calls[3].init.body), { ...challenge, signature: 'synthetic-signature' });
    await gateway.domains.sessions.profiles();
    assert.equal(calls.length,5);assert.equal(calls[4].url,'http://127.0.0.1:4098/agent-configs');
    assert.equal(new Headers(calls[4].init?.headers).has('Authorization'),false);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await vite.close();
  }
});
