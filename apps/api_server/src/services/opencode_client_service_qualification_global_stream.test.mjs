import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Sealed regression: execute the complete actual service in a VM. No API
// bootstrap, env loader, credentials, database, child process or network import
// can execute. The only reads are this source and the installed TS compiler.
const sourceUrl = new URL('./opencode_client_service.ts', import.meta.url);
const { outputText, diagnostics } = ts.transpileModule(readFileSync(sourceUrl, 'utf8'), {
  fileName: sourceUrl.pathname,
  reportDiagnostics: true,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
assert.deepEqual(diagnostics, []);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function responseWithEvents(...ids) {
  return { ok: true, status: 200, body: (async function* () {
    // Deliberately place several frames in one chunk: a caller may bounce the
    // engine between iterator.next() calls while old bytes remain buffered.
    yield new TextEncoder().encode(ids.map(id => 'data: ' + JSON.stringify({
      directory: '/synthetic/project', payload: { id, type: 'session.updated', properties: {} },
    }) + '\n\n').join(''));
  })() };
}

function loadService(environment = { RHYTHM_QUALIFICATION_SANDBOX: '1' }, fetchImpl) {
  const requests = [];
  const errors = [];
  const warnings = [];
  const logger = Object.freeze({ info() {}, debug() {},
    warn: (...args) => warnings.push(args), error: (...args) => errors.push(args) });
  const mocks = new Map([
    ['../config/env', { env: Object.freeze({}) }],
    ['../utils/logger', { logger }],
    ['../repositories/model_provenance_repository', { ModelProvenanceRepository: class {} }],
    ['./opencode_auth_store', { OpencodeAuthStore: class {} }],
    ['node:crypto', { randomBytes: size => Buffer.alloc(size) }],
  ]);
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, AbortController, TextDecoder,
    process: Object.freeze({ env: Object.freeze({ ...environment }), argv: Object.freeze([]) }),
    require(specifier) {
      if (mocks.has(specifier)) return mocks.get(specifier);
      return new Proxy({}, { get(_target, property) {
        throw new Error(`Unexpected dependency use: ${specifier}.${String(property)}`);
      } });
    },
    fetch(url, options) {
      const request = { url: String(url), options };
      requests.push(request);
      return fetchImpl ? fetchImpl(request) : Promise.resolve(responseWithEvents('current-event'));
    },
  });
  new vm.Script(outputText, { filename: sourceUrl.pathname }).runInContext(context);
  return { service: new module.exports.OpencodeClientService(), requests, errors, warnings };
}

for (const [label, environment] of [
  ['sandbox', { RHYTHM_QUALIFICATION_SANDBOX: '1' }],
  ['manifest', { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '/synthetic/manifest.json' }],
  ['empty manifest marker', { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '' }],
]) {
  for (const state of ['uninitialized', 'reloading', 'error', 'disposed', 'ready-without-binding']) {
    test(`${label}: ${state} cannot fetch or report an unbound SSE transport error`, async () => {
      // Bug: the bridge retried during an intentional auth bounce and attempted
      // the guarded URL before the new owned engine reached verified readiness.
      const { service, requests, errors } = loadService(environment);
      if (state === 'disposed') service.dispose();
      else if (state === 'ready-without-binding') { service.status = 'ready'; service.client = {}; }
      else service.status = state;
      assert.equal(await service.subscribeToGlobalEvents(), null);
      assert.deepEqual(requests, []);
      assert.deepEqual(errors, []);
    });
  }
}

test('assigned binding with delayed verification returns promptly without awaiting initialization', async () => {
  const { service, requests, errors } = loadService();
  const verification = deferred();
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  service._initializing = true;
  service._initPromise = verification.promise;
  // Binding assignment precedes verifier, auth restore and provider seed in
  // _initializeImpl. Status remains non-ready until those stages complete.
  assert.equal(service.hasOwnedEngine, false);
  assert.equal(await service.subscribeToGlobalEvents(), null);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
  verification.resolve();
  await verification.promise;
  service._initializing = false;
  service.status = 'ready';
  const subscription = await service.subscribeToGlobalEvents();
  assert.ok(subscription);
  assert.equal((await subscription.stream[Symbol.asyncIterator]().next()).value.id, 'current-event');
  subscription.abort();
  assert.equal(requests[0].options.signal.aborted, true);
});

