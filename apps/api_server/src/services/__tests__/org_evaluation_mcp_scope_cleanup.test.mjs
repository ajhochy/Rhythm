import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Execute only the actual MCP pair catch/finally, with inert boundaries. The
// live module, authority, provider, database driver and runtime are never imported.
// No real root, file deletion, subprocess, listener or credential is available.
const ts = createRequire(import.meta.url)('typescript');
const sourcePath = new URL('./org_evaluation_managed_engine.live.test.ts', import.meta.url);

function loadMcpScopeCleanup({ initialError, relayError, databaseError, evidenceError,
  lifecycleError, relayWait, foreignRoot = false } = {}) {
  const source = ts.createSourceFile(sourcePath.pathname, readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'runMcpScopePair');
  assert.ok(fn, 'The actual MCP pair must exist before the cleanup regression');
  const outer = fn.body.statements.find(node => ts.isTryStatement(node) && node.finallyBlock);
  assert.ok(outer?.catchClause && outer.finallyBlock);
  const body = `async function actualCleanup() {
    let primaryError: unknown;
    const evaluationFailures: unknown[] = [];
    try { if (initialError) throw initialError; }
    ${outer.catchClause.getText(source)} finally ${outer.finallyBlock.getText(source)}
  }
  globalThis.run = actualCleanup;`;
  const calls = [], evidence = [];
  let present = true;
  const root = '/private/tmp/rhythm-mcp-scope-live-unit';
  const context = { assert, initialError, root, rootIdentity: { dev: 1, ino: 2 },
    repository: { getBudgetAsync: async () => ({ settledTokens: 2, outstandingTokens: 0, hasUnknownUsage: false }) },
    authority: { revision: 'unit-revision' }, kind: 'broaden-scope', jobId: 'unit-job', scopeTarget: 'agent_config:unit',
    passed: !initialError, activeArm: 'variant', frozenSnapshot: '{}', frozenTask: '{}',
    expectedTaskFixtureHash: 'unit-hash', observedArms: [], sha256: () => 'unit-hash',
    cleanup: { relayClosed: false, databaseClosed: false, lifecyclesClosed: false, rootRemoved: false },
    console: { log(...args) { calls.push('evidence'); if (evidenceError) throw evidenceError; evidence.push(args); } },
    relay: { async closeDedicatedListener() {
      calls.push('relay-start'); if (relayWait) await relayWait;
      if (relayError) throw relayError; calls.push('relay-closed');
    } },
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

test('MCP evidence failure retains root after exact closure and identity checks', async () => {
  const evidenceError = new Error('unit evidence write failure');
  const f = loadMcpScopeCleanup({ evidenceError });
  await assert.rejects(f.run(), error => Array.isArray(error.errors) && error.errors.includes(evidenceError));
  assert.deepEqual(f.calls, ['relay-start', 'relay-closed', 'database', 'lifecycle', 'identity', 'evidence']);
  assert.equal(f.present(), true);
});

test('MCP preserves primary, both close failures and evidence failure together', async () => {
  const initialError = new Error('unit evaluation failure'), relayError = new Error('unit relay failure');
  const databaseError = new Error('unit database failure'), evidenceError = new Error('unit evidence failure');
  const f = loadMcpScopeCleanup({ initialError, relayError, databaseError, evidenceError });
  await assert.rejects(f.run(), error => {
    assert.ok(Array.isArray(error.errors)); assert.equal(error.errors.length, 4);
    for (const expected of [initialError, relayError, databaseError, evidenceError]) assert.ok(error.errors.includes(expected));
    return true;
  });
  assert.deepEqual(f.calls, ['relay-start', 'database', 'evidence']); assert.equal(f.present(), true);
});

test('MCP success records truthful pre-removal evidence before owned deletion', async () => {
  const f = loadMcpScopeCleanup(); await f.run();
  assert.deepEqual(f.calls, ['relay-start', 'relay-closed', 'database', 'lifecycle', 'identity', 'evidence', 'remove']);
  assert.equal(f.present(), false);
  const record = JSON.parse(f.evidence[0][1]);
  assert.equal(record.stage, 'before-owned-root-removal');
  assert.equal(record.rootRemovalReady, true); assert.equal(record.behaviorPassed, true);
  assert.equal(record.cleanup.rootRemoved, false);
});

test('MCP relay failure still closes DB and retains the exact root', async () => {
  const f = loadMcpScopeCleanup({ relayError: new Error('unit relay failure') });
  await assert.rejects(f.run());
  assert.deepEqual(f.calls, ['relay-start', 'database', 'evidence']); assert.equal(f.present(), true);
});

test('MCP unresolved relay close cannot advance to database cleanup or deletion', async () => {
  let release;
  const relayWait = new Promise(resolve => { release = resolve; });
  const f = loadMcpScopeCleanup({ relayWait }); const operation = f.run();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(f.calls, ['relay-start']); assert.equal(f.present(), true);
  release(); await operation; assert.equal(f.present(), false);
});

test('MCP original evaluation error retains its identity after confirmed cleanup', async () => {
  const initialError = new Error('unit evaluation failure');
  const f = loadMcpScopeCleanup({ initialError });
  await assert.rejects(f.run(), error => error === initialError); assert.equal(f.present(), false);
});

for (const option of [{ foreignRoot: true }, { lifecycleError: new Error('unit lifecycle pending') },
  { databaseError: new Error('unit database close failure') }]) {
  test('MCP uncertain custody never removes its root: ' + Object.keys(option)[0], async () => {
    const f = loadMcpScopeCleanup(option); await assert.rejects(f.run());
    assert.equal(f.present(), true); assert.ok(!f.calls.includes('remove'));
  });
}
