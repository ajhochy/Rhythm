import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Only explicit source/compiler reads. Real main bootstrap, Electron, signer,
// stores, processes, listeners, provider/network calls and fs mutation are absent.
const source = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8');
function block(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start > 0 && end > start, `Missing actual handler boundary: ${from}`);
  return source.slice(start, end);
}
const actual = [
  source.includes('  let qualificationLogoutTransition;') ? 'let qualificationLogoutTransition;' : '',
  block('  const requireNativeRuntime = () => {', '  const screenshotPath ='),
  block('  const ownsDocument = (event) => {', '  /** @typedef {(event: Electron.IpcMainInvokeEvent'),
  block('  const persistAuthentication = async () => {', '  const restoreAuthentication = async () => {'),
  block('  const invalidateAuthentication = () => {', '  const ownedRuntimeReady = () => {'),
  block("  ipcMain.handle('rhythm:auth:google-sign-in'", '  // Preload runs in a separate sandboxed process'),
  block("  ipcMain.handle('rhythm:auth:logout'", "  ipcMain.handle('rhythm:updates:open-download'"),
  block('  const requireOwnedApprovalRuntime = () => {', '  agentServer?.onStatusChange('),
].join('\n');
const decision = Object.freeze({ approvalId: 'fixture-approval', status: 'approved', decisionNonce: 'fixture-nonce', payloadDigest: null });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fakeWindow() {
  let destroyed = false;
  const contents = { mainFrame: { url: 'rhythm://app/index.html#/settings' }, isDestroyed: () => destroyed };
  return { webContents: contents, destroy() { destroyed = true; }, destroyed: () => destroyed };
}
function loadLogoutHandlers({ qualification = true, signer = true, capability } = {}) {
  const handlers = new Map(), closed = deferred(), firstWindow = fakeWindow();
  let authenticated = true, capabilityReads = 0, signingCalls = 0, ordinaryReads = 0, teardownCalls = 0;
  const fixtureSigner = {
    async capability() { capabilityReads++; return capability ? capability() : 'synthetic-capability'; },
    async signDecision() { signingCalls++; return { capability: 'synthetic-capability', signature: 'synthetic-signature' }; },
  };
  const runtime = { status: { status: 'ready', owned: true }, restart: async () => ({ ok: true }) };
  const context = vm.createContext({
    ipcMain: { handle(name, callback) { handlers.set(name, callback); } }, isSmoke: false,
    mainWindow: firstWindow, agentServer: runtime, authGeneration: 1,
    productionSessionUser: { id: 11 }, productionSessionToken: 'synthetic-token',
    productionApiBase: 'http://127.0.0.1:4098', AGENT_SERVER_BASE_URL: 'http://127.0.0.1:4098',
    qualificationSyntheticActor: qualification ? { ownerUserId: 11, secondary: { userId: 12 }, ...(signer ? { approvalSigner: fixtureSigner } : {}) } : null,
    accountsBlocked: false, accountsTransition: Promise.resolve(), accountsMain: undefined,
    accountsAuth: {
      getSnapshot: () => ({ authenticated }),
      invalidate() { authenticated = false; return Promise.resolve(); },
      signIn: async () => { authenticated = true; return true; },
    },
    bridgeHost: { revokeAll: async () => {} },
    hermesView: { disposeCurrent() { teardownCalls++; return closed.promise; } },
    openDesignView: { disposeCurrent: async () => {} }, nativeDayflowHost: { disposeCurrent: async () => {} },
    colonyHost: { invalidateProfile: async () => {}, activateProfile: async () => {} },
    remoteEnvironmentsCustody: { disconnect: async () => {} },
    clearAgentNotifications() {}, googleSignInInFlight: undefined, rendererReady: true,
    pendingNativeNotificationActivations: [], nativeNotificationRegistry: new Map(), changingServer: false,
    rebuildMainWindow: async () => { context.mainWindow = fakeWindow(); },
    agentServerFixture: { signInQualificationActor: async () => ({ sessionToken: 'next-synthetic-token', user: { id: 12 } }) },
    fetch() { throw new Error('Unexpected fetch'); },
    safeNotificationId: value => /^[A-Za-z0-9_-]{1,128}$/.test(value), cancelNativeNotification() {},
    humanApprovalSigner: { async capability() { ordinaryReads++; return 'ordinary-synthetic-capability'; }, async signDecision() { throw new Error('Unexpected ordinary signature'); } },
  });
  vm.runInContext(actual, context, { filename: 'main.mjs actual invalidation/logout/signin/approval handlers' });
  const eventFor = window => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  const oldEvent = eventFor(firstWindow);
  const call = (name, event, ...args) => handlers.get(name)(event, ...args);
  return { context, runtime, closed, firstWindow, oldEvent, eventFor,
    reads: () => capabilityReads, signed: () => signingCalls, ordinaryReads: () => ordinaryReads, teardownCalls: () => teardownCalls,
    capability: (event = oldEvent, ...args) => call('rhythm:human-approval:capability', event, ...args),
    sign: (event = oldEvent) => call('rhythm:human-approval:sign-decision', event, decision),
    logout: (event = oldEvent, ...args) => call('rhythm:auth:logout', event, ...args),
    login: () => call('rhythm:auth:google-sign-in', eventFor(context.mainWindow)),
  };
}

