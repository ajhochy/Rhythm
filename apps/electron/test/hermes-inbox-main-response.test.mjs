import assert from 'node:assert/strict';
import test from 'node:test';
import { createHermesInboxMain } from '../src/hermes-inbox-main.mjs';

function mainResponseFixture(t) {
  const context = { serverOrigin: 'http://127.0.0.1:4098', ownerUserId: 71, token: 'inert-fixture-bearer',
    authGeneration: 1, accountGeneration: 'fixture', documentEpoch: 1, window: {}, signer: {} };
  const forbidden = [];
  const deny = () => { forbidden.push('unexpected authority'); throw new Error('Unexpected authority'); };
  const adapter = createHermesInboxMain({ getContext: () => ({ ...context }), verifySession: deny, confirm: deny });
  t.after(() => assert.deepEqual(forbidden, []));
  return { context, adapter, deny };
}

for (const cause of ['owner retirement', 'caller abort']) {
  test(`inbox closes the exact late response before reporting ${cause}`, async t => {
    const f = mainResponseFixture(t), controller = new AbortController();
    let cancellationCount = 0, release, settled = false;
    const response = new Response(new ReadableStream({
      cancel() { cancellationCount++; return new Promise(resolve => { release = resolve; }); },
    }));
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:4098/hermes-notify/identity');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      if (cause === 'owner retirement') f.context.authGeneration++;
      else controller.abort();
      return response;
    });
    const operation = f.adapter.list({ after: 0, signal: controller.signal }).then(
      value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    try {
      for (let tick = 0; tick < 40 && !cancellationCount && !settled; tick++) await Promise.resolve();
      assert.equal(cancellationCount, 1);
      assert.equal(settled, false, 'requesting cancellation is not closed response evidence');
      release();
      assert.ok((await operation).error);
    } finally {
      if (!cancellationCount) { const cleanup = response.body.cancel(); release?.(); await cleanup; }
      else release?.();
      await operation;
    }
  });
}

test('inbox consumes the current authenticated identity and empty page without gaining decision authority', async t => {
  const f = mainResponseFixture(t), routes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    routes.push(String(url));
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer inert-fixture-bearer');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (String(url).endsWith('/hermes-notify/identity')) return Response.json({ version: 1, ownerUserId: 71 });
    if (String(url).endsWith('/hermes-notify/events?after=0')) return Response.json({ version: 1, events: [] });
    return f.deny();
  });
  assert.deepEqual(await f.adapter.list({ after: 0, signal: new AbortController().signal }), { version: 1, events: [] });
  assert.deepEqual(routes, ['http://127.0.0.1:4098/hermes-notify/identity', 'http://127.0.0.1:4098/hermes-notify/events?after=0']);
});

// Actual main composition regression: OS, account persistence and HTTP are inert;
// getContext, all adapter methods and every adapter async check are production bytes.
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import * as vm from 'node:vm';
import * as crypto from 'node:crypto';
import * as nodePath from 'node:path';
import * as nodeUrl from 'node:url';
import { promisify } from 'node:util';

