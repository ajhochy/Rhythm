import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Execute the actual adjacent main restart/capability/sign-decision handlers in
// one lexical scope. No Electron/module bootstrap, keychain, signer file, app,
// process, listener or network is imported or used.
const source = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
const start = source.indexOf('  const requireOwnedApprovalRuntime = () => {');
const end = source.indexOf('  agentServer?.onStatusChange(', start);
assert.ok(start > 0 && end > start);
const handlersSource = source.slice(start, end);
const event = Object.freeze({ owned: true });
const decision = Object.freeze({ approvalId: 'fixture-approval', status: 'approved', decisionNonce: 'fixture-nonce', payloadDigest: null });

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

function loadApprovalHandlers({ qualification = true, signer = true, capability } = {}) {
  const handlers = new Map();
  const closed = deferred();
  let capabilityReads = 0, signingCalls = 0, ordinaryReads = 0;
  const fixtureSigner = { async capability() { capabilityReads += 1; return capability ? capability() : 'synthetic-capability'; },
    async signDecision() { signingCalls += 1; return { capability: 'synthetic-capability', signature: 'synthetic-signature' }; } };
  const runtime = { status: { status: 'ready', owned: true }, restart() {
    runtime.status = { status: 'stopping', owned: true };
    return closed.promise;
  } };
  const context = vm.createContext({
    ipcMain: { handle(name, callback) { handlers.set(name, callback); } },
    agentServer: runtime,
    qualificationSyntheticActor: qualification ? { ownerUserId: 11, secondary: { userId: 12 }, ...(signer ? { approvalSigner: fixtureSigner } : {}) } : null,
    productionSessionUser: { id: 11 }, productionSessionToken: 'synthetic-token', authGeneration: 1,
    qualificationLogoutTransition: undefined, accountsBlocked: false,
    accountsAuth: { getSnapshot: () => ({ authenticated: true }) },
    requireOwnedDocument(value) { if (value !== event) throw new Error('Document not owned'); },
    requireNoPayload(args) { if (args.length) throw new Error('Unexpected payload'); },
    ownsDocument: value => value === event,
    safeNotificationId: value => /^[A-Za-z0-9_-]{1,128}$/.test(value),
    cancelNativeNotification() {},
    humanApprovalSigner: { async capability() { ordinaryReads += 1; return 'ordinary-synthetic-capability'; }, async signDecision() { return { signature: 'ordinary-synthetic-signature' }; } },
  });
  vm.runInContext(handlersSource, context, { filename: 'main.mjs actual approval lifecycle handlers' });
  return { context, runtime,
    reads: () => capabilityReads, signed: () => signingCalls, ordinaryReads: () => ordinaryReads,
    capability: (...args) => handlers.get('rhythm:human-approval:capability')(event, ...args),
    sign: () => handlers.get('rhythm:human-approval:sign-decision')(event, decision),
    foreignCapability: () => handlers.get('rhythm:human-approval:capability')({ owned: false }),
    restart: () => handlers.get('rhythm:agent-server:restart')(event),
    finish(ok = true) { runtime.status = { status: ok ? 'ready' : 'failed', owned: true }; closed.resolve({ ok }); },
  };
}

for (const status of ['stopping', 'stopped', 'starting']) {
  test(`intentional owned restart ${status} exposes unavailable, never capability/signature`, async () => {
    const h = loadApprovalHandlers();
    const restart = h.restart();
    h.runtime.status = { status, owned: true };
    assert.equal(await h.capability(), '');
    assert.equal(h.reads(), 0);
    await assert.rejects(h.sign(), /fixture approval signer unavailable/);
    assert.equal(h.signed(), 0);
    h.finish();
    assert.equal((await restart).ok, true);
    assert.equal(await h.capability(), 'synthetic-capability');
    assert.equal(h.reads(), 1);
  });
}

