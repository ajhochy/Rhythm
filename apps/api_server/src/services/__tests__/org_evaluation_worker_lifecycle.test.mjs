import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, fakeProcess, flush, loadSource } from './org_evaluation_lifecycle_harness.mjs';

const model = { providerID: 'anthropic', modelID: 'claude-fixture' };
function fixture({ databaseCloseError = false } = {}) {
  const process = fakeProcess();
  process.env = { RHYTHM_EVALUATION_WORKER: '1', DB_CLIENT: 'sqlite',
    DB_PATH: '/private/tmp/worker/rhythm.db', HOME: '/private/tmp/worker/home' };
  const initialized = deferred(), closed = deferred();
  let disposals = 0, dbClosed = 0;
  const modules = {
    'node:fs': { existsSync: value => value.endsWith('.db'), lstatSync: () => ({ isSymbolicLink: () => false }) },
    'better-sqlite3': class { prepare() { return { get() {}, all() { return []; } }; }
      close() { dbClosed++; if (databaseCloseError) throw Error('database close failed'); } },
    '../database/db': { setDb() {} },
    './agent_runner': { resolveRunModel: () => model },
    './opencode_client_service': { OpencodeClientService: class {
      initialize() { return initialized.promise; }
      dispose() { throw Error('Unawaited disposal forbidden'); }
      disposeEvaluationAsync() { disposals++; return closed.promise; }
    } },
  };
  const worker = loadSource('org_evaluation_worker', { modules, process });
  const request = { candidateId: 'candidate', kind: 'refine-config', targetRef: 'agent_config:fixture',
    changeJson: '{}', baseline: true, dbPath: process.env.DB_PATH, workerRoot: '/private/tmp/worker',
    workspacePath: '/private/tmp/worker/workspace', bootstrapEngine: true, executionModel: model,
    proposal: { title: 'fixture', rationale: 'fixture', securityNote: null } };
  return { worker, request, initialized, closed, counts: () => ({ disposals, dbClosed }) };
}

test('worker lifecycle: bootstrap receipt and DB cleanup await engine close', async () => {
  // Regression: synchronous dispose let the worker exit and parent scrub while its engine remained alive.
  const f = fixture(); let settled = false;
  const pending = f.worker.materializeOrgEvaluationCandidateAsync(f.request).finally(() => { settled = true; });
  const observed = pending.catch(error => error);
  f.initialized.resolve(); await flush();
  assert.equal(settled, false); assert.deepEqual(f.counts(), { disposals: 1, dbClosed: 0 });
  f.closed.resolve(); const result = await observed; assert.equal(result.applied, false); assert.equal(f.counts().dbClosed, 1);
});

test('worker lifecycle: abort during initialization disposes once and refuses a late success', async () => {
  const f = fixture(); const abort = new AbortController();
  const pending = f.worker.materializeOrgEvaluationCandidateAsync(f.request, abort.signal);
  const failure = assert.rejects(pending, /interrupted/);
  await flush(); abort.abort(); await flush(); assert.equal(f.counts().disposals, 1);
  f.initialized.resolve(); await flush(); f.closed.resolve(); await failure;
  assert.equal(f.counts().disposals, 1);
});

test('worker lifecycle: uncertain disposal propagates retention instead of a receipt', async () => {
  const f = fixture(); const pending = f.worker.materializeOrgEvaluationCandidateAsync(f.request);
  const failure = assert.rejects(pending, error => error.evaluationCleanupUncertain === true);
  f.initialized.resolve(); await flush(); f.closed.reject(Error('engine close unconfirmed')); await failure;
});

test('worker lifecycle: database finalizer failure cannot mask uncertain engine shutdown', async () => {
  const f = fixture({ databaseCloseError: true });
  const pending = f.worker.materializeOrgEvaluationCandidateAsync(f.request);
  const failure = assert.rejects(pending, error => error.evaluationCleanupUncertain === true);
  f.initialized.resolve(); await flush(); f.closed.reject(Error('engine close unconfirmed')); await failure;
});

test('worker lifecycle: already aborted invocation never initializes an engine', async () => {
  const f = fixture(); const abort = new AbortController(); abort.abort();
  await assert.rejects(f.worker.materializeOrgEvaluationCandidateAsync(f.request, abort.signal), /interrupted/);
  assert.deepEqual(f.counts(), { disposals: 0, dbClosed: 0 });
});

function entryFixture() {
  const process = fakeProcess(); process.env.RHYTHM_EVALUATION_WORKER = '1';
  const operation = deferred(); const output = [], acknowledgements = [], errors = [];
  let signal;
  process.stdout.write = value => output.push(value);
  process.stderr.write = value => errors.push(value);
  loadSource('org_evaluation_worker_entry', { process, modules: {
    'node:fs': { readFileSync: () => Buffer.from(JSON.stringify({ mode: 'execute', shutdownToken: 'b'.repeat(64) })),
      writeSync: (fd, bytes) => acknowledgements.push({ fd, value: JSON.parse(bytes) }) },
    './org_evaluation_worker': { executeOrgEvaluationTaskAsync: (_request, inputSignal) => {
      signal = inputSignal; return operation.promise;
    } },
  } });
  return { process, operation, output, acknowledgements, errors, signal: () => signal };
}

test('worker entry: engine uncertainty never acknowledges cleanup or emits result', async () => {
  const f = entryFixture();
  f.operation.reject(Object.assign(Error('close unconfirmed'), { evaluationCleanupUncertain: true }));
  await flush(); assert.equal(f.output.length, 0); assert.equal(f.acknowledgements.length, 0);
  assert.equal(f.process.exitCode, 1);
});

test('worker entry: interruption reaches pending work and late success is refused', async () => {
  const f = entryFixture(); f.process.emit('SIGTERM');
  assert.equal(f.signal().aborted, true); f.operation.resolve({ result: 'late' });
  await flush(); assert.equal(f.output.length, 0); assert.equal(f.process.exitCode, 1);
  assert.equal(f.acknowledgements[0].fd, 4);
  assert.equal(f.acknowledgements[0].value.closed, true);
  assert.equal(f.process.listenerCount('SIGTERM'), 0);
});

test('worker entry: completed work emits result and parent-only cleanup acknowledgement', async () => {
  const f = entryFixture(); assert.equal(f.acknowledgements.length, 0);
  f.operation.resolve({ result: 'complete' }); await flush();
  assert.match(f.output[0], /RHYTHM_EVALUATION_RESULT:/);
  assert.deepEqual(f.acknowledgements, [{ fd: 4, value: { token: 'b'.repeat(64), closed: true } }]);
});
