import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// Actual gateway factory/composition. Network is replaced only at its existing
// fetcher parameter. No new domain is imported by this test: old source reaches
// the assertion that the composed gateway lacks the domain.
const API = 'http://127.0.0.1:4098', ENGINE = 'http://127.0.0.1:4097';
const binding = { version: 1, digest: '7'.repeat(64) };
const config = { apiBase: API, engineBase: ENGINE, expectedApiBase: API, expectedEngineBase: ENGINE,
  productionApiBase: API, qualificationLocalProductionApiBase: API, taskToken: 'synthetic-contract-bearer' };
async function factory(t) {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'pending-trigger-vite-'));
  // Parent supplies private TMP. Cache retained even on failure; no broad cleanup.
  const vite = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    envFile: false, publicDir: false, cacheDir, css: { postcss: { plugins: [] } },
    resolve: { alias: { '@ajhochy/rhythm-workspace-ui': fileURLToPath(new URL('../../../packages/rhythm-workspace-ui/src', import.meta.url)) },
      dedupe: ['react', 'react-dom', 'lucide-react'] },
    server: { middlewareMode: true, ws: false }, appType: 'custom' });
  t.after(async () => { await vite.close(); });
  return (await vite.ssrLoadModule('/src/gateway/index.ts')).createLiveGateway;
}

test('T1-G1: actual composed live gateway keeps the owned bearer on list/Open and transmits only the binding', async t => {
  const createLiveGateway = await factory(t), calls = [];
  const gateway = createLiveGateway(config, async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization'),
      body: init?.body == null ? null : JSON.parse(String(init.body)) });
    return Response.json(String(input).endsWith('/open-draft')
      ? { triggerId: 31, state: 'ready', sessionId: 'owned-draft', profileId: 'owned-profile', draft: 'Synthetic editable payload', openDraftBinding: binding }
      : []);
  });
  assert.ok(gateway.domains.pendingTriggers, 'actual factory must compose the protected pendingTriggers domain');
  assert.deepEqual(await gateway.domains.pendingTriggers.list(), []);
  const result = await gateway.domains.pendingTriggers.openDraft(31, binding);
  assert.equal(result.sessionId, 'owned-draft'); assert.equal(result.draft, 'Synthetic editable payload');
  assert.deepEqual(calls, [
    { url: `${API}/claude-triggers`, method: 'GET', auth: 'Bearer synthetic-contract-bearer', body: null },
    { url: `${API}/claude-triggers/31/open-draft`, method: 'POST', auth: 'Bearer synthetic-contract-bearer', body: binding },
  ]);
});

test('T1-G2: protected trigger auth does not alter ordinary local bearer stripping', async t => {
  const createLiveGateway = await factory(t), calls = [];
  const gateway = createLiveGateway({ ...config, productionApiBase: 'https://api.example.invalid', qualificationLocalProductionApiBase: undefined },
    async (input, init) => { calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') }); return Response.json([]); });
  assert.ok(gateway.domains.pendingTriggers, 'actual factory must compose the protected pendingTriggers domain');
  await gateway.domains.pendingTriggers.list(); await gateway.domains.sessions.list(); await gateway.domains.sessions.profiles();
  assert.deepEqual(calls, [{ url: `${API}/claude-triggers`, auth: 'Bearer synthetic-contract-bearer' },
    { url: `${API}/agent-sessions?scope=chats`, auth: 'Bearer synthetic-contract-bearer' },
    { url: `${API}/agent-configs`, auth: null }]);
});

test('T1-G3: actual gateway propagates unavailable reads and uncertain Open without retry or empty success', async t => {
  const createLiveGateway = await factory(t), calls = [];
  const gateway = createLiveGateway(config, async (input) => { calls.push(String(input));
    return Response.json({ error: { code: 'OPEN_DRAFT_UNCERTAIN', message: 'Open outcome uncertain' } }, { status: 503 }); });
  assert.ok(gateway.domains.pendingTriggers, 'actual factory must compose the protected pendingTriggers domain');
  await assert.rejects(gateway.domains.pendingTriggers.list());
  await assert.rejects(gateway.domains.pendingTriggers.openDraft(31, binding));
  assert.deepEqual(calls, [`${API}/claude-triggers`, `${API}/claude-triggers/31/open-draft`]);
});