test('delayed actual Hermes teardown: old owned document gets unavailable after synchronous invalidation, never authority', async () => {
  const h = loadLogoutHandlers();
  const logout = h.logout();
  assert.equal(h.context.productionSessionToken, undefined);
  assert.equal(h.context.productionSessionUser, undefined);
  assert.equal(h.context.authGeneration, 2);
  assert.equal(h.context.accountsBlocked, true);
  assert.equal(h.teardownCalls(), 1);
  assert.equal(h.firstWindow.destroyed(), false);
  assert.equal(await h.capability(), '');
  assert.equal(h.reads(), 0);
  await assert.rejects(h.sign(), /fixture approval signer unavailable/);
  assert.equal(h.signed(), 0);
  h.closed.resolve(); await logout;
  assert.equal(h.firstWindow.destroyed(), true);
  await assert.rejects(h.capability(), /Privileged IPC denied/);
  const fresh = h.eventFor(h.context.mainWindow);
  await assert.rejects(h.capability(fresh), /fixture approval signer unavailable/);
  await h.login();
  assert.equal(h.context.productionSessionUser.id, 12);
  assert.equal(await h.capability(fresh), 'synthetic-capability');
  assert.equal(h.reads(), 1);
});

for (const invalid of ['generation', 'foreign-frame', 'foreign-document', 'restored-token', 'unblocked', 'unowned-runtime', 'failed-runtime', 'shutdown']) {
  test(`logout unavailable cannot outlive ${invalid} boundary`, async () => {
    const h = loadLogoutHandlers();
    const logout = h.logout();
    let event = h.oldEvent;
    if (invalid === 'generation') h.context.authGeneration++;
    if (invalid === 'foreign-frame') event = { ...event, senderFrame: { url: event.senderFrame.url } };
    if (invalid === 'foreign-document') event = h.eventFor(fakeWindow());
    if (invalid === 'restored-token') h.context.productionSessionToken = 'unexpected-synthetic-token';
    if (invalid === 'unblocked') h.context.accountsBlocked = false;
    if (invalid === 'unowned-runtime') h.runtime.status.owned = false;
    if (invalid === 'failed-runtime') h.runtime.status.status = 'failed';
    if (invalid === 'shutdown') vm.runInContext('shuttingDown = true', h.context);
    await assert.rejects(h.capability(event), /Privileged IPC denied|fixture approval signer unavailable/);
    assert.equal(h.reads(), 0);
    h.closed.resolve(); await logout;
  });
}