async function composedInboxMainFixture(t, { signedIn = true } = {}) {
  assert.equal(typeof vm.SourceTextModule, 'function', 'run with --experimental-vm-modules');
  const forbidden = [], windows = [], handlers = new Map(), calls = [];
  const deny = name => { forbidden.push(name); throw new Error(`Forbidden inert seam: ${name}`); };
  const safe = () => assert.deepEqual(forbidden, [], 'no forbidden/setup boundary may hide behind intended RED');
  t.after(safe);
  const hooks = { fetch: null, capability: null, confirm: null, sign: null };
  const counters = { capability: 0, confirm: 0, sign: 0, patch: 0, ack: 0 };
  const auth = { authenticated: false, authGeneration: 'account-0', documentEpoch: 1, userId: undefined, serverOrigin: undefined };
  const status = { status: 'ready', ownership: 'electron', owned: true, failureReason: null, stderrTail: null, errorMessage: null, manualWorkstreamsLaunch: null };
  const accountState = {
    getSnapshot: () => ({ ...auth }),
    async signIn(value) { Object.assign(auth, { authenticated: true, userId: value.userId, serverOrigin: value.serverOrigin, authGeneration: 'account-1' }); return true; },
    async restore() {},
    async invalidate() { auth.authenticated = false; auth.authGeneration = 'retired'; },
    documentChanged() { auth.documentEpoch++; },
  };
  const eventRow = { version: 1, eventId: 'owned-event', cursor: 1, sessionId: 'owned-session', hermesSessionId: 'owned-hermes',
    workflowId: 'owned-workflow', kind: 'approval-request', text: 'Inert owned approval', referenceId: 'owned-approval', state: 'pending' };
  const pending = { id: 'owned-approval', sessionId: 'owned-session', status: 'pending', decisionNonce: 'inert-owned-nonce',
    payloadDigest: null, action: 'Inert owned action', preview: 'No operation', consequence: 'No operation', expiresAt: null,
    securityAction: null, taintId: null, taintedTurnId: null, boundAgent: null };
  let outcome;
  const fetcher = async (input, options = {}) => {
    const url = new URL(String(input)), method = options.method ?? 'GET';
    if (url.origin !== 'http://127.0.0.1:4001') return deny('network origin');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer inert-main-token');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    const route = url.pathname + url.search;
    calls.push({ method, route });
    let body;
    if (method === 'GET' && route === '/hermes-notify/identity') body = { version: 1, ownerUserId: 7 };
    else if (method === 'GET' && route === '/hermes-notify/events?after=0') body = { version: 1, events: [eventRow] };
    else if (method === 'GET' && route === '/agent-sessions/owned-session/ownership') body = { sessionId: 'owned-session', owned: true };
    else if (method === 'GET' && route === '/agent-approvals?status=pending') body = [pending];
    else if (method === 'POST' && route === '/hermes-notify/ack') {
      counters.ack++;
      assert.deepEqual(JSON.parse(options.body), { eventId: eventRow.eventId, state: 'visible' });
      body = { version: 1, state: 'visible' };
    } else if (method === 'PATCH' && route === '/agent-approvals/owned-approval') {
      counters.patch++;
      assert.deepEqual(JSON.parse(options.body), { status: 'rejected', signature: 'inert-signature' });
      assert.equal(new Headers(options.headers).get('x-rhythm-human-approval'), 'inert-capability');
      outcome = { ...pending, status: 'rejected', actor: 'user:7', decisionNonce: null };
      body = outcome;
    } else if (method === 'GET' && route === '/agent-approvals?status=all') body = [outcome];
    else return deny('unlisted HTTP operation');
    await hooks.fetch?.({ method, route });
    return Response.json(body);
  };
  const signer = {
    async capability() { counters.capability++; await hooks.capability?.(); return 'inert-capability'; },
    async signDecision(value) {
      counters.sign++;
      assert.equal(value.approvalId, pending.id);
      assert.equal(value.status, 'rejected');
      assert.equal(value.decisionNonce, pending.decisionNonce);
      assert.equal(value.payloadDigest, pending.payloadDigest);
      await hooks.sign?.();
      return { signature: 'inert-signature', capability: 'inert-capability' };
    },
  };
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false, setPath() {}, getPath: () => '/fixture/profile', getVersion: () => 'fixture',
    getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings() {},
    requestSingleInstanceLock: () => true, isReady: () => false, whenReady: async () => {},
    quit: () => deny('app quit'), exit: () => deny('startup failure'), getApplicationNameForProtocol: () => '',
  });
  class Window extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: { url: '' }, isDestroyed: () => this.destroyed === true,
        send() {}, setWindowOpenHandler() {}, executeJavaScript: () => deny('renderer execution') });
      windows.push(this);
    }
    static getAllWindows() { return windows; }
    static fromWebContents(contents) { return windows.find(window => window.webContents === contents); }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    isVisible() { return true; }
    isMinimized() { return false; }
    restore() {} focus() {} show() {}
    async loadURL(url) {
      this.webContents.emit('did-start-navigation', {}, url, false, true);
      this.webContents.mainFrame = { url };
      this.webContents.emit('did-finish-load');
    }
  }
  const ipcMain = { on() {}, handle(name, fn) { handlers.set(name, fn); }, removeHandler(name) { handlers.delete(name); } };
  const view = () => ({ bindWindow() {}, disposeCurrent: async () => {}, dispose: async () => {},
    runModal: work => work(), startNotifications() {}, windowReady() {} });
  let hermesOptions;
  class AgentServer {
    constructor() { this.status = status; }
    async start() { return status; }
    onStatusChange() { return () => {}; }
    async stopForQuit() {}
  }
  const local = {
    './smoke-network-isolation.mjs': { ...await import(new URL('../src/smoke-network-isolation.mjs', import.meta.url).href) },
    './agent-server.mjs': { AGENT_SERVER_BASE_URL: 'http://127.0.0.1:4001', AGENT_SERVER_ENGINE_PORT: 4096,
      AgentServerService: AgentServer, electronDbPath: () => '/fixture/electron.db', legacyFlutterDbPath: () => '/fixture/legacy.db', loadQualificationSyntheticActor: () => null },
    './artifact-frame-protocol.mjs': { injectArtifactFrameBridge() {}, isAllowedArtifactFrameNavigation: () => false, parseArtifactFrameRequest: () => null },
    './build-config.mjs': { GOOGLE_DESKTOP_CLIENT_ID: 'fixture-client', RHYTHM_AUTH_API_BASE: 'https://production.example' },
    './desktop-google-oauth.mjs': { runDesktopGoogleOAuth: async () => ({ sessionToken: 'inert-main-token', user: { id: 7 } }) },
    './human-approval-main-signer.mjs': signer,
    './hermes-server.mjs': { createHermesSupervisor: () => ({ getStatus: () => ({ state: 'disabled' }), onStatus() {}, stop: async () => {} }) },
    './policy.mjs': { createExternalOpenLimiter: () => () => true, deepLinkFromArgv: () => null, externalHttpUrl: () => null,
      resolveAsset: () => null, validateRequest: () => false, webDist: '/fixture/dist' },
    './manual-workstreams-preference.mjs': { createManualWorkstreamsPreference: () => ({ load: () => false, save: async value => value }), manualWorkstreamsPreferenceStatus: () => ({}) },
    './production-api-config.mjs': { createProductionApiConfig: () => ({ load: () => 'https://production.example', save: async value => value }), createProductionApiSetHandler: () => async () => {} },
    './runtime-config.mjs': { resolveGoogleDesktopClientId: () => 'fixture-client' },
    './security-smoke-receipt.mjs': { validateSecuritySmokeReceipt: () => ({ ok: true }) },
    './hermes-accounts-auth.mjs': { createAccountsAuthState: () => accountState },
    './hermes-accounts-main.mjs': { createHermesAccountsMain: () => ({}) },
    './hermes-agent-bridge.mjs': { createAgentBridgeHost: () => ({ revokeAll: async () => {}, onRegistrarReady: async () => {}, retire: async () => {}, mintForAttempt: () => ({}) }) },
    './hermes-view.mjs': { bindHermesViewSupervisor() {}, registerHermesView: options => { hermesOptions = options; return view(); } },
    './qualification-hermes-runtime.mjs': { isolateQualificationKeychain: () => deny('keychain isolation'), qualificationHermesHostOptions: () => ({}) },
    './qualification-model-loan.mjs': { armQualificationModelLoanDeadline: () => deny('model loan') },
    './hermes-desktop-updates.mjs': { installHermesDesktopUpdate: () => deny('update install') },
    './hermes-backend-artifact.mjs': { resolveOptionalHermesBackendArtifact: () => undefined },
    './qualification-save-target.mjs': { createQualificationSaveTarget: () => deny('qualification save') },
    './colony-host.mjs': { registerColonyHost: () => ({ activateProfile: async () => {}, invalidateProfile: async () => {}, dispose: async () => {} }) },
    './colony-smoke.mjs': { runColonySmoke: () => deny('Colony launch') },
    './dayflow-desktop.mjs': { createDayflowDesktopHost: () => ({}), registerDayflowDesktopIpc() {} },
    './native-dayflow-production-host.mjs': { RHYTHM_BUNDLE_IDENTIFIER: 'test.rhythm', registerNativeDayflowProductionHost: view },
    './open-design-view.mjs': { registerOpenDesignView: view },
    './remote-environments.mjs': { createRemoteEnvironmentsCustody: () => ({ disconnect: async () => {} }), registerRemoteEnvironments() {} },
    './rhythm-agent-tools.mjs': { createAgentToolAdapterRegistry: () => new Map(), registerAgentToolAdapter() {} },
  };
  const context = vm.createContext({
    process: Object.assign(new EventEmitter(), { argv: [], env: { RHYTHM_SHELL_USER_DATA: '/fixture/profile' },
      resourcesPath: '/fixture/Resources', platform: 'darwin', arch: 'arm64', cwd: () => '/fixture', versions: { electron: '40.0.0' },
      stdout: { write() {} }, stderr: { write: () => deny('main stderr') } }),
    URL, Response, Headers, AbortController, AbortSignal, TextDecoder, Buffer, fetch: fetcher,
    console: { log() {}, warn() {}, error: () => deny('main console error') },
    setTimeout: () => deny('unplanned timer'), setInterval: () => deny('unplanned interval'), clearTimeout() {}, clearInterval() {},
  });
  const synthetic = values => new vm.SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { context });
  const builtins = {
    'node:crypto': { createHash: crypto.createHash, randomUUID: crypto.randomUUID },
    'node:path': nodePath, 'node:url': nodeUrl, 'node:util': { promisify },
    'node:module': { createRequire: () => () => deny('native require') },
    'node:child_process': { execFile: () => deny('subprocess') },
    'node:os': { tmpdir: () => '/private/tmp', userInfo: () => ({ homedir: '/fixture/home' }) },
    'node:fs': { appendFileSync: () => deny('append file'), existsSync: () => true, lstatSync: value => {
      assert.equal(value, '/fixture/profile/Applications/Dayflow.app'); const error = new Error('inert absent optional desktop'); error.code = 'ENOENT'; throw error;
    },
      mkdirSync: () => deny('mkdir'), mkdtempSync: () => deny('mkdtemp'), readFileSync: () => deny('read file'), realpathSync: value => value, rmSync: () => deny('remove file') },
    'node:fs/promises': { mkdir: () => deny('mkdir'), readFile: async value => {
      assert.equal(value, '/fixture/profile/auth-session.bin'); const error = new Error('inert missing auth record'); error.code = 'ENOENT'; throw error;
    }, realpath: async value => value, rm: async value => { assert.equal(value, '/fixture/profile/auth-session.bin'); },
      stat: () => deny('stat file'), writeFile: () => deny('write file') },
  };
  const electron = { app, BrowserWindow: Window, ipcMain, net: {}, Notification: { isSupported: () => false },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} }, safeStorage: { isEncryptionAvailable: () => false },
    session: { defaultSession: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    shell: { openExternal: () => deny('external URL') }, dialog: { async showMessageBox(window, options) {
      counters.confirm++; assert.equal(window, windows.at(-1)); assert.equal(options.title, 'Rhythm approval');
      assert.equal(options.message, pending.action); assert.equal(options.detail, `${pending.preview}\n\n${pending.consequence}`);
      assert.deepEqual(Array.from(options.buttons), ['Reject', 'Cancel']); assert.equal(options.defaultId, 1);
      await hooks.confirm?.(); return { response: 0 };
    }, showErrorBox: () => deny('error dialog') } };
  const modules = new Map();
  async function sourceModule(url) {
    if (modules.has(url.href)) return modules.get(url.href);
    const module = new vm.SourceTextModule(await readFile(url, 'utf8'), { context, identifier: url.href,
      initializeImportMeta(meta) { meta.url = url.href; meta.dirname = '/fixture'; },
      importModuleDynamically: () => deny('dynamic import') });
    modules.set(url.href, module);
    await module.link(async name => {
      if (name === './hermes-inbox-main.mjs') return sourceModule(new URL('../src/hermes-inbox-main.mjs', import.meta.url));
      const values = name === 'electron' ? electron : local[name] ?? builtins[name];
      if (!values) return deny(`import ${name}`);
      return synthetic(values);
    });
    return module;
  }
  await (await sourceModule(new URL('../src/main.mjs', import.meta.url))).evaluate();
  for (let i = 0; i < 40 && !windows.length; i++) await new Promise(resolve => setImmediate(resolve));
  safe();
  assert.equal(windows.length, 1, 'actual main completed its inert startup');
  const window = windows[0];
  const event = () => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  if (signedIn) await handlers.get('rhythm:auth:google-sign-in')(event());
  window.webContents.mainFrame.url = 'rhythm://app/index.html#/hermes';
  const adapter = hermesOptions.getInboxHostOptions().rhythmInbox;
  safe();
  return { adapter, auth, status, hooks, counters, calls, eventRow, safe,
    route(url) { window.webContents.mainFrame.url = url.startsWith('rhythm:') || url.startsWith('https:') || url.startsWith('file:') ? url : `rhythm://app/index.html#/${url}`; },
    async list() { return adapter.list({ after: 0, signal: new AbortController().signal }); },
    async prime() { assert.deepEqual(JSON.parse(JSON.stringify(await this.list())), { version: 1, events: [eventRow] }); safe(); },
    visible: () => adapter.visible({ eventId: eventRow.eventId, signal: new AbortController().signal }),
    reject: () => adapter.requestApproval({ eventId: eventRow.eventId, decision: 'reject', signal: new AbortController().signal }),
  };
}

