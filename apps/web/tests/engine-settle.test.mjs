import assert from 'node:assert/strict';
import test from 'node:test';

import { engineSettled } from '../src/gateway/engine-settle.ts';

test('engine settle: a failed engine probe during a restart resolves instead of rejecting', async () => {
  // Regression: the store chained health.engine() into an un-awaited promise, so a reload while the
  // engine bounced raised an uncaught "Engine health failed: Failed to fetch" renderer error.
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let probes = 0;
    const settled = engineSettled({ engine: async () => { probes += 1; throw new Error('Engine health failed: Failed to fetch'); } }, 0);
    assert.equal(await settled, undefined);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probes, 1);
    assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', onUnhandled); }
});

test('engine settle: waits for the probe before resolving', async () => {
  let release;
  const probe = new Promise((resolve) => { release = resolve; });
  let done = false;
  const settled = engineSettled({ engine: () => probe }, 0).then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(done, false);
  release({ service: 'engine', state: 'healthy' });
  await settled;
  assert.equal(done, true);
});
