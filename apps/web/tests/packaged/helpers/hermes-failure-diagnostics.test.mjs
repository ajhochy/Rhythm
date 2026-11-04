// Run: npx tsx --test tests/packaged/helpers/hermes-failure-diagnostics.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { captureProcessDiagnostics, descendantPids } from './hermes-failure-diagnostics.ts';

test('descendants include grandchildren and never unrelated processes', () => {
  const ps = ' 10 1\n 11 10\n 12 11\n 13 10\n 20 1\n 21 20\n';
  assert.deepEqual(descendantPids(ps, 10).sort(), [11, 12, 13]);
});

test('a hung app tree is sampled per process and attached, with ps context', async (t) => {
  // Stand-in for the frozen app: a shell whose child sleeps; both must be sampled.
  const root = spawn('/bin/sh', ['-c', "/bin/sleep 60 & sleeper=$!; trap 'kill -TERM \"$sleeper\" 2>/dev/null; wait \"$sleeper\" 2>/dev/null; exit 0' TERM; wait \"$sleeper\""], { stdio: 'ignore' });
  const out = mkdtempSync(join(tmpdir(), 'hermes-diag-'));
  t.after(async () => {
    if (root.exitCode === null && root.signalCode === null) {
      const closed = once(root, 'close', { signal: AbortSignal.timeout(5_000) });
      root.kill('SIGTERM');
      await closed;
    }
    rmSync(out, { recursive: true, force: true });
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  const attached = [];
  const info = { outputPath: (name) => join(out, name), attach: async (name, options) => { attached.push({ name, ...options }); } };
  await captureProcessDiagnostics(root.pid, info);
  const samples = attached.filter(entry => entry.name.startsWith('sample-'));
  assert.equal(samples.length, 2, JSON.stringify(attached.map(entry => entry.name)));
  for (const sample of samples) assert.match(readFileSync(sample.path, 'utf8'), /Call graph:/);
  assert.match(attached.find(entry => entry.name === 'process-tree').body, /sleep 60/);
});