async function composedOutcome(work) {
  try { return { ok: true, value: await work() }; }
  catch (error) { return { ok: false, error }; }
}

test('hidden inbox composition: HIR01 retained trusted document identity remains available off Hermes', async t => {
  const f = await composedInboxMainFixture(t); const before = f.adapter.identity(); f.route('tasks');
  const result = await composedOutcome(() => f.adapter.identity()); f.safe();
  assert.equal(result.ok, true, 'trusted hidden document must retain read identity');
  assert.deepEqual(result.value, before); assert.deepEqual(f.counters, { capability: 0, confirm: 0, sign: 0, patch: 0, ack: 0 });
});

test('hidden inbox composition: HIR02 retained hidden poll returns the actual owner page without mutation', async t => {
  const f = await composedInboxMainFixture(t); await f.prime(); f.route('tasks');
  const result = await composedOutcome(() => f.list()); f.safe();
  assert.equal(result.ok, true, 'hidden list must resolve its real authenticated page');
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), { version: 1, events: [f.eventRow] });
  assert.deepEqual(f.calls.slice(-2), [{ method: 'GET', route: '/hermes-notify/identity' }, { method: 'GET', route: '/hermes-notify/events?after=0' }]);
  assert.deepEqual(f.counters, { capability: 0, confirm: 0, sign: 0, patch: 0, ack: 0 });
});

