import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the complete actual service, including its existing providerSnapshot
// deadline/race. All product imports and transport are sealed. No real timers,
// env loader, credentials, database, engine, child, listener or network runs.
const sourceUrl = new URL('./opencode_client_service.ts', import.meta.url);
const { outputText, diagnostics } = ts.transpileModule(readFileSync(sourceUrl, 'utf8'), {
  fileName: sourceUrl.pathname,
  reportDiagnostics: true,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
assert.deepEqual(diagnostics, []);

const blockedImports = new Set([
  './qualification_fixture_authority', './qualification_dispatch_counters',
  'os', 'path', 'fs', 'util', './mcp_auth_store', './sandbox_engine_attachment',
  '../errors/app_error', '../config/curated_mcp_servers', './gemini_project_config',
  './mcp_allowlist_expander', './gemini_tool_cap', './tool_surface_estimator',
  '../models/agent_session', './local_omlx_provider', '../security/trusted_mcp_call',
  '../database/db', '../repositories/agent_sessions_repository',
  '../contracts/coordinator_callback_marker', '../repositories/managed_workstream_context_repository',
  '../repositories/dayflow_receiving_context_repository', '../contracts/dayflow_provider_admission_contract',
]);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function drain() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function observe(promise) {
  const result = { status: 'pending' };
  promise.then(value => { result.status = 'fulfilled'; result.value = [...value]; },
    error => { result.status = 'rejected'; result.error = error; });
  return result;
}

const catalog = (...ids) => ({ data: { providers: ids.map(id => ({ id, models: {} })) } });

function loadService(providers, authIds = ['anthropic']) {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map();
  const requests = [];
  const warnings = [];
  const forbidden = [];
  const deny = name => {
    forbidden.push(name);
    throw new Error(`Unexpected sealed dependency: ${name}`);
  };
  const logger = { info() {}, debug() {}, error() {}, warn: (...args) => warnings.push(args) };
  const mocks = new Map([
    ['../config/env', { env: Object.freeze({}) }],
    ['../utils/logger', { logger }],
    ['../repositories/model_provenance_repository', { ModelProvenanceRepository: class {} }],
    ['./opencode_auth_store', { OpencodeAuthStore: class {
      listAuthedProviders() { return [...authIds]; }
    } }],
    ['node:crypto', { createHmac, randomBytes: size => Buffer.alloc(size, 7) }],
  ]);
  const module = { exports: {} };
  const context = vm.createContext({
    module, exports: module.exports, AbortController, URL,
    process: Object.freeze({ env: Object.freeze({}), argv: Object.freeze([]) }),
    require(specifier) {
      if (mocks.has(specifier)) return mocks.get(specifier);
      if (!blockedImports.has(specifier)) return deny(`import:${specifier}`);
      return new Proxy({}, { get(_target, key) { return deny(`${specifier}.${String(key)}`); } });
    },
    setTimeout(callback, milliseconds) {
      const id = ++nextTimer;
      timers.set(id, { at: now + milliseconds, callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    fetch() { return deny('fetch'); },
  });
  new vm.Script(outputText, { filename: sourceUrl.pathname }).runInContext(context);
  const service = new module.exports.OpencodeClientService();
  service.status = 'ready';
  service.client = { config: { providers(options) {
    requests.push(options);
    return providers(options);
  } } };
  return {
    service, requests, warnings, forbidden, timers,
    async advance(milliseconds) {
      now += milliseconds;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.callback(); }
      }
      await drain();
    },
    assertSealed() { assert.deepEqual(forbidden, [], 'no swallowed access to a forbidden dependency'); },
  };
}

test('C1: stalled discovery returns auth IDs at the existing 2500ms deadline', async () => {
  // Regression caught: managed-default catalog fallback repeated the stalled
  // provider read without a bound and blocked all later startup reconciliation.
  const h = loadService(() => new Promise(() => {}));
  const result = observe(h.service.listAuthedProviders());
  await h.advance(2499);
  assert.equal(result.status, 'pending');
  await h.advance(1);
  assert.equal(result.status, 'fulfilled', 'discovery must settle at its existing catalog deadline');
  assert.deepEqual(result.value, ['anthropic']);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].signal.aborted, true);
  assert.equal(h.timers.size, 0);
  h.assertSealed();
});

test('C2: transport ignoring abort cannot add late keyless providers', async () => {
  const pending = deferred();
  const h = loadService(() => pending.promise);
  const result = observe(h.service.listAuthedProviders());
  await h.advance(2500);
  assert.equal(result.status, 'fulfilled', 'the abort race must settle even when transport ignores signal');
  assert.deepEqual(result.value, ['anthropic']);
  pending.resolve(catalog('ollama'));
  await drain();
  assert.deepEqual(result.value, ['anthropic']);
  assert.equal(h.requests[0].signal.aborted, true);
  h.assertSealed();
});

for (const boundary of ['client', 'generation', 'readiness']) {
  test(`C${{ client: 3, generation: 4, readiness: 5 }[boundary]}: ${boundary} change rejects an obsolete discovery result`, async () => {
    const pending = deferred();
    const h = loadService(() => pending.promise);
    const result = observe(h.service.listAuthedProviders());
    if (boundary === 'client') h.service.client = { config: { providers() { throw new Error('must not query replacement'); } } };
    if (boundary === 'generation') h.service.lifecycleGeneration += 1;
    if (boundary === 'readiness') h.service.status = 'reloading';
    pending.resolve(catalog('ollama'));
    await drain();
    assert.equal(result.status, 'fulfilled');
    assert.deepEqual(result.value, ['anthropic'], 'stale keyless inventory is not current authority');
    assert.equal(h.requests.length, 1);
    assert.equal(h.timers.size, 0);
    h.assertSealed();
  });
}

test('C6: a later healthy read recovers after the timed-out discovery', async () => {
  let calls = 0;
  const h = loadService(() => ++calls === 1 ? new Promise(() => {}) : Promise.resolve(catalog('ollama')));
  const first = observe(h.service.listAuthedProviders());
  await h.advance(2500);
  assert.equal(first.status, 'fulfilled');
  assert.deepEqual(first.value, ['anthropic']);
  assert.deepEqual([...await h.service.listAuthedProviders()], ['anthropic', 'ollama']);
  assert.equal(calls, 2, 'failed reads must not poison later discovery');
  assert.equal(h.timers.size, 0);
  h.assertSealed();
});

test('C7: only live keyless IDs augment auth IDs; remote options never grant auth', async () => {
  const h = loadService(async () => ({ data: { providers: [
    { id: 'anthropic', models: {} }, { id: 'ollama', models: {} },
    { id: 'omlx', models: {} }, { id: 'opencode', models: {} },
    { id: 'openai', models: {}, source: 'env', options: { apiKey: 'synthetic-do-not-expose' } },
    { id: 'custom-remote', models: {}, options: { baseURL: 'https://example.invalid/v1' } },
  ] } }));
  const result = [...await h.service.listAuthedProviders()];
  assert.deepEqual(result, ['anthropic', 'ollama', 'omlx', 'opencode']);
  assert.equal(JSON.stringify([result, h.warnings]).includes('synthetic-do-not-expose'), false);
  h.assertSealed();
});

test('C8: absent client preserves auth-store IDs without transport', async () => {
  const h = loadService(() => { throw new Error('transport must not run'); }, ['openrouter', 'anthropic']);
  h.service.client = null;
  assert.deepEqual([...await h.service.listAuthedProviders()], ['openrouter', 'anthropic']);
  assert.equal(h.requests.length, 0);
  h.assertSealed();
});

test('C9: unready engine preserves auth-store IDs without transport', async () => {
  const h = loadService(() => { throw new Error('transport must not run'); });
  h.service.status = 'reloading';
  assert.deepEqual([...await h.service.listAuthedProviders()], ['anthropic']);
  assert.equal(h.requests.length, 0);
  h.assertSealed();
});

test('C10: rejected catalog keeps auth fallback and clears the deadline', async () => {
  const h = loadService(async () => { throw new Error('synthetic transport refusal'); });
  assert.deepEqual([...await h.service.listAuthedProviders()], ['anthropic']);
  assert.equal(h.warnings.length, 1);
  assert.equal(h.timers.size, 0);
  h.assertSealed();
});

test('C11: SDK error plus stale data cannot grant keyless connectivity', async () => {
  const h = loadService(async () => ({ ...catalog('ollama'), error: { code: 'synthetic-error' } }));
  assert.deepEqual([...await h.service.listAuthedProviders()], ['anthropic']);
  h.assertSealed();
});

test('C12: concurrent discovery and status share the bounded verified snapshot', async () => {
  const pending = deferred();
  const h = loadService(() => pending.promise);
  const snapshot = h.service.providerSnapshot();
  const first = h.service.listAuthedProviders();
  const second = h.service.listAuthedProviders();
  assert.equal(h.requests.length, 1, 'no second raw provider request bypasses snapshot coalescing');
  pending.resolve(catalog('ollama'));
  assert.deepEqual([...await first], ['anthropic', 'ollama']);
  assert.deepEqual([...await second], ['anthropic', 'ollama']);
  assert.equal((await snapshot).providers[0].id, 'ollama');
  assert.equal(h.timers.size, 0);
  h.assertSealed();
});