test('transitional runtime without explicit restart remains a denial', async () => {
  const h = loadApprovalHandlers();
  h.runtime.status = { status: 'starting', owned: true };
  await assert.rejects(h.capability(), /fixture approval signer unavailable/);
  assert.equal(h.reads(), 0);
});

for (const invalid of ['foreign-identity', 'signed-out', 'missing-signer', 'unowned-runtime', 'failed-runtime', 'shutdown']) {
  test(`restart cannot convert ${invalid} into a permitted capability read`, async () => {
    const h = loadApprovalHandlers({ signer: invalid !== 'missing-signer' });
    const restart = h.restart();
    if (invalid === 'foreign-identity') h.context.productionSessionUser = { id: 99 };
    if (invalid === 'signed-out') h.context.productionSessionToken = null;
    if (invalid === 'unowned-runtime') h.runtime.status = { status: 'starting', owned: false };
    if (invalid === 'failed-runtime') h.runtime.status = { status: 'failed', owned: true };
    if (invalid === 'shutdown') vm.runInContext('shuttingDown = true', h.context);
    await assert.rejects(h.capability(), /fixture approval signer unavailable/);
    assert.equal(h.reads(), 0);
    h.finish(false); await restart;
  });
}

test('foreign document and unexpected payload remain refused during restart', async () => {
  const h = loadApprovalHandlers();
  const restart = h.restart();
  await assert.rejects(h.foreignCapability(), /Document not owned/);
  await assert.rejects(h.capability({ arbitrary: true }), /Unexpected payload/);
  assert.equal(h.reads(), 0);
  h.finish(); await restart;
});

test('ready secondary fixture actor still receives its validated capability', async () => {
  const h = loadApprovalHandlers();
  h.context.productionSessionUser = { id: 12 };
  assert.equal(await h.capability(), 'synthetic-capability');
  assert.equal(h.reads(), 1);
});

test('ready capability awaiting a signer cannot survive auth generation change', async () => {
  const pending = deferred();
  const h = loadApprovalHandlers({ capability: () => pending.promise });
  const capability = h.capability();
  h.context.authGeneration += 1;
  pending.resolve('obsolete-synthetic-capability');
  await assert.rejects(capability, /Signing context changed/);
});

test('ordinary approval capability behavior remains unchanged during restart', async () => {
  const h = loadApprovalHandlers({ qualification: false });
  const restart = h.restart();
  assert.equal(await h.capability(), 'ordinary-synthetic-capability');
  assert.equal(h.reads(), 0);
  assert.equal(h.ordinaryReads(), 1);
  h.finish(); await restart;
});

function loadApprovalGateway() {
  // Resolve only the installed compiler from the API package. Do not import
  // renderer signer code: it is injected as a deny-by-default inert dependency.
  const ts = createRequire(new URL('../../api_server/package.json', import.meta.url))('typescript');
  const file = new URL('../../web/src/gateway/approvals.ts', import.meta.url);
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInContext(compiled, vm.createContext({ module, exports: module.exports,
    AbortSignal: { timeout: () => undefined },
    require(name) {
      if (name === '../security/humanApprovalSigner') return { humanApprovalCapability() { throw new Error('No native bridge imported'); } };
      throw new Error(`Unexpected gateway dependency ${name}`);
    },
  }));
  return module.exports;
}

test('actual gateway treats restart unavailable as503 and makes no API request', async () => {
  const h = loadApprovalHandlers();
  let apiRequests = 0;
  const restart = h.restart();
  const { createLiveApprovalGateway } = loadApprovalGateway();
  const gateway = createLiveApprovalGateway('http://127.0.0.1:4098', 'synthetic-token',
    async () => { apiRequests += 1; return Response.json([]); }, h.capability);
  await assert.rejects(gateway.listPending(), error => error.status === 503);
  assert.equal(apiRequests, 0);
  assert.equal(h.reads(), 0);
  h.finish(); await restart;
  assert.deepEqual(await gateway.listPending(), []);
  assert.equal(apiRequests, 1);
  assert.equal(h.reads(), 1);
});
