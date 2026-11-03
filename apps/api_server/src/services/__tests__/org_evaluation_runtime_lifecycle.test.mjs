import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeChild, fakeProcess, flush, loadSource } from './org_evaluation_lifecycle_harness.mjs';

const token = 'a'.repeat(64);
function fixture() {
  const process = fakeProcess();
  const timers = new Map(); let next = 0;
  const fs = { realpathSync: value => value, existsSync: () => true,
    lstatSync: value => ({ isDirectory: () => !value.endsWith('.db') && !value.endsWith('opencode'), isFile: () => true }),
    mkdirSync() {}, readFileSync: () => Buffer.from('private binary') };
  const child = fakeChild();
  const modules = { 'node:fs': fs, 'node:http': { createServer() { throw Error('Network forbidden'); } },
    'node:child_process': { spawn: () => child, execFileSync() { throw Error('Execution forbidden'); } } };
  const options = { process, modules, timers: { setTimeout(fn, delay) { const id = ++next; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); } } };
  const runtime = loadSource('org_evaluation_runtime', options);
  return { ...options, vmOptions: options, runtime, child, timers,
    fire(delay) { for (const [id, timer] of timers) if (timer.delay === delay) { timers.delete(id); timer.fn(); break; } } };
}
function acknowledge(child) { child.stdio[4].emit('data', Buffer.from(JSON.stringify({ token, closed: true }) + '\n')); }
function run(f) { return f.runtime.runEvaluationWorkerChildAsync(f.child, { sample: true }, { shutdownToken: token, timeoutMs: 50 }); }

test('worker custody: success waits for exact child close and private shutdown acknowledgement', async () => {
  // Regression: a receipt could outlive the worker engine and its deleted fixture.
  const f = fixture(); let settled = false;
  const pending = run(f).then(value => { settled = true; return value; });
  f.child.stdout.emit('data', Buffer.from('receipt'));
  acknowledge(f.child); await flush(); assert.equal(settled, false);
  f.child.close(); assert.equal((await pending).stdout, 'receipt');
  assert.equal(f.process.listenerCount('SIGINT'), 0);
});

test('worker custody: timeout interrupts only owned child once and cannot accept late success', async () => {
  const f = fixture(); const pending = run(f); const failure = assert.rejects(pending, /timed out/);
  f.fire(50); f.process.emit('SIGTERM');
  assert.deepEqual(f.child.signals, ['SIGINT']);
  acknowledge(f.child); f.child.close(); await failure;
});

test('worker custody: missing close refuses cleanup even when a shutdown claim arrives', async () => {
  const f = fixture(); const pending = run(f); const failure = assert.rejects(pending,
    error => error.evaluationCleanupUncertain === true && /close/.test(error.message));
  f.fire(50); acknowledge(f.child); f.fire(20_000); await failure;
  assert.deepEqual(f.child.signals, ['SIGINT']);
});

test('worker custody: exit without private acknowledgement retains fixture', async () => {
  const f = fixture(); const pending = run(f); const failure = assert.rejects(pending,
    error => error.evaluationCleanupUncertain === true);
  f.child.close(); await failure;
});

test('worker custody: worker failure with cleanup proof is failed but safe to remove', async () => {
  const f = fixture(); const pending = run(f); const failure = assert.rejects(pending,
    error => error.evaluationCleanupUncertain !== true && /failed/.test(error.message));
  acknowledge(f.child); f.child.close(1); await failure;
});

test('worker custody: process interruption waits and rejects an otherwise successful worker', async () => {
  const f = fixture(); let settled = false;
  const pending = run(f).finally(() => { settled = true; });
  const failure = assert.rejects(pending, /interrupted/);
  f.process.emit('SIGINT'); await flush(); assert.equal(settled, false);
  assert.deepEqual(f.child.signals, ['SIGINT']); acknowledge(f.child); f.child.close(); await failure;
});

test('worker custody: observed exit prevents signaling while inherited pipes still await close', async () => {
  const f = fixture(); const pending = run(f); const failure = assert.rejects(pending, /timed out/);
  f.child.exitCode = 0; f.fire(50); assert.deepEqual(f.child.signals, []);
  acknowledge(f.child); f.child.close(); await failure;
});

