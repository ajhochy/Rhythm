import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Source-only sealed test. Read the live test as text, extract its actual outer
// catch/finally, and evaluate with inert boundaries. Do not import the live test,
// packaged authority, DB driver or runtime. No model, child, file deletion or port.
const ts = createRequire(import.meta.url)('typescript');
const sourcePath = new URL('./org_evaluation_managed_engine.live.test.ts', import.meta.url);

function loadCleanupHarness({ relayError, databaseError, lifecycleError, primaryError,
  relayWait, foreignRoot = false, evidenceError, cleanupEvidenceError } = {}) {
  const source = ts.createSourceFile(sourcePath.pathname, readFileSync(sourcePath, 'utf8'),
    ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'runSkillPair');
  assert.ok(fn, 'Actual runSkillPair missing');
  const outer = fn.body.statements.find(node => ts.isTryStatement(node) && node.finallyBlock);
  assert.ok(outer?.finallyBlock, 'Actual cleanup boundary missing');
  const body = `async function executeActualCleanup() {
    const evaluationFailures: unknown[] = [];
    try { if (primaryError) throw primaryError; }
    ${outer.catchClause?.getText(source) ?? ''}
    finally ${outer.finallyBlock.getText(source)}
  }
  globalThis.run = executeActualCleanup;`;
  const calls = []; const evidence = []; let rootPresent = true;
  const root = '/private/tmp/rhythm-refine-skill-live-unit';
  const context = { assert, primaryError, root, rootPrefix: '/private/tmp/rhythm-refine-skill-live-',
    repository: { getBudgetAsync: async () => ({ settledTokens: 1, outstandingTokens: 0, hasUnknownUsage: false }) },
    authority: { revision: 'unit-revision' }, jobId: 'unit-job', skillTarget: 'skill:unit',
    passed: !primaryError, activeArm: 'variant', frozenSnapshot: '{}', observedArms: [],
    // These inert values allow the same test after the independent workflow v2
    // and expected/actual task-hash addendum have been composed.
    kind: 'refine-skill', task: { key: 'unit-task' }, frozenTask: '{}', expectedTaskFixtureHash: 'unit-hash',
    sha256: () => 'unit-hash', console: { log: (...args) => {
      if (args[0] === 'skill-pair cleanup evidence' && cleanupEvidenceError) throw cleanupEvidenceError;
      if (args[0] !== 'skill-pair cleanup evidence' && evidenceError) throw evidenceError;
      evidence.push(args);
    } },
    relay: { async closeDedicatedListener() {
      calls.push('relay-start'); if (relayWait) await relayWait;
      if (relayError) throw relayError; calls.push('relay-closed');
    } },
    db: { close() { calls.push('db-close'); if (databaseError) throw databaseError; } },
    existsSync: path => { assert.equal(path, root); return rootPresent; },
    lstatSync: path => { assert.equal(path, root); calls.push('root-stat');
      return { isDirectory: () => true, isSymbolicLink: () => foreignRoot, uid: 123 }; },
    realpathSync: path => { assert.equal(path, root); return root; },
    process: { getuid: () => 123 },
    assertEvaluationLifecyclesClosed(path) {
      assert.equal(path, root); calls.push('lifecycle'); if (lifecycleError) throw lifecycleError;
    },
    rmSync(path, options) {
      assert.equal(path, root); assert.equal(options.recursive, true); assert.equal(options.force, false);
      assert.ok(calls.includes('relay-closed') && calls.includes('db-close') && calls.includes('lifecycle'));
      calls.push('remove'); rootPresent = false;
    },
  };
  vm.runInNewContext(ts.transpileModule(body, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, context, { timeout: 1000 });
  return { run: context.run, calls, evidence, rootPresent: () => rootPresent };
}

test('relay close failure always closes DB and retains the exact root', async () => {
  const relayError = new Error('unit relay close failure');
  const fixture = loadCleanupHarness({ relayError });
  await assert.rejects(fixture.run());
  assert.deepEqual(fixture.calls, ['relay-start', 'db-close']);
  assert.equal(fixture.rootPresent(), true);
  const cleanup = fixture.evidence.find(row => row[0] === 'skill-pair cleanup evidence');
  assert.ok(cleanup); assert.equal(JSON.parse(cleanup[1]).cleanupFailed, true);
});

test('an unresolved close cannot delete or advance to DB cleanup', async () => {
  let release;
  const relayWait = new Promise(resolve => { release = resolve; });
  const fixture = loadCleanupHarness({ relayWait });
  const operation = fixture.run();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(fixture.calls, ['relay-start']);
  assert.equal(fixture.rootPresent(), true);
  release(); await operation;
  assert.equal(fixture.rootPresent(), false);
});

test('success checks closure and owned root before exact deletion', async () => {
  const fixture = loadCleanupHarness(); await fixture.run();
  assert.deepEqual(fixture.calls, ['relay-start', 'relay-closed', 'db-close', 'root-stat', 'lifecycle', 'remove']);
  assert.equal(fixture.rootPresent(), false);
});

test('pending engine lifecycle retains root after relay and DB close', async () => {
  const fixture = loadCleanupHarness({ lifecycleError: new Error('unit pending lifecycle') });
  await assert.rejects(fixture.run());
  assert.ok(fixture.calls.includes('lifecycle')); assert.ok(!fixture.calls.includes('remove'));
  assert.equal(fixture.rootPresent(), true);
});

test('database close uncertainty retains root and never reaches lifecycle/delete', async () => {
  const fixture = loadCleanupHarness({ databaseError: new Error('unit DB close failure') });
  await assert.rejects(fixture.run());
  assert.deepEqual(fixture.calls, ['relay-start', 'relay-closed', 'db-close']);
  assert.equal(fixture.rootPresent(), true);
});

test('foreign or symlink root is retained', async () => {
  const fixture = loadCleanupHarness({ foreignRoot: true });
  await assert.rejects(fixture.run()); assert.equal(fixture.rootPresent(), true);
  assert.ok(!fixture.calls.includes('remove'));
});

test('primary error is preserved alongside both cleanup errors', async () => {
  const primaryError = new Error('unit evaluation failure');
  const relayError = new Error('unit relay failure');
  const databaseError = new Error('unit database failure');
  const fixture = loadCleanupHarness({ primaryError, relayError, databaseError });
  await assert.rejects(fixture.run(), error => {
    assert.ok(Array.isArray(error.errors));
    assert.equal(error.errors.length, 3);
    assert.equal(error.errors[0], primaryError);
    assert.equal(error.errors[1], relayError);
    assert.equal(error.errors[2], databaseError);
    return true;
  });
  assert.equal(fixture.rootPresent(), true);
});

test('an ordinary evaluation failure retains its identity after confirmed cleanup', async () => {
  const primaryError = new Error('unit evaluation failure');
  const fixture = loadCleanupHarness({ primaryError });
  await assert.rejects(fixture.run(), error => error === primaryError);
  assert.equal(fixture.rootPresent(), false);
});


test('arm evidence failure still closes relay and DB and retains the exact root', async () => {
  const evidenceError = new Error('unit arm evidence write failure');
  const fixture = loadCleanupHarness({ evidenceError });
  await assert.rejects(fixture.run(), error => {
    assert.ok(Array.isArray(error.errors)); assert.ok(error.errors.includes(evidenceError)); return true;
  });
  assert.deepEqual(fixture.calls, ['relay-start', 'relay-closed', 'db-close']);
  assert.equal(fixture.rootPresent(), true);
});

test('cleanup evidence failure prevents deletion after successful ownership and close checks', async () => {
  const cleanupEvidenceError = new Error('unit cleanup evidence write failure');
  const fixture = loadCleanupHarness({ cleanupEvidenceError });
  await assert.rejects(fixture.run(), error => {
    assert.ok(Array.isArray(error.errors)); assert.ok(error.errors.includes(cleanupEvidenceError)); return true;
  });
  assert.deepEqual(fixture.calls, ['relay-start', 'relay-closed', 'db-close', 'root-stat', 'lifecycle']);
  assert.equal(fixture.rootPresent(), true);
});

test('primary, close and evidence failures all remain identifiable without deletion', async () => {
  const primaryError = new Error('unit original failure');
  const relayError = new Error('unit relay failure');
  const databaseError = new Error('unit database failure');
  const evidenceError = new Error('unit arm evidence failure');
  const cleanupEvidenceError = new Error('unit final evidence failure');
  const fixture = loadCleanupHarness({ primaryError, relayError, databaseError, evidenceError, cleanupEvidenceError });
  await assert.rejects(fixture.run(), error => {
    assert.ok(Array.isArray(error.errors));
    for (const expected of [primaryError, relayError, databaseError, evidenceError, cleanupEvidenceError])
      assert.ok(error.errors.includes(expected));
    assert.equal(error.errors.length, 5); return true;
  });
  assert.deepEqual(fixture.calls, ['relay-start', 'db-close']);
  assert.equal(fixture.rootPresent(), true);
});
