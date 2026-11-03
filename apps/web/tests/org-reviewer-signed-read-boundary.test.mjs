import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// Actual complete helper, sealed builtins. No listener, SQLite, runtime import, process or model is reachable.
const source = readFileSync(new URL('./packaged/helpers/org-reviewer-signed-read-boundary.mjs', import.meta.url), 'utf8');
const copy = value => JSON.parse(JSON.stringify(value));
const root = '/private/tmp/rhythm-ai-fixture-sealed-read';
const manifest = { fixtureRoot: root, dbPath: `${root}/rhythm.db`, syntheticActor: {} };
const stat = (directory, fields = {}) => ({ dev: 1, ino: directory ? 2 : 3, uid: 501, mode: directory ? 0o700 : 0o600,
  nlink: 1, isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false, ...fields });
const plans = [200, 200, 404, 403].map((status, index) => ({ status, callId: `call-${index}`,
  sdkSessionId: index === 3 ? 'sdk-impostor' : 'sdk-reviewer', agentName: index === 3 ? 'impostor' : 'org-reviewer',
  sourceId: ['A', 'B', 'C', 'A'][index] }));
const call = index => ({ trustedCall: { context: { sdkSessionId: plans[index].sdkSessionId, agentName: plans[index].agentName,
  toolCallId: plans[index].callId, turnId: `assistant-${index}` }, arguments: { sessionId: plans[index].sourceId }, proof: {
  version: 1, algorithm: 'Ed25519', keyId: 'real-key-shape', issuedAt: Date.now(), nonce: `nonce-${index}`,
  toolName: 'rhythm_read_org_review_session', argumentsHash: 'original-hash', signature: Buffer.alloc(64, 3).toString('base64url') } } });