for (const invalid of ['signed-out', 'foreign-identity', 'missing-signer', 'startup-not-ready', 'unowned-runtime', 'shutdown']) {
  test(`logout begun from ${invalid} does not arm the exception`, async () => {
    const h = loadLogoutHandlers({ signer: invalid !== 'missing-signer' });
    if (invalid === 'signed-out') h.context.productionSessionToken = undefined;
    if (invalid === 'foreign-identity') h.context.productionSessionUser = { id: 99 };
    if (invalid === 'startup-not-ready') h.runtime.status.status = 'starting';
    if (invalid === 'unowned-runtime') h.runtime.status.owned = false;
    if (invalid === 'shutdown') vm.runInContext('shuttingDown = true', h.context);
    const logout = h.logout();
    h.runtime.status = { status: 'ready', owned: true };
    await assert.rejects(h.capability(), /fixture approval signer unavailable/);
    assert.equal(h.reads(), 0);
    h.closed.resolve(); await logout;
  });
}

test('teardown rejection clears the interval, keeps real failure and never destroys the old shell', async () => {
  const h = loadLogoutHandlers();
  const failure = new Error('synthetic teardown failed');
  const logout = h.logout();
  assert.equal(await h.capability(), '');
  const rejected = assert.rejects(logout, error => error === failure);
  h.closed.reject(failure); await rejected;
  assert.equal(h.firstWindow.destroyed(), false);
  await assert.rejects(h.capability(), /fixture approval signer unavailable/);
  assert.equal(h.reads(), 0);
});

test('foreign caller and payload never initiate a logout interval', async () => {
  const h = loadLogoutHandlers();
  await assert.rejects(h.logout(h.eventFor(fakeWindow())), /Privileged IPC denied/);
  await assert.rejects(h.logout(h.oldEvent, { unexpected: true }), /Invalid IPC payload/);
  assert.equal(h.teardownCalls(), 0);
  assert.equal(h.context.authGeneration, 1);
});

test('a signer call begun before logout retains its auth-generation rejection', async () => {
  const pending = deferred(), h = loadLogoutHandlers({ capability: () => pending.promise });
  const capability = h.capability();
  const logout = h.logout();
  pending.resolve('obsolete-synthetic-capability');
  await assert.rejects(capability, /Signing context changed/);
  h.closed.resolve(); await logout;
});

test('ordinary behavior remains unchanged during actual logout', async () => {
  const h = loadLogoutHandlers({ qualification: false });
  const logout = h.logout();
  assert.equal(await h.capability(), 'ordinary-synthetic-capability');
  assert.equal(h.ordinaryReads(), 1);
  assert.equal(h.reads(), 0);
  h.closed.resolve(); await logout;
});

function loadApprovalGateway() {
  const ts = createRequire(new URL('../../api_server/package.json', import.meta.url))('typescript');
  const compiled = ts.transpileModule(readFileSync(new URL('../../web/src/gateway/approvals.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInContext(compiled, vm.createContext({ module, exports: module.exports, AbortSignal: { timeout: () => undefined },
    require(name) {
      if (name === '../security/humanApprovalSigner') return { humanApprovalCapability() { throw new Error('No native bridge imported'); } };
      throw new Error(`Unexpected dependency ${name}`);
    },
  }));
  return module.exports;
}

test('actual gateway maps logout unavailable to503 with no API read; decision IPC remains refused', async () => {
  const h = loadLogoutHandlers();
  const logout = h.logout();
  let requests = 0;
  const { createLiveApprovalGateway } = loadApprovalGateway();
  const gateway = createLiveApprovalGateway('http://127.0.0.1:4098', 'synthetic-token', async () => { requests++; throw new Error('Unexpected HTTP'); }, h.capability);
  await assert.rejects(gateway.listPending(), error => error.status === 503);
  await assert.rejects(h.sign(), /fixture approval signer unavailable/);
  assert.equal(requests, 0);
  assert.equal(h.reads(), 0);
  assert.equal(h.signed(), 0);
  h.closed.resolve(); await logout;
});