test('hidden inbox composition: HIR03 same-document route change during an awaited read does not retire its owner', async t => {
  const f = await composedInboxMainFixture(t);
  f.hooks.fetch = async ({ route }) => { if (route === '/hermes-notify/identity') f.route('agents'); };
  const result = await composedOutcome(() => f.list()); f.safe();
  assert.equal(result.ok, true, 'a trusted in-place route change must preserve a pending read');
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), { version: 1, events: [f.eventRow] });
});

test('hidden inbox composition: HIR04 initially hidden retained adapter drains repeated pages without authority gain', async t => {
  const f = await composedInboxMainFixture(t); f.route('settings');
  const result = await composedOutcome(async () => [await f.list(), await f.list()]); f.safe();
  assert.equal(result.ok, true, 'read admission cannot require an earlier visible poll');
  assert.equal(result.value.length, 2); assert.equal(f.calls.length, 4);
  assert.deepEqual(f.counters, { capability: 0, confirm: 0, sign: 0, patch: 0, ack: 0 });
});

test('hidden inbox composition: HIR05 foreground explicit rejection keeps canonical confirmation and signed result joins', async t => {
  const f = await composedInboxMainFixture(t); await f.prime();
  assert.deepEqual(JSON.parse(JSON.stringify(await f.reject())), { status: 'rejected' });
  f.safe(); assert.deepEqual(f.counters, { capability: 1, confirm: 1, sign: 1, patch: 1, ack: 0 });
  assert.equal(f.calls.filter(x => x.route === '/agent-sessions/owned-session/ownership').length, 2);
  assert.equal(f.calls.filter(x => x.route === '/agent-approvals?status=pending').length, 2);
});