async function load(overrides = {}) {
  const state = { fetches: [], closes: 0, opens: 0, dbOpens: 0, lstat: {}, aliases: {}, ...overrides };
  const context = vm.createContext({ Buffer, structuredClone, URL, Date, AbortSignal,
    process: { getuid: () => 501 }, setTimeout: () => 1, clearTimeout() {},
    fetch: async (url, options) => { state.fetches.push({ url, options, body: JSON.parse(options.body) });
      assert.equal(options.redirect, 'error'); assert.equal(url, 'http://127.0.0.1:4098/agent-org-proposals/reviewer/session');
      return state.respond?.(url, options) ?? new Response('{}', { status: 500 }); } });
  const modules = {
    'node:assert/strict': { default: Object.assign((...args) => assert(...args), assert, {
      deepEqual: (a, b) => assert.deepEqual(copy(a), copy(b)) }) },
    'node:crypto': { createHash }, 'node:path': { default: path },
    'node:http': { createServer: () => { throw new Error('No listener permitted in sealed test'); } },
    'node:fs': { constants: { O_RDONLY: 0, O_NOFOLLOW: 256 },
      lstatSync: file => state.lstat[file] ?? stat(file === root), realpathSync: file => state.aliases[file] ?? file,
      openSync: (file, flags) => { assert.equal(file, manifest.dbPath); assert.equal(flags, 256); state.opens++; return 90; },
      fstatSync: () => state.held ?? stat(false), closeSync: fd => { assert.equal(fd, 90); state.closes++; } },
  };
  const module = new vm.SourceTextModule(source, { context });
  await module.link(specifier => {
    const exports = modules[specifier]; assert.ok(exports, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exports), function() {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  const boundary = () => new module.namespace.SignedReviewerBoundary({ apiOrigin: 'http://127.0.0.1:4098', token: 'synthetic-test-token',
    plans: copy(plans), alteredSourceId: 'B', impostorSdkSessionId: 'sdk-impostor' });
  return { state, exports: module.namespace, boundary };
}

test('actual observer sends seven fresh mutations before original and replay; rehashed argument is a distinct negative', async () => {
  const input = call(0), original = JSON.stringify(input); let seenOriginal = 0;
  const { state, boundary } = await load({ respond: (_url, options) => {
    const same = options.body === original;
    const status = same && seenOriginal++ === 0 ? 200 : 401;
    return new Response(JSON.stringify(status === 200 ? { sessionId: 'A', messages: [] } : { error: { code: 'UNAUTHORIZED' } }), { status });
  } });
  const result = await boundary().handle('POST', '/agent-org-proposals/reviewer/session', 'Bearer synthetic-test-token', original);
  assert.equal(result.status, 200); assert.equal(state.fetches.length, 9);
  assert.ok(state.fetches.slice(0, 7).every(item => item.options.body !== original));
  assert.equal(state.fetches[7].options.body, original); assert.equal(state.fetches[8].options.body, original);
  assert.equal(state.fetches[5].body.trustedCall.arguments.sessionId, 'B');
  assert.equal(state.fetches[5].body.trustedCall.proof.argumentsHash, 'original-hash');
  assert.equal(state.fetches[6].body.trustedCall.proof.argumentsHash,
    createHash('sha256').update('{"sessionId":"B"}').digest('base64url'));
  assert.equal(state.fetches[6].body.trustedCall.proof.signature, input.trustedCall.proof.signature);
});

for (const [label, alter] of [
  ['foreign route', args => { args[1] = '/agent-org-proposals/reviewer'; }],
  ['absolute origin', args => { args[1] = 'http://127.0.0.1:4001/agent-org-proposals/reviewer/session'; }],
  ['wrong verb', args => { args[0] = 'GET'; }],
  ['foreign bearer', args => { args[2] = 'Bearer wrong'; }],
  ['wrong SDK session', args => { const body = JSON.parse(args[3]); body.trustedCall.context.sdkSessionId = 'foreign'; args[3] = JSON.stringify(body); }],
  ['wrong source', args => { const body = JSON.parse(args[3]); body.trustedCall.arguments.sessionId = 'C'; args[3] = JSON.stringify(body); }],
  ['oversized input', args => { args[3] = 'x'.repeat(65537); }],
]) test(`actual observer refuses ${label} without an upstream request`, async () => {
  const { state, boundary } = await load(); const args = ['POST', '/agent-org-proposals/reviewer/session', 'Bearer synthetic-test-token', JSON.stringify(call(0))];
  alter(args); await assert.rejects(boundary().handle(...args)); assert.equal(state.fetches.length, 0);
});

test('a falsely accepted mutation stops before untouched original', async () => {
  const { state, boundary } = await load({ respond: () => new Response('{}', { status: 200 }) });
  await assert.rejects(boundary().handle('POST', '/agent-org-proposals/reviewer/session', 'Bearer synthetic-test-token', JSON.stringify(call(0))));
  assert.equal(state.fetches.length, 1);
});
test('even a taint route is outside this first-party read observer and cannot be forwarded', async () => {
  const { state, boundary } = await load();
  await assert.rejects(boundary().handle('POST', '/agent-approvals/external-content/taint', undefined,
    JSON.stringify({ ...call(0), source: 'agent-session.list' })));
  assert.equal(state.fetches.length, 0);
});

test('full actual observer accepts four fixed reads; receipt contains no signature', async () => {
  const inputs = [0, 1, 2, 3].map(call), used = new Set();
  const { state, boundary } = await load({ respond: (url, options) => {
    const index = inputs.findIndex(value => JSON.stringify(value) === options.body);
    if (index < 0 || used.has(index)) return new Response('{"error":{"code":"UNAUTHORIZED"}}', { status: 401 });
    used.add(index); const status = plans[index].status;
    return new Response(JSON.stringify(status === 200 ? { sessionId: plans[index].sourceId, messages: [] }
      : { error: { code: status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', message: status === 404
        ? 'Reviewable session not found' : 'Trusted call is not owned by the Org Reviewer' } }), { status });
  } });
  const observer = boundary();
  for (let index = 0; index < 4; index++) {
    await observer.handle('POST', '/agent-org-proposals/reviewer/session', 'Bearer synthetic-test-token', JSON.stringify(inputs[index]));
  }
  const receipt = observer.receipt(); assert.equal(receipt.length, 4); assert.equal(state.fetches.length, 12);
  assert.deepEqual(copy(receipt.map(value => value.status)), [200, 200, 404, 403]);
  assert.ok(!JSON.stringify(receipt).includes(inputs[0].trustedCall.proof.signature));
  assert.ok(!JSON.stringify(receipt).includes('synthetic-test-token'));
  await observer.close();
  await assert.rejects(observer.handle('POST', '/agent-org-proposals/reviewer/session', 'Bearer synthetic-test-token', JSON.stringify(inputs[0])));
});

for (const [label, change] of [
  ['database symlink', state => { state.lstat[manifest.dbPath] = stat(false, { isSymbolicLink: () => true }); }],
  ['foreign root uid', state => { state.lstat[root] = stat(true, { uid: 999 }); }],
  ['public root', state => { state.lstat[root] = stat(true, { mode: 0o755 }); }],
  ['foreign realpath', state => { state.aliases[manifest.dbPath] = '/private/tmp/foreign.db'; }],
  ['changed database inode', state => { state.lstat[manifest.dbPath] = stat(false, { ino: 999 }); }],
  ['changed held descriptor', state => { state.held = stat(false, { ino: 999 }); }],
]) test(`actual custody ${label} refuses before SQLite open`, async () => {
  const { state, exports } = await load(); const custody = exports.captureFixtureCustody(copy(manifest)); change(state);
  assert.throws(() => exports.withFixtureDatabase(custody, () => { state.dbOpens++; throw new Error('must not open'); }, () => {}));
  assert.equal(state.dbOpens, 0); assert.equal(state.opens, state.closes);
});
test('actual custody valid control closes SQLite and descriptor after operation failure', async () => {
  const { state, exports } = await load(); const custody = exports.captureFixtureCustody(copy(manifest)); let dbClosed = 0, called = 0;
  assert.throws(() => exports.withFixtureDatabase(custody, () => ({
    prepare: () => ({ all: () => [{ seq: 0, name: 'main', file: manifest.dbPath }] }), close: () => dbClosed++,
  }), () => { called++; throw new Error('controlled operation failure'); }), /controlled operation failure/);
  assert.equal(called, 1); assert.equal(dbClosed, 1); assert.equal(state.opens, 1); assert.equal(state.closes, 1);
});
test('exact server close awaits its callback and accepts only never-started partial setup', async () => {
  const { exports } = await load(); let callback, destroyed = 0, settled = false;
  const closing = exports.closeExactServer({ close: done => { callback = done; }, closeAllConnections: () => destroyed++ }).then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false); assert.equal(destroyed, 1); callback(); await closing; assert.equal(settled, true);
  await exports.closeExactServer({ close: done => done(Object.assign(new Error('not started'), { code: 'ERR_SERVER_NOT_RUNNING' })), closeAllConnections() {} });
  await assert.rejects(exports.closeExactServer({ close: done => done(new Error('unconfirmed close')), closeAllConnections() {} }), /unconfirmed close/);
});
