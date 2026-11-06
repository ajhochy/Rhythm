// Regression: --smoke used to load the real agents UI with live/default egress.
import assert from 'node:assert/strict';
import test from 'node:test';
import { installSmokeNetworkIsolation, SMOKE_NETWORK_PROBE_URL } from '../src/smoke-network-isolation.mjs';

function fixture(artifactFrame = false) {
  let handler;
  const policy = installSmokeNetworkIsolation({
    electronSession: { webRequest: { onBeforeRequest: (value) => { handler = value; } } },
    assetRoot: '/owned/web/dist', artifactFrame,
  });
  const request = (url) => {
    let result;
    handler({ url, method: 'GET' }, (value) => { result = value; });
    return result;
  };
  return { policy, request };
}

test('SMI01: actual policy closes live, sandbox, external and websocket transport before observer', () => {
  const f = fixture();
  for (const url of ['http://127.0.0.1:4001/health', 'http://127.0.0.1:4096/global/event',
    'http://127.0.0.1:4098/agent-sessions', 'http://[::1]:4097/global/health',
    'https://api.vcrcapps.com/auth/me', 'https://example.invalid/a', 'ws://127.0.0.1:4001/ws',
    'wss://example.invalid/ws', 'file:///etc/hosts', 'file:///owned/web/dist-other/a.js']) {
    assert.deepEqual(f.request(url), { cancel: true }, url);
  }
  assert.equal(f.policy.blocked(), 10);
  assert.equal(f.policy.probeBlocked(), false);
  assert.deepEqual(f.request(SMOKE_NETWORK_PROBE_URL), { cancel: true });
  assert.equal(f.policy.probeBlocked(), true);
});

test('SMI01: only owned source protocol/files and inert URLs survive; artifact opt-in is one local control', () => {
  const f = fixture();
  for (const url of ['rhythm://app/index.html#/agents', 'rhythm://other/index.html',
    'file:///owned/web/dist/assets/app.js', 'about:blank', 'data:image/png;base64,AA==',
    'blob:rhythm://app/owned']) assert.deepEqual(f.request(url), { cancel: false }, url);
  const local = 'rhythm-artifact://app/00000000-0000-4000-8000-000000000801';
  assert.deepEqual(f.request(local), { cancel: true });
  const a = fixture(true);
  assert.deepEqual(a.request(local), { cancel: false });
  for (const url of [local + '?token=x', local.replace('801', '802'), local.replace('app/', 'foreign/'),
    'https://api.vcrcapps.com/live-artifacts/00000000-0000-4000-8000-000000000801/render']) {
    assert.deepEqual(a.request(url), { cancel: true }, url);
  }
});

test('SMI03: Node fetch is rejected without invoking any transport or reading a Request', async () => {
  const f = fixture();
  let inspected = 0;
  await assert.rejects(f.policy.fetch({ get url() { inspected++; return 'http://127.0.0.1:4001'; } }), /smoke_network_unavailable/);
  assert.equal(inspected, 0);
});