for (const [id, operation] of [['HIR06', 'visible'], ['HIR07', 'reject']]) {
  test(`hidden inbox composition: ${id} hidden ${operation} remains denied before any mutation authority`, async t => {
    const f = await composedInboxMainFixture(t); await f.prime(); f.route('tasks');
    await assert.rejects(f[operation], /Rhythm inbox owner unavailable/); f.safe();
    assert.deepEqual(f.counters, { capability: 0, confirm: 0, sign: 0, patch: 0, ack: 0 });
    assert.equal(f.calls.length, 2);
  });
}

for (const [id, phase, expected] of [
  ['HIR08', 'capability', { capability: 1, confirm: 0, sign: 0, patch: 0, ack: 0 }],
  ['HIR09', 'canonical', { capability: 1, confirm: 0, sign: 0, patch: 0, ack: 0 }],
  ['HIR10', 'confirm', { capability: 1, confirm: 1, sign: 0, patch: 0, ack: 0 }],
  ['HIR11', 'sign', { capability: 1, confirm: 1, sign: 1, patch: 0, ack: 0 }],
]) {
  test(`hidden inbox composition: ${id} route retirement during ${phase} cannot continue or publish a decision`, async t => {
    const f = await composedInboxMainFixture(t); await f.prime();
    if (phase === 'canonical') f.hooks.fetch = async ({ route }) => { if (route === '/agent-approvals?status=pending') f.route('tasks'); };
    else f.hooks[phase] = async () => f.route('tasks');
    await assert.rejects(f.reject, /Rhythm inbox owner unavailable/); f.safe(); assert.deepEqual(f.counters, expected);
  });
}

