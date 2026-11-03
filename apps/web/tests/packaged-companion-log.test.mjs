import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// Runs from apps/web/tests after adoption, or from the qualification handoff before adoption.
const adjacent = new URL('./packaged/helpers/w4-companions-colony-state.ts', import.meta.url);
const sourceUrl = existsSync(adjacent) ? adjacent
  : new URL('../checkout/apps/web/tests/packaged/helpers/w4-companions-colony-state.ts', import.meta.url);
const requireCompiler = createRequire(sourceUrl);
const ts = requireCompiler('typescript');
const compiled = ts.transpileModule(readFileSync(sourceUrl, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function loadLogHelper(logPath, text = 'before\nafter\n') {
  const reads = [];
  const stats = [];
  const bytes = Buffer.from(text);
  const modules = {
    'node:crypto': { createHash() { throw new Error('Hashing is outside this sealed log test'); } },
    'node:fs': {
      readFileSync(file) {
        reads.push(file);
        assert.equal(file, logPath, 'read only the exact harness-owned log');
        return bytes;
      },
      statSync(file) {
        stats.push(file);
        assert.equal(file, logPath, 'stat only the exact harness-owned log');
        return { size: bytes.length };
      },
    },
    'node:os': { tmpdir: () => '/worker-private-tmp' },
    'node:path': { default: path },
    '../packaged-app': { PACKAGED_LOG_PATH: logPath },
  };
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, Buffer,
    require(specifier) {
      assert.ok(Object.hasOwn(modules, specifier), `Unexpected runtime import: ${specifier}`);
      return modules[specifier];
    },
  });
  vm.runInContext(compiled, context, { filename: fileURLToPath(sourceUrl), timeout: 1000 });
  return { helper: module.exports, reads, stats };
}

const fixtureLog = '/private/tmp/owned-fixture/logs/packaged-app.log';

test('companion log path uses the harness fixture path despite a distinct worker TMPDIR', () => {
  // Regression caught: provider setup read the obsolete worker tmpdir log and failed before dispatch.
  const { helper } = loadLogHelper(fixtureLog);
  assert.equal(helper.appLogPath(), fixtureLog);
});

test('companion log reads and offsets use the same harness-owned file', () => {
  const { helper, reads, stats } = loadLogHelper(fixtureLog);
  assert.equal(helper.appLogSince(7), 'after\n');
  assert.equal(helper.appLogOffset(), Buffer.byteLength('before\nafter\n'));
  assert.deepEqual(reads, [fixtureLog]);
  assert.deepEqual(stats, [fixtureLog]);
});

test('companion log truncation resets the byte offset within that owned file', () => {
  const { helper, reads } = loadLogHelper(fixtureLog, 'new log\n');
  assert.equal(helper.appLogSince(100), 'new log\n');
  assert.deepEqual(reads, [fixtureLog]);
});

test('ordinary launches retain the default log path supplied by the harness', () => {
  const ordinary = '/worker-private-tmp/rhythm-packaged-smoke.log';
  const { helper, reads, stats } = loadLogHelper(ordinary);
  assert.equal(helper.appLogPath(), ordinary);
  assert.equal(helper.appLogSince(7), 'after\n');
  assert.equal(helper.appLogOffset(), 13);
  assert.deepEqual(reads, [ordinary]);
  assert.deepEqual(stats, [ordinary]);
});
