import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Read-only source extraction with inert cleanup boundaries. This regression is
// staged AFTER the create-agent appendix exists but BEFORE its V2 cleanup fix.
// Never import the live test, authority, DB, runtime, engine or provider.
const ts = createRequire(import.meta.url)('typescript');
const sourcePath = new URL('./org_evaluation_managed_engine.live.test.ts', import.meta.url);

function loadCreateAgentCleanup({ primaryError, relayError, databaseError, evidenceError,
  lifecycleError, foreignRoot = false } = {}) {
  const source = ts.createSourceFile(sourcePath.pathname, readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'runCreateAgentPair');
  assert.ok(fn, 'Adopt the reviewed create-agent appendix before this logger regression');
  const outer = fn.body.statements.find(node => ts.isTryStatement(node) && node.finallyBlock);
  assert.ok(outer?.catchClause && outer.finallyBlock);
  const body = `async function actualCleanup() {
    const evaluationFailures: unknown[] = [];
    try { if (primaryError) throw primaryError; }
    ${outer.catchClause.getText(source)} finally ${outer.finallyBlock.getText(source)}
  }
  globalThis.run = actualCleanup;`;
  const calls = [], evidence = [];
  let present = true;
  const root = '/private/tmp/rhythm-create-agent-live-unit';
  const rootIdentity = { dev: 1, ino: 2 };
  const context = { assert, primaryError, root, rootIdentity,
    repository: { getBudgetAsync: async () => ({ settledTokens: 2, outstandingTokens: 0, hasUnknownUsage: false }) },
    authority: { revision: 'unit-revision' }, jobId: 'unit-job', agentTarget: 'agent_config:unit',
    passed: !primaryError, activeArm: 'variant', frozenSnapshot: '{}', frozenTask: '{}',
    expectedTaskFixtureHash: 'unit-hash', observedArms: [], sha256: () => 'unit-hash',
    cleanup: { relayClosed: false, databaseClosed: false, lifecyclesClosed: false, rootRemoved: false },
    console: { log(...args) { calls.push('evidence'); if (evidenceError) throw evidenceError; evidence.push(args); } },
    relay: { async closeDedicatedListener() { calls.push('relay'); if (relayError) throw relayError; } },
    db: { close() { calls.push('database'); if (databaseError) throw databaseError; } },
    assertEvaluationLifecyclesClosed(path) {
      assert.equal(path, root); calls.push('lifecycle'); if (lifecycleError) throw lifecycleError;
    },
    lstatSync(path) { assert.equal(path, root); calls.push('identity');
      return { dev: 1, ino: foreignRoot ? 3 : 2, uid: 123,
        isDirectory: () => true, isSymbolicLink: () => false }; },
    realpathSync: path => path, process: { getuid: () => 123 },
    rmSync(path, options) {
      assert.equal(path, root); assert.equal(options.recursive, true); assert.equal(options.force, false);
      calls.push('remove'); present = false;
    },
  };
  vm.runInNewContext(ts.transpileModule(body, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, context, { timeout: 1000 });
  return { run: context.run, calls, evidence, present: () => present };
}

test('create-agent evidence failure retains root after all close and identity checks', async () => {
  const evidenceError = new Error('unit evidence write failure');
  const f = loadCreateAgentCleanup({ evidenceError });
  await assert.rejects(f.run(), error => Array.isArray(error.errors) && error.errors.includes(evidenceError));
  assert.deepEqual(f.calls, ['relay', 'database', 'lifecycle', 'identity', 'evidence']);
  assert.equal(f.present(), true);
});

test('create-agent preserves primary and both close failures when evidence also throws', async () => {
  const primaryError = new Error('unit evaluation failure'), relayError = new Error('unit relay failure');
  const databaseError = new Error('unit database failure'), evidenceError = new Error('unit evidence failure');
  const f = loadCreateAgentCleanup({ primaryError, relayError, databaseError, evidenceError });
  await assert.rejects(f.run(), error => {
    assert.ok(Array.isArray(error.errors)); assert.equal(error.errors.length, 4);
    for (const expected of [primaryError, relayError, databaseError, evidenceError]) assert.ok(error.errors.includes(expected));
    return true;
  });
  assert.deepEqual(f.calls, ['relay', 'database', 'evidence']); assert.equal(f.present(), true);
});

test('create-agent records pre-removal readiness before owned deletion', async () => {
  const f = loadCreateAgentCleanup(); await f.run();
  assert.deepEqual(f.calls, ['relay', 'database', 'lifecycle', 'identity', 'evidence', 'remove']);
  assert.equal(f.present(), false);
  const record = JSON.parse(f.evidence[0][1]);
  assert.equal(record.stage, 'before-owned-root-removal');
  assert.equal(record.rootRemovalReady, true);
  assert.equal(record.cleanup.rootRemoved, false, 'Pre-removal evidence cannot claim completed deletion');
});

for (const option of [{ foreignRoot: true }, { lifecycleError: new Error('unit lifecycle pending') }]) {
  test('create-agent uncertain custody never removes its root: ' + Object.keys(option)[0], async () => {
    const f = loadCreateAgentCleanup(option); await assert.rejects(f.run());
    assert.equal(f.present(), true); assert.ok(!f.calls.includes('remove'));
  });
}
