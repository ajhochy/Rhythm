import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// This isolated test deliberately does not import the API bootstrap, env module,
// Vitest setup, database, credentials, or any native/process/network dependency.
// Transpile the complete real service without resolving its TypeScript imports.
const sourceUrl = new URL('./opencode_client_service.ts', import.meta.url);
const { outputText, diagnostics } = ts.transpileModule(readFileSync(sourceUrl, 'utf8'), {
  fileName: sourceUrl.pathname,
  reportDiagnostics: true,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
assert.deepEqual(diagnostics, [], 'the isolated service must transpile without errors');

function loadService(environment = {}, argv = []) {
  const requests = [];
  const inertLogger = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });
  const mocks = new Map([
    ['../config/env', { env: Object.freeze({}) }],
    ['../utils/logger', { logger: inertLogger }],
    ['../repositories/model_provenance_repository', { ModelProvenanceRepository: class {} }],
    ['./opencode_auth_store', { OpencodeAuthStore: class {} }],
    ['node:crypto', { randomBytes: (size) => Buffer.alloc(size) }],
  ]);
  const module = { exports: {} };
  const context = vm.createContext({
    module,
    exports: module.exports,
    process: Object.freeze({ env: Object.freeze({ ...environment }), argv: Object.freeze([...argv]) }),
    require(specifier) {
      if (mocks.has(specifier)) return mocks.get(specifier);
      // Imports are inert; any attempt to use an unreviewed dependency fails.
      return new Proxy({}, {
        get(_target, property) {
          throw new Error(`Unexpected dependency use: ${specifier}.${String(property)}`);
        },
      });
    },
    fetch: async (url) => {
      requests.push(String(url));
      return { ok: true, json: async () => ({ content: 'synthetic content' }) };
    },
  });
  new vm.Script(outputText, { filename: sourceUrl.pathname }).runInContext(context);
  return { service: new module.exports.OpencodeClientService(), requests };
}

const qualificationModes = [
  ['fixture manifest', { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '/synthetic/manifest.json' }],
  ['sandbox flag', { RHYTHM_QUALIFICATION_SANDBOX: '1' }],
];

for (const [label, environment] of qualificationModes) {
  for (const state of ['uninitialized', 'error', 'disposed']) {
    test(`qualification ${label} refuses file transport when ${state}`, async () => {
      // Bug: a failed/disposed qualification client fell back to the daily engine.
      const { service, requests } = loadService(environment);
      if (state === 'error') service.status = 'error';
      if (state === 'disposed') service.dispose();
      const outcome = await service.readFileContent('/synthetic/project', 'example.txt')
        .then((value) => ({ value }), (error) => ({ error }));
      assert.deepEqual(requests, [], 'unowned qualification transport must not issue any request');
      assert.match(outcome.error?.message ?? '', /engine transport has no verified binding/);
    });
  }

  for (const transport of ['spawned', 'attached']) {
    test(`qualification ${label} preserves its owned ${transport} engine URL`, async () => {
      const { service, requests } = loadService(environment);
      service.status = 'ready';
      service.client = {};
      if (transport === 'spawned') service.server = { url: 'http://127.0.0.1:4097' };
      else service.attachedEngineUrl = 'http://127.0.0.1:4097';
      const result = await service.readFileContent('/synthetic/project', 'example.txt');
      assert.equal(result.content, 'synthetic content');
      assert.deepEqual(requests, [
        'http://127.0.0.1:4097/file/content?directory=%2Fsynthetic%2Fproject&path=example.txt',
      ]);
    });
  }
}

test('an empty qualification manifest marker still refuses unowned transport', async () => {
  const { service, requests } = loadService({ RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '' });
  const outcome = await service.readFileContent('/synthetic/project', 'example.txt')
    .then((value) => ({ value }), (error) => ({ error }));
  assert.deepEqual(requests, []);
  assert.match(outcome.error?.message ?? '', /engine transport has no verified binding/);
});

for (const environment of [{}, { RHYTHM_QUALIFICATION_SANDBOX: '0' }]) {
  test(`ordinary mode preserves the legacy fallback (${JSON.stringify(environment)})`, async () => {
    // Explicit normal-launch control: this fake fetch cannot reach the live port.
    const { service, requests } = loadService(environment);
    const result = await service.readFileContent('/synthetic/project', 'example.txt');
    assert.equal(result.content, 'synthetic content');
    assert.deepEqual(requests, [
      'http://127.0.0.1:4096/file/content?directory=%2Fsynthetic%2Fproject&path=example.txt',
    ]);
  });
}

for (const [label, environment, argv] of [
  ['attach marker', { RHYTHM_SANDBOX_ATTACH_ENGINE_PID: '123' }, []],
  ['directory marker', { RHYTHM_SANDBOX_DIR: '/synthetic/sandbox' }, []],
  ['argument marker', {}, ['--rhythm-sandbox=/synthetic/sandbox']],
]) {
  test(`existing dev sandbox ${label} still refuses unowned transport`, async () => {
    const { service, requests } = loadService(environment, argv);
    await assert.rejects(service.readFileContent('/synthetic/project', 'example.txt'),
      /Sandbox engine transport has no verified binding/);
    assert.deepEqual(requests, []);
  });
}
