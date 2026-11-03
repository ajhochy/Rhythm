import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeChild, fakeProcess, flush, loadSource } from './org_evaluation_lifecycle_harness.mjs';

function fixture({ evaluation = true, daemonFailure = false } = {}) {
  const process = fakeProcess();
  if (evaluation) Object.assign(process.env, { RHYTHM_EVALUATION_LIFECYCLE_DIR: '/private/tmp/loan/logs/evaluation-processes',
    RHYTHM_EVALUATION_DOCKER_WORKER_ROOT: '/private/tmp/worker' });
  const child = fakeChild(); const events = [], timers = new Map(); let next = 0;
  child.stdin.on = () => {};
  const module = loadSource('managed_tool_execution', { process, timers: {
    setTimeout(fn, delay) { const id = ++next; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  }, modules: {
    'node:fs': { mkdtempSync: () => '/private/tmp/worker/tmp/invoke', copyFileSync() {},
      readFileSync: () => Buffer.from('archive'), chmodSync() {}, rmSync: () => events.push('remove-scratch') },
    'node:os': { tmpdir: () => '/private/tmp/worker/tmp' },
    'node:child_process': { spawn: (_file, args) => { events.push('spawn');
      if (evaluation) assert.ok(args.includes('--fixture-custody')); return child; },
      spawnSync: () => { events.push('legacy-docker-cleanup'); return { status: 0 }; } },
    './tool_install_artifact': { validateImmutableLocalTarballBytes: () => true },
    './tool_install_safety': { isSafeToolName: () => true },
    './tool_sandbox_vetter': { beginEvaluationDockerCustody: input => {
      events.push('pending'); assert.equal(input.workerRoot, '/private/tmp/worker');
      return { dockerArgs: ['--fixture-custody'], close() {
        events.push('verify-daemon');
        if (daemonFailure) throw Object.assign(Error('daemon unconfirmed'), { evaluationCleanupUncertain: true });
      } };
    } },
  } });
  return { module, process, child, events, timers,
    fire(delay) { for (const [id, timer] of timers) if (timer.delay === delay) { timers.delete(id); timer.fn(); break; } } };
}
const tool = { toolName: 'fixture-tool', artifactDigest: 'a'.repeat(64), artifactPath: '/private/tmp/worker/source.tgz' };
const run = f => f.module.invokeManagedToolDockerAsync(tool, { argv: ['--version'], stdin: '' });
const output = child => child.stdout.emit('data', Buffer.from('{"denied":true,"output":"fixture","stderr":""}'));

test('managed invocation: qualification requires CLI close and exact daemon proof before scratch removal', async () => {
  const f = fixture(); const pending = run(f); const observed = pending.catch(error => error);
  assert.deepEqual(f.events, ['pending', 'spawn']); output(f.child); await flush();
  assert.deepEqual(f.events, ['pending', 'spawn']); f.child.close();
  assert.equal((await observed).output, 'fixture');
  assert.deepEqual(f.events, ['pending', 'spawn', 'verify-daemon', 'remove-scratch']);
});

test('managed invocation: uncertain daemon cleanup retains scratch and propagates uncertainty', async () => {
  const f = fixture({ daemonFailure: true }); const pending = run(f);
  const failure = assert.rejects(pending, error => error.evaluationCleanupUncertain === true);
  output(f.child); f.child.close(); await failure; assert.ok(!f.events.includes('remove-scratch'));
});

test('managed invocation: interrupt forwards once and uncertain CLI close never completes custody', async () => {
  const f = fixture(); const pending = run(f);
  const failure = assert.rejects(pending, error => error.evaluationCleanupUncertain === true);
  f.process.emit('SIGINT'); f.process.emit('SIGTERM');
  assert.deepEqual(f.child.signals, ['SIGINT']); f.fire(10_000); await failure;
  assert.ok(!f.events.includes('verify-daemon')); assert.ok(!f.events.includes('remove-scratch'));
});

test('managed invocation: ordinary execution preserves existing cleanup without evaluation custody', async () => {
  const f = fixture({ evaluation: false }); const pending = run(f); output(f.child); f.child.close();
  assert.equal((await pending).output, 'fixture');
  assert.deepEqual(f.events, ['spawn', 'legacy-docker-cleanup', 'legacy-docker-cleanup', 'remove-scratch']);
});
