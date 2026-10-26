// Run: npx tsx --test tests/packaged/helpers/packaged-harness-teardown.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import { waitForApiEngineReadiness } from '../feature-test.ts';
import { descendsFrom, listeningPid, releasePorts } from '../packaged-app.ts';

test('FH readiness: cold start requires the live event bridge', async (t) => {
  // Regression caught: a relaunched app reported engine-ready/bridge-unavailable while its first
  // post-ready reconciliation was outstanding, and POST /agent-sessions then stalled past 20s.
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'unavailable', bridgeLive: false, message: 'Opencode engine ready, event bridge unavailable' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;

  await assert.rejects(
    waitForApiEngineReadiness(origin, { timeoutMs: 300, intervalMs: 5, requireBridge: true }),
    /did not report ready within 300ms/,
  );
  await waitForApiEngineReadiness(origin, { timeoutMs: 300, intervalMs: 5 });
});

test('FH teardown: an owned listener that outlives its shell is released before the next launch', async (t) => {
  // Regression caught: a SIGKILLed packaged shell left api_server on 4001/4002, and every next test failed "Ports ... in use".
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => {});
    require('node:net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port); });
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  const [chunk] = await once(child.stdout, 'data');
  const port = Number(String(chunk).trim());
  const pid = listeningPid(port);
  assert.equal(pid, String(child.pid));
  assert.equal(descendsFrom(pid, process.pid), true);
  assert.equal(descendsFrom(pid, 999_999_999), false);

  await releasePorts([port], [pid], { graceMs: 300, killWaitMs: 3_000 });
  assert.equal(listeningPid(port), '');
});
