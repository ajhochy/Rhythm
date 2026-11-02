// Run: npx tsx --test tests/packaged/helpers/packaged-harness-teardown.test.mjs
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

import { waitForApiEngineReadiness } from '../feature-test.ts';
import { descendsFrom, listeningPid, releasePorts } from '../packaged-app.ts';
import * as harness from '../packaged-app.ts';

function mockInspection(t, inspect, signal = () => { throw new Error('Unexpected signal'); }) {
  t.mock.method(childProcess, 'execFileSync', inspect);
  t.mock.method(process, 'kill', signal);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

test('FH custody: only a clean lsof no-match means a free port', (t) => {
  mockInspection(t, () => { throw Object.assign(new Error('no match'), { status: 1, stdout: '', stderr: '' }); });
  assert.equal(listeningPid(4098), '');
});

test('FH custody: an unavailable listener inspection fails closed', (t) => {
  mockInspection(t, () => { throw Object.assign(new Error('permission denied'), { status: 1, stdout: '', stderr: 'permission denied' }); });
  assert.throws(() => listeningPid(4098), /listener|ownership|inspect/i);
});

test('FH custody: malformed successful listener output fails closed', (t) => {
  mockInspection(t, () => 'not-a-pid');
  assert.throws(() => listeningPid(4098), /listener|ownership|inspect/i);
});

test('FH custody: capture admits only descendants with unchanged process identity', (t) => {
  let inspected = 0;
  mockInspection(t, (command, args) => {
    if (command === '/usr/sbin/lsof') return '77777\n88888\n99999';
    assert.equal(command, '/bin/ps');
    const pid = args[args.indexOf('-p') + 1];
    if (args.includes('ppid=')) return pid === '88888' ? '1' : '44444';
    assert.ok(args.includes('lstart=') && args.includes('comm='));
    if (pid === '99999') return ++inspected === 1 ? 'old start /fixture/engine' : 'new start /fixture/engine';
    return `original start /fixture/process-${pid}`;
  });
  assert.equal(typeof harness.captureOwnedListeners, 'function');
  assert.deepEqual(harness.captureOwnedListeners([4098], 44444), [
    { pid: '77777', identity: 'original start /fixture/process-77777' },
  ]);
});

test('FH custody: teardown releases a listener only while its recorded identity matches', async (t) => {
  const signals = [];
  let listening = true;
  mockInspection(t, (command) => {
    if (command === '/usr/sbin/lsof') return listening ? '77777' : '';
    return 'original start /fixture/engine';
  }, (pid, signal) => { signals.push([pid, signal]); listening = false; return true; });
  await releasePorts([4098], [{ pid: '77777', identity: 'original start /fixture/engine' }], { graceMs: 0, killWaitMs: 0 });
  assert.deepEqual(signals, [[77777, 'SIGKILL']]);
});

test('FH custody: a reused PID is never signaled and blocks the next launch', async (t) => {
  const signals = [];
  mockInspection(t, (command) => command === '/usr/sbin/lsof' ? '77777' : 'replacement start /operator/runtime',
    (pid, signal) => { signals.push([pid, signal]); return true; });
  await assert.rejects(releasePorts([4098], [{ pid: '77777', identity: 'original start /fixture/engine' }],
    { graceMs: 0, killWaitMs: 0 }), /drain|remain|release/i);
  assert.deepEqual(signals, []);
});

test('FH custody: a recorded process that no longer listens is never signaled', async (t) => {
  const signals = [];
  mockInspection(t, (command) => command === '/usr/sbin/lsof' ? '88888' : 'original start /fixture/engine',
    (pid, signal) => { signals.push([pid, signal]); return true; });
  await assert.rejects(releasePorts([4098], [{ pid: '77777', identity: 'original start /fixture/engine' }],
    { graceMs: 0, killWaitMs: 0 }), /drain|remain|release/i);
  assert.deepEqual(signals, []);
});

test('FH custody: a listener that survives the owned signal fails teardown', async (t) => {
  const signals = [];
  mockInspection(t, (command) => command === '/usr/sbin/lsof' ? '77777' : 'original start /fixture/engine',
    (pid, signal) => { signals.push([pid, signal]); return true; });
  await assert.rejects(releasePorts([4098], [{ pid: '77777', identity: 'original start /fixture/engine' }],
    { graceMs: 0, killWaitMs: 0 }), /drain|remain|release/i);
  assert.deepEqual(signals, [[77777, 'SIGKILL']]);
});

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
  // Regression caught: a SIGKILLed packaged shell left API/gateway listeners behind, and every next test failed "Ports ... in use".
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

  const owned = harness.captureOwnedListeners([port], process.pid);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].pid, pid);
  await releasePorts([port], owned, { graceMs: 300, killWaitMs: 3_000 });
  assert.equal(listeningPid(port), '');
});