test('worker custody: engine group must drain after worker close before success', async () => {
  const f = fixture(); let processes = '1 1\n65432 65432\n', settled = false;
  f.modules['node:child_process'].execFileSync = (file, args) => {
    assert.equal(file, '/bin/ps'); assert.deepEqual(Array.from(args), ['-axo', 'pid=,pgid=']); return processes;
  };
  const pending = run(f).finally(() => { settled = true; });
  f.child.stdio[4].emit('data', Buffer.from('{"engineProcessGroup":65432}\n'));
  acknowledge(f.child); f.child.close(); await flush(); assert.equal(settled, false);
  processes = '1 1\n'; f.fire(200); await pending; assert.deepEqual(f.child.signals, []);
});

test('worker custody: persistent engine group retains fixture without any group signal', async () => {
  const f = fixture(); f.modules['node:child_process'].execFileSync = () => '1 1\n65433 65432\n';
  const pending = run(f); const failure = assert.rejects(pending,
    error => error.evaluationCleanupUncertain === true && /group/.test(error.message));
  f.child.stdio[4].emit('data', Buffer.from('{"engineProcessGroup":65432}\n'));
  acknowledge(f.child); f.child.close();
  for (let n = 0; n < 51; n++) { await flush(); f.fire(200); }
  await failure; assert.deepEqual(f.child.signals, []);
});

test('worker custody: failed global process inspection is not proof of group vacancy', async () => {
  const f = fixture(); f.modules['node:child_process'].execFileSync = () => { throw Error('inspection denied'); };
  const pending = run(f); const failure = assert.rejects(pending,
    error => error.evaluationCleanupUncertain === true && /inspection/.test(error.message));
  f.child.stdio[4].emit('data', Buffer.from('{"engineProcessGroup":65432}\n'));
  acknowledge(f.child); f.child.close(); await failure;
});

test('worker custody: duplicate group registrations normalize and malformed protocol refuses cleanup', async () => {
  const f = fixture(); let reads = 0;
  f.modules['node:child_process'].execFileSync = () => { reads++; return '1 1\n'; };
  const pending = run(f);
  f.child.stdio[4].emit('data', Buffer.from('{"engineProcessGroup":65432}\n{"engineProcessGroup":65432}\n'));
  acknowledge(f.child); f.child.close(); await pending; assert.equal(reads, 1);
  const broken = fixture(); const rejected = run(broken);
  const failure = assert.rejects(rejected, error => error.evaluationCleanupUncertain === true);
  broken.child.stdio[4].emit('data', Buffer.from('{"engineProcessGroup":-1}\n'));
  acknowledge(broken.child); broken.child.close(); await failure;
});

test('worker custody: excessive engine group registrations cannot qualify cleanup', async () => {
  const f = fixture(); const pending = run(f);
  const failure = assert.rejects(pending, error => error.evaluationCleanupUncertain === true);
  for (let index = 0; index < 9; index++)
    f.child.stdio[4].emit('data', Buffer.from(JSON.stringify({ engineProcessGroup: 65400 + index }) + '\n'));
  acknowledge(f.child); f.child.close(); await failure;
});

test('bridge custody: close awaits exact child and refuses uncertain teardown without group kill', async () => {
  const f = fixture(); const bridgeModule = loadSource('org_evaluation_managed_bridge_parent', f.vmOptions);
  const starting = bridgeModule.startPrivateManagedBridgeAsync({ workerRoot: '/private/tmp/worker',
    dbPath: '/private/tmp/worker/rhythm.db', workspacePath: '/private/tmp/worker/workspace',
    pinnedBinary: '/private/tmp/worker/opencode', enginePort: 62001, ownerUserId: 1 });
  f.child.stdout.emit('data', Buffer.from('{"ready":true,"port":62002}\n'));
  const bridge = await starting;
  const closing = bridge.close(); const failure = assert.rejects(closing,
    error => error.evaluationCleanupUncertain === true);
  f.fire(2000); await flush(); assert.deepEqual(f.child.signals, ['SIGINT']);
  f.fire(10_000); await failure;
});

test('bridge custody: startup failure waits for owned child close before rejecting', async () => {
  const f = fixture(); const bridgeModule = loadSource('org_evaluation_managed_bridge_parent', f.vmOptions);
  let settled = false;
  const starting = bridgeModule.startPrivateManagedBridgeAsync({ workerRoot: '/private/tmp/worker',
    dbPath: '/private/tmp/worker/rhythm.db', workspacePath: '/private/tmp/worker/workspace',
    pinnedBinary: '/private/tmp/worker/opencode', enginePort: 62001, ownerUserId: 1 })
    .finally(() => { settled = true; });
  const failure = assert.rejects(starting, /did not start/);
  f.fire(8000); await flush(); assert.equal(settled, false);
  assert.deepEqual(f.child.signals, ['SIGINT']); f.child.close(1); await failure;
});

