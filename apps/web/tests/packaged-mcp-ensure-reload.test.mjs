import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Read/transpile the actual helper function only. Do not import Playwright,
// feature-test, fixture stores, Electron, or an application bootstrap.
const sourceUrl = new URL('./packaged/helpers/w2-memory-shared.ts', import.meta.url);
const ts = createRequire(sourceUrl)('typescript');
const source = ts.createSourceFile(sourceUrl.pathname, readFileSync(sourceUrl, 'utf8'), ts.ScriptTarget.Latest, true);
const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'w2EnsureRhythmMcp');
assert.ok(fn, 'Actual w2EnsureRhythmMcp function is required');
const code = ts.transpileModule(fn.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const API = 'http://127.0.0.1:4098';
const route = '/opencode/mcp/rhythm/ensure';
const token = 'sealed-owner';

function fixture({ status = 200, owner = token, body = { registered: true },
  bodyError, noFreshResponse = false, extraCommit = false, reloadError } = {}) {
  const events = [];
  const handlers = new Map();
  const waiters = [];
  const mainFrame = {};
  const foreignFrame = {};
  let oldBodyGone = false;
  const request = ({ origin = API, method = 'POST', frame = mainFrame, pathname = route } = {}) => ({
    url: () => origin + pathname, method: () => method, frame: () => frame,
    headers: () => ({ authorization: `Bearer ${owner}` }),
  });
  const oldRequest = request();
  const freshRequest = request();
  const response = (req, label, responseStatus = status) => ({
    request: () => req, url: req.url, status: () => responseStatus, label,
    async json() {
      events.push('body:' + label);
      if (label === 'old' && oldBodyGone) throw new Error('Old document response body was released by navigation');
      if (bodyError) throw bodyError;
      return body;
    },
  });
  const emit = (kind, value) => {
    for (const callback of handlers.get(kind) ?? []) callback(value);
  };
  const emitResponse = value => {
    for (const waiter of waiters) if (!waiter.settled && waiter.predicate(value)) {
      waiter.settled = true; waiter.resolve(value);
    }
  };
  const page = {
    mainFrame: () => mainFrame,
    on(name, callback) { const callbacks = handlers.get(name) ?? new Set(); callbacks.add(callback); handlers.set(name, callbacks); },
    off(name, callback) { handlers.get(name)?.delete(callback); },
    async goto(url) { assert.equal(url, 'rhythm://app/index.html#/tools/agent-tools'); events.push('goto'); },
    waitForResponse(predicate, options) {
      assert.equal(options.timeout, 20_000);
      return new Promise((resolve, reject) => { waiters.push({ predicate, resolve, reject, settled: false }); });
    },
    async reload() {
      events.push('reload-start');
      // A request from the prior document can finish while reload is in flight.
      emit('request', oldRequest);
      emitResponse(response(oldRequest, 'old'));
      emit('framenavigated', foreignFrame);
      const beforeCommit = request(); emit('request', beforeCommit); emitResponse(response(beforeCommit, 'before-commit'));
      emit('framenavigated', mainFrame); oldBodyGone = true;
      if (reloadError) throw reloadError;
      // Neither a foreign origin/frame nor a different method/path may satisfy the observation.
      for (const options of [{ origin: 'https://foreign.invalid' }, { frame: foreignFrame },
        { method: 'GET' }, { pathname: '/opencode/mcp/unrelated/ensure' }]) {
        const unrelated = request(options); emit('request', unrelated); emitResponse(response(unrelated, 'unrelated'));
      }
      // The old request may also deliver a duplicate response after the new document commits.
      emitResponse(response(oldRequest, 'old'));
      if (!noFreshResponse) {
        emit('request', freshRequest); emitResponse(response(freshRequest, 'fresh'));
      }
      await Promise.resolve(); await Promise.resolve();
      if (extraCommit) emit('framenavigated', mainFrame);
      events.push('reload-complete');
      for (const waiter of waiters) if (!waiter.settled) {
        waiter.settled = true; waiter.reject(new Error('No matching new-document response'));
      }
    },
  };
  const expect = value => ({
    toBe(want) { assert.equal(value, want); },
    toMatchObject(want) { for (const [key, expected] of Object.entries(want)) assert.deepEqual(value?.[key], expected); },
  });
  const exports = {};
  vm.runInNewContext(code, { exports, URL, expect, API,
    // The old implementation can execute normally, so RED is a body/chronology
    // failure, not a missing import or invented export.
    responseFor: (subject, method, pathname) => {
      const pending = subject.waitForResponse(value => value.request().method() === method
        && new URL(value.url()).pathname === pathname, { timeout: 20_000 });
      void pending.catch(() => {}); return pending;
    },
    ObservedApi: { from(value) { events.push('api:' + value.label); return { observed: value.label }; } },
  }, { timeout: 1000 });
  return { run: () => exports.w2EnsureRhythmMcp(page, token), events,
    listeners: () => [...handlers.values()].reduce((sum, callbacks) => sum + callbacks.size, 0) };
}

test('actual helper ignores old responses and observes the new owned document registration', async () => {
  const h = fixture();
  assert.deepEqual(JSON.parse(JSON.stringify(await h.run())), { observed: 'fresh' });
  assert.deepEqual(h.events.filter(value => value.startsWith('body:')), ['body:fresh']);
  assert.ok(h.events.indexOf('body:fresh') < h.events.indexOf('reload-complete'));
  assert.equal(h.listeners(), 0);
});

test('old, pre-commit, foreign-frame, foreign-origin and wrong-route/method responses cannot replace a fresh response', async () => {
  const h = fixture({ noFreshResponse: true });
  await assert.rejects(h.run(), /No matching new-document response/);
  assert.ok(!h.events.some(value => value.startsWith('body:') || value.startsWith('api:')));
  assert.equal(h.listeners(), 0);
});

for (const [label, options] of [['status', { status: 503 }], ['owner', { owner: 'another-owner' }],
  ['registered body', { body: { registered: false } }]]) {
  test(`new response still rejects incorrect ${label}`, async () => {
    const h = fixture(options);
    await assert.rejects(h.run());
    assert.ok(!h.events.some(value => value.startsWith('api:')));
    assert.equal(h.listeners(), 0);
  });
}

test('body read failure is preserved without fallback', async () => {
  const failure = new Error('Sealed response parse failure');
  const h = fixture({ bodyError: failure });
  await assert.rejects(h.run(), error => error === failure);
  assert.equal(h.listeners(), 0);
});

test('another main-document commit refuses an otherwise valid captured response', async () => {
  const h = fixture({ extraCommit: true });
  await assert.rejects(h.run());
  assert.ok(!h.events.some(value => value.startsWith('api:')));
  assert.equal(h.listeners(), 0);
});

test('reload failure remains the real failure and removes observation listeners', async () => {
  const failure = new Error('Sealed navigation failure');
  const h = fixture({ reloadError: failure });
  await assert.rejects(h.run(), error => error === failure);
  assert.equal(h.listeners(), 0);
});
