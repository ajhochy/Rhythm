import assert from 'node:assert/strict';
import test from 'node:test';
import { packagedRuntimeConfiguration } from '../packaged-runtime.mjs';

test('sandbox runtime has no fallback without explicit synthetic port authority', () => {
  // Bug: a forgotten fixture flag lets the packaged harness launch against the user's regular profile.
  for (const manifest of [undefined, {}, { syntheticActor: {} }])
    assert.throws(() => packagedRuntimeConfiguration(manifest, true), /sandbox.*fixture|fixture.*sandbox/i);
});

test('sandbox runtime routes every endpoint and listener from one approved manifest', () => {
  // Bug: one test or cleanup endpoint retains a live-port constant after the host is isolated.
  const runtime = packagedRuntimeConfiguration({ syntheticActor: {}, sandboxPorts: { api: 4098, engine: 4097, gateway: 4099, relay: 4100 } }, true);
  assert.equal(runtime.api, 'http://127.0.0.1:4098');
  assert.equal(runtime.engine, 'http://127.0.0.1:4097');
  assert.equal(runtime.gateway, 'http://127.0.0.1:4099');
  assert.deepEqual(runtime.runtimePorts, [4098, 4097, 4099]);
  assert.deepEqual(runtime.launchPorts, [4098, 4097, 4099, 4100]);
});

test('normal discovery retains the explicit ordinary desktop control', () => {
  const runtime = packagedRuntimeConfiguration(undefined, false);
  assert.deepEqual(runtime.runtimePorts, [4001, 4096, 4002]);
});

test('a sandbox port override without a synthetic actor is never honored', () => {
  assert.throws(() => packagedRuntimeConfiguration({ sandboxPorts: { api: 4098, engine: 4097, gateway: 4099, relay: 4100 } }), /synthetic/i);
});
