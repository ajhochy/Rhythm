import assert from 'node:assert/strict';
import test from 'node:test';
import { createHermesInboxMain } from '../src/hermes-inbox-main.mjs';

function mainResponseFixture(t) {
  const context = { serverOrigin: 'http://127.0.0.1:4098', ownerUserId: 71, token: 'inert-fixture-bearer',
    authGeneration: 1, accountGeneration: 'fixture', documentEpoch: 1, window: {}, signer: {} };
  const forbidden = [];
  const deny = () => { forbidden.push('unexpected authority'); throw new Error('Unexpected authority'); };
  const adapter = createHermesInboxMain({ getContext: () => ({ ...context }), verifySession: deny, confirm: deny });
  t.after(() => assert.deepEqual(forbidden, []));
  return { context, adapter, deny };
}

for (const cause of ['owner retirement', 'caller abort']) {
  test(`inbox closes the exact late response before reporting ${cause}`, async t => {
    const f = mainResponseFixture(t), controller = new AbortController();
    let cancellationCount = 0, release, settled = false;
    const response = new Response(new ReadableStream({
      cancel() { cancellationCount++; return new Promise(resolve => { release = resolve; }); },
    }));
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:4098/hermes-notify/identity');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      if (cause === 'owner retirement') f.context.authGeneration++;
      else controller.abort();
      return response;
    });
    const operation = f.adapter.list({ after: 0, signal: controller.signal }).then(
      value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    try {
      for (let tick = 0; tick < 40 && !cancellationCount && !settled; tick++) await Promise.resolve();
      assert.equal(cancellationCount, 1);
      assert.equal(settled, false, 'requesting cancellation is not closed response evidence');
      release();
      assert.ok((await operation).error);
    } finally {
      if (!cancellationCount) { const cleanup = response.body.cancel(); release?.(); await cleanup; }
      else release?.();
      await operation;
    }
  });
}

test('inbox consumes the current authenticated identity and empty page without gaining decision authority', async t => {
  const f = mainResponseFixture(t), routes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    routes.push(String(url));
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer inert-fixture-bearer');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (String(url).endsWith('/hermes-notify/identity')) return Response.json({ version: 1, ownerUserId: 71 });
    if (String(url).endsWith('/hermes-notify/events?after=0')) return Response.json({ version: 1, events: [] });
    return f.deny();
  });
  assert.deepEqual(await f.adapter.list({ after: 0, signal: new AbortController().signal }), { version: 1, events: [] });
  assert.deepEqual(routes, ['http://127.0.0.1:4098/hermes-notify/identity', 'http://127.0.0.1:4098/hermes-notify/events?after=0']);
});