test('bridge custody: normal EOF shutdown is idempotent and waits for close before observations', async () => {
  const f = fixture(); const bridgeModule = loadSource('org_evaluation_managed_bridge_parent', f.vmOptions);
  const starting = bridgeModule.startPrivateManagedBridgeAsync({ workerRoot: '/private/tmp/worker',
    dbPath: '/private/tmp/worker/rhythm.db', workspacePath: '/private/tmp/worker/workspace',
    pinnedBinary: '/private/tmp/worker/opencode', enginePort: 62001, ownerUserId: 1 });
  f.child.stdout.emit('data', Buffer.from('{"ready":true,"port":62002}\n'));
  const bridge = await starting; let finished = false;
  const closing = bridge.close().then(value => { finished = true; return value; });
  f.child.stdout.emit('data', Buffer.from('{"observations":[]}\n')); await flush(); assert.equal(finished, false);
  f.child.close(); assert.equal((await closing).length, 0); assert.equal((await bridge.close()).length, 0);
  assert.deepEqual(f.child.signals, []);
});

test('bridge custody: startup stdin failure still awaits owned child close', async () => {
  const f = fixture(); const bridgeModule = loadSource('org_evaluation_managed_bridge_parent', f.vmOptions);
  f.child.stdin.write = () => { throw Error('stdin failed'); };
  let finished = false;
  const pending = bridgeModule.startPrivateManagedBridgeAsync({ workerRoot: '/private/tmp/worker',
    dbPath: '/private/tmp/worker/rhythm.db', workspacePath: '/private/tmp/worker/workspace',
    pinnedBinary: '/private/tmp/worker/opencode', enginePort: 62001, ownerUserId: 1 })
    .finally(() => { finished = true; });
  const failure = assert.rejects(pending, /stdin failed/);
  await flush(); assert.equal(finished, false); assert.deepEqual(f.child.signals, ['SIGINT']);
  f.child.emit('exit', 1); f.child.close(1); await failure; assert.equal(f.timers.size, 0);
});

function markerFixture() {
  const f = fixture(); const files = new Map();
  const directory = '/private/tmp/qualification/logs/evaluation-processes';
  f.process.env.RHYTHM_EVALUATION_LIFECYCLE_DIR = directory; f.process.getuid = () => 501;
  f.modules['node:fs'] = {
    realpathSync: value => value,
    lstatSync: value => ({ uid: 501, mode: value === directory ? 0o700 : 0o600,
      isDirectory: () => value === directory, isFile: () => files.has(value), isSymbolicLink: () => false }),
    writeFileSync: (path, value, options) => { assert.equal(options.mode, 0o600); files.set(path, value); },
    readFileSync: path => files.get(path), readdirSync: () => [...files.keys()].map(path => path.split('/').at(-1)),
  };
  return { ...f, directory, files, runtime: loadSource('org_evaluation_runtime', f.vmOptions) };
}

test('lifecycle marker: pending blocks outer deletion until explicit confirmed completion', () => {
  const f = markerFixture();
  const lifecycle = f.runtime.beginEvaluationLifecycle('/private/tmp/owned/worker');
  assert.equal(f.files.size, 1);
  const [path, bytes] = [...f.files.entries()][0];
  assert.match(path, /\/lifecycle-[a-f0-9-]+\.json$/);
  assert.deepEqual(JSON.parse(bytes), { schemaVersion: 1, status: 'pending', workerRoot: '/private/tmp/owned/worker' });
  assert.throws(() => f.runtime.assertEvaluationLifecyclesClosed('/private/tmp/owned'),
    error => error.evaluationCleanupUncertain === true);
  lifecycle.complete(); f.runtime.assertEvaluationLifecyclesClosed('/private/tmp/owned');
  assert.equal(JSON.parse(f.files.get(path)).status, 'complete');
});

test('lifecycle marker: malformed evidence and worker-writable marker directory fail closed', () => {
  const f = markerFixture();
  assert.throws(() => f.runtime.beginEvaluationLifecycle('/private/tmp/qualification'), /worker writable/);
  f.files.set(`${f.directory}/lifecycle-abc.json`, '{');
  assert.throws(() => f.runtime.assertEvaluationLifecyclesClosed('/private/tmp/owned'), /unreadable/);
});