for (const binding of ['spawned', 'attached']) {
  test(`ready ${binding} qualification binding streams from only its verified URL`, async () => {
    const { service, requests, errors } = loadService();
    service.status = 'ready';
    service.client = {};
    if (binding === 'spawned') service.server = { url: 'http://127.0.0.1:4097', close() {} };
    else service.attachedEngineUrl = 'http://127.0.0.1:4097';
    const subscription = await service.subscribeToGlobalEvents();
    assert.ok(subscription);
    const event = (await subscription.stream[Symbol.asyncIterator]().next()).value;
    assert.equal(event.id, 'current-event');
    assert.equal(event.__directory, '/synthetic/project');
    assert.deepEqual(requests.map(row => row.url), ['http://127.0.0.1:4097/global/event']);
    assert.deepEqual(errors, []);
    subscription.abort();
    assert.equal(requests[0].options.signal.aborted, true);
  });
}

test('auth bounce discards delayed old headers and later delivers the healthy new stream', async () => {
  const oldHeaders = deferred();
  let fetchCount = 0;
  const { service, requests, errors } = loadService(undefined, () => ++fetchCount === 1
    ? oldHeaders.promise : Promise.resolve(responseWithEvents('new-generation-event')));
  let oldClosed = 0;
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() { oldClosed += 1; } };
  const firstGeneration = service.catalogGeneration;
  const oldSubscribe = service.subscribeToGlobalEvents();
  const verification = deferred();
  // Exercise the real reloadCredentials/dispose methods. Only process-bearing
  // initialize is replaced by controlled binding/verification boundaries.
  service.initialize = async () => {
    service.client = {};
    service.server = { url: 'http://127.0.0.1:4097', close() {} };
    await verification.promise;
    service.status = 'ready';
  };
  const bounce = service.reloadCredentials();
  assert.equal(oldClosed, 1);
  assert.ok(service.catalogGeneration > firstGeneration);
  assert.equal(await service.subscribeToGlobalEvents(), null);
  assert.equal(requests.length, 1, 'no premature request during new verification');
  oldHeaders.resolve(responseWithEvents('obsolete-event'));
  assert.equal(await oldSubscribe, null);
  assert.equal(requests[0].options.signal.aborted, true);
  verification.resolve();
  await bounce;
  const fresh = await service.subscribeToGlobalEvents();
  assert.ok(fresh);
  assert.equal((await fresh.stream[Symbol.asyncIterator]().next()).value.id, 'new-generation-event');
  assert.equal(requests.length, 2);
  assert.deepEqual(errors, []);
  fresh.abort();
});

test('a rejected obsolete fetch is aborted without hiding a current-generation network failure', async () => {
  const headers = deferred();
  const { service, requests, errors } = loadService(undefined, () => headers.promise);
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  const pending = service.subscribeToGlobalEvents();
  service.dispose();
  headers.reject(new Error('obsolete fetch ended'));
  assert.equal(await pending, null);
  assert.equal(requests[0].options.signal.aborted, true);
  assert.deepEqual(errors, []);
  const current = loadService(undefined, async () => { throw new Error('current network failure'); });
  current.service.status = 'ready';
  current.service.client = {};
  current.service.server = { url: 'http://127.0.0.1:4097', close() {} };
  assert.equal(await current.service.subscribeToGlobalEvents(), null);
  assert.equal(current.errors.length, 1);
  assert.match(String(current.errors[0][1]), /current network failure/);
});

test('an old iterator cannot publish buffered SSE after disposal and same-port rebinding', async () => {
  const { service, requests } = loadService(undefined, async () => responseWithEvents('first', 'obsolete-second'));
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  const subscription = await service.subscribeToGlobalEvents();
  assert.ok(subscription);
  const iterator = subscription.stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.id, 'first');
  service.dispose();
  service._shuttingDown = false;
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  assert.equal((await iterator.next()).done, true);
  assert.equal(requests[0].options.signal.aborted, true);
});

test('disposal before iterator consumption aborts without reading its old body', async () => {
  let bodyReads = 0;
  const { service, requests } = loadService(undefined, async () => ({ ok: true, body: (async function* () {
    bodyReads += 1;
    yield new TextEncoder().encode('data: {"payload":{"id":"obsolete"}}\n\n');
  })() }));
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  const subscription = await service.subscribeToGlobalEvents();
  service.dispose();
  assert.equal((await subscription.stream[Symbol.asyncIterator]().next()).done, true);
  assert.equal(bodyReads, 0);
  assert.equal(requests[0].options.signal.aborted, true);
});