test('hidden inbox composition: HIR12 ACK response after route retirement cannot be published as visible', async t => {
  const f = await composedInboxMainFixture(t); await f.prime();
  f.hooks.fetch = async ({ route }) => { if (route === '/hermes-notify/ack') f.route('tasks'); };
  await assert.rejects(f.visible, /Rhythm inbox owner unavailable/); f.safe(); assert.equal(f.counters.ack, 1);
});

test('hidden inbox composition: HIR13 signed-out, owner, origin and owned-runtime read denials remain closed', async t => {
  for (const cause of ['signed-out', 'owner', 'origin', 'runtime', 'unowned']) {
    const f = await composedInboxMainFixture(t, { signedIn: cause !== 'signed-out' });
    if (cause === 'owner') f.auth.userId = '8';
    if (cause === 'origin') f.auth.serverOrigin = 'https://other.example';
    if (cause === 'runtime') f.status.status = 'starting';
    if (cause === 'unowned') { f.status.ownership = 'external'; f.status.owned = false; }
    assert.throws(() => f.adapter.identity()); await assert.rejects(() => f.list()); f.safe();
    assert.deepEqual(f.calls, []); assert.equal(f.counters.capability, 0);
  }
});

test('hidden inbox composition: HIR14 non-app documents cannot gain read admission', async t => {
  for (const url of ['https://example.invalid/#/hermes', 'rhythm://foreign/index.html#/hermes', 'rhythm://app/other.html#/hermes', 'file:///fixture/index.html#/hermes']) {
    const f = await composedInboxMainFixture(t); f.route(url);
    assert.throws(() => f.adapter.identity()); await assert.rejects(() => f.list()); f.safe(); assert.deepEqual(f.calls, []);
  }
});

test('hidden inbox composition: HIR15 account and document generations still retire in-flight read results', async t => {
  for (const key of ['authGeneration', 'documentEpoch']) {
    const f = await composedInboxMainFixture(t); f.adapter.identity();
    f.hooks.fetch = async () => { f.auth[key] = key === 'documentEpoch' ? 2 : 'account-retired'; };
    await assert.rejects(() => f.list(), /Rhythm inbox context changed/); f.safe(); assert.equal(f.calls.length, 1);
  }
});

test('hidden inbox composition: HIR16 owned-runtime loss still rejects an awaited read before the events request', async t => {
  const f = await composedInboxMainFixture(t);
  f.hooks.fetch = async () => { f.status.status = 'starting'; };
  await assert.rejects(() => f.list(), /Rhythm inbox owner unavailable/); f.safe(); assert.equal(f.calls.length, 1);
});