test('lifecycle marker: pending parent runner is valid while outer arm cleanup completes', () => {
  const f = markerFixture();
  f.files.set(`${f.directory}/runner.json`, JSON.stringify({ schemaVersion: 1, status: 'pending' }));
  const lifecycle = f.runtime.beginEvaluationLifecycle('/private/tmp/owned/worker');
  lifecycle.complete(); f.runtime.assertEvaluationLifecyclesClosed('/private/tmp/owned');
  f.files.set(`${f.directory}/runner.json`, JSON.stringify({ schemaVersion: 99, status: 'pending' }));
  assert.throws(() => f.runtime.assertEvaluationLifecyclesClosed('/private/tmp/owned'), /malformed/);
});

test('worker custody: oversized or forged shutdown proof never permits cleanup', async () => {
  const f = fixture(); const pending = run(f);
  const failure = assert.rejects(pending, error => error.evaluationCleanupUncertain === true);
  f.child.stdio[4].emit('data', Buffer.from(JSON.stringify({ token: 'wrong', closed: true }) + '\n'));
  f.child.close(); await failure;
});

test('materializer custody: pending marker precedes spawn and completes only after worker close proof', async () => {
  const f = markerFixture(); const workerRoot = '/private/tmp/owned/worker';
  const fixtureRoot = '/private/tmp/owned/fixture';
  const binary = '/private/tmp/owned/source/opencode';
  const config = JSON.stringify({ mcp: { safe: { type: 'local', command: ['true'] } } });
  let created = false;
  const fs = f.modules['node:fs'];
  fs.existsSync = path => path !== workerRoot || created;
  fs.lstatSync = path => ({ uid: 501, mode: path === f.directory ? 0o700 : path.endsWith('.json') || path.endsWith('.db') ?
    (f.files.has(path) ? 0o600 : 0o400) : 0o700, isSymbolicLink: () => false,
    isFile: () => path.endsWith('.json') || path.endsWith('.db') || path.endsWith('opencode'),
    isDirectory: () => !path.endsWith('.json') && !path.endsWith('.db') && !path.endsWith('opencode') });
  fs.mkdirSync = () => { created = true; };
  fs.chmodSync = () => {};
  fs.cpSync = () => {};
  fs.copyFileSync = () => {};
  fs.readFileSync = path => path.endsWith('opencode.json') ? config : f.files.get(path) ?? Buffer.from('private binary');
  const markerReaddir = fs.readdirSync;
  fs.readdirSync = path => path === f.directory ? markerReaddir() : [];
  fs.writeFileSync = (path, value) => { f.files.set(path, value); };
  f.modules['node:child_process'].spawn = () => {
    const markers = [...f.files].filter(([path]) => path.startsWith(f.directory));
    assert.equal(markers.length, 1); assert.equal(JSON.parse(markers[0][1]).status, 'pending');
    return f.child;
  };
  const runtime = loadSource('org_evaluation_runtime', f.vmOptions);
  const pending = runtime.materializeCandidateInSandboxAsync({
    worker: { candidateId: 'fixture', kind: 'refine-config', targetRef: 'agent_config:fixture',
      fixtureRoot, fixtureDb: `${fixtureRoot}/rhythm.db`, fixtureConfig: `${fixtureRoot}/config`, workerRoot,
      enginePort: 62001, providerRelayUrl: 'http://127.0.0.1:62002/agent-org-proposals/evaluations/provider/fixture/v1' },
    request: { candidateId: 'fixture', kind: 'refine-config', targetRef: 'agent_config:fixture', baseline: true },
    engineBinary: binary, relayToken: 'synthetic',
  });
  const failure = pending.catch(error => error);
  await flush();
  const marker = [...f.files.keys()].find(path => path.startsWith(f.directory));
  assert.equal(JSON.parse(f.files.get(marker)).status, 'pending');
  const request = JSON.parse(f.child.stdin.writes[0]);
  f.child.stdout.emit('data', Buffer.from('RHYTHM_EVALUATION_RESULT:{"applied":false}\n'));
  f.child.stdio[4].emit('data', Buffer.from(JSON.stringify({ token: request.shutdownToken, closed: true }) + '\n'));
  f.child.close(); const result = await failure;
  assert.equal(result.applied, false); assert.equal(JSON.parse(f.files.get(marker)).status, 'complete');
});