test('a chunk arriving after disposal cannot escape an already waiting iterator', async () => {
  const chunk = deferred();
  const { service, requests } = loadService(undefined, async () => ({ ok: true, body: (async function* () {
    yield await chunk.promise;
  })() }));
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  const subscription = await service.subscribeToGlobalEvents();
  const next = subscription.stream[Symbol.asyncIterator]().next();
  service.dispose();
  chunk.resolve(new TextEncoder().encode('data: {"payload":{"id":"obsolete"}}\n\n'));
  assert.equal((await next).done, true);
  assert.equal(requests[0].options.signal.aborted, true);
});

test('ready status cannot override shutdown or a changed owned handle', async () => {
  const headers = deferred();
  const { service, requests, errors } = loadService(undefined, () => headers.promise);
  service.status = 'ready';
  service.client = {};
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  service._shuttingDown = true;
  assert.equal(await service.subscribeToGlobalEvents(), null);
  assert.deepEqual(requests, []);
  service._shuttingDown = false;
  const pending = service.subscribeToGlobalEvents();
  // Even if another caller changed a handle without the usual dispose bump,
  // same URL and ready status are insufficient evidence for the prior stream.
  service.server = { url: 'http://127.0.0.1:4097', close() {} };
  headers.resolve(responseWithEvents('obsolete'));
  assert.equal(await pending, null);
  assert.equal(requests[0].options.signal.aborted, true);
  assert.deepEqual(errors, []);
});

for (const environment of [{}, { RHYTHM_QUALIFICATION_SANDBOX: '0' }]) {
  test(`ordinary global subscription preserves legacy transport (${JSON.stringify(environment)})`, async () => {
    const { service, requests, errors } = loadService(environment);
    const subscription = await service.subscribeToGlobalEvents();
    assert.ok(subscription);
    assert.equal((await subscription.stream[Symbol.asyncIterator]().next()).value.id, 'current-event');
    assert.deepEqual(requests.map(row => row.url), ['http://127.0.0.1:4096/global/event']);
    assert.deepEqual(errors, []);
    subscription.abort();
    assert.equal(requests[0].options.signal.aborted, true);
  });
}

// Explicit abort is independent of lifecycle replacement. These buffered bodies
// deliberately ignore the fetch signal: already decoded bytes cannot be recalled
// by Undici, so the actual service iterator must enforce cancellation itself.
for (const [label, environment] of [
  ['qualification', { RHYTHM_QUALIFICATION_SANDBOX: '1' }],
  ['ordinary', {}],
]) {
  test(label + ': explicit abort before consumption reads no body and yields no event', async () => {
    let bodyReads = 0;
    const { service, requests, errors } = loadService(environment, async () => ({
      ok: true, status: 200, body: (async function* () {
        bodyReads += 1;
        yield new TextEncoder().encode('data: {"payload":{"id":"cancelled"}}\n\n');
      })(),
    }));
    service.status = 'ready';
    service.client = {};
    service.server = { url: 'http://127.0.0.1:4097', close() {} };
    const subscription = await service.subscribeToGlobalEvents();
    assert.ok(subscription);
    subscription.abort();
    assert.equal(service.hasOwnedEngine, true, 'cancellation must not depend on replacing the binding');
    assert.equal(requests[0].options.signal.aborted, true);
    assert.equal((await subscription.stream[Symbol.asyncIterator]().next()).done, true);
    assert.equal(bodyReads, 0);
    assert.deepEqual(errors, []);
  });

  test(label + ': explicit abort between buffered frames suppresses the remaining event', async () => {
    const { service, requests, errors } = loadService(environment,
      async () => responseWithEvents('first', 'cancelled-second'));
    service.status = 'ready';
    service.client = {};
    service.server = { url: 'http://127.0.0.1:4097', close() {} };
    const subscription = await service.subscribeToGlobalEvents();
    assert.ok(subscription);
    const iterator = subscription.stream[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.id, 'first');
    subscription.abort();
    assert.equal(service.hasOwnedEngine, true, 'the same healthy binding remains active');
    assert.equal(requests[0].options.signal.aborted, true);
    assert.equal((await iterator.next()).done, true);
    assert.deepEqual(errors, []);
  });
}
