import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import test from 'node:test';
import * as dayflowDesktop from '../src/dayflow-desktop.mjs';
import { isolateQualificationKeychain } from '../src/qualification-hermes-runtime.mjs';

// Execute the whole main module, including IPC dispatch, against inert OS boundaries.
// No Electron, process, socket, Keychain, database, or provider is opened by this fixture.
async function qualificationMain({ synthetic = true } = {}) {
  const calls = [], handlers = new Map(), listeners = new Map(), windows = [];
  const root = '/private/tmp/invented-coexistence'; // Virtual only; never created.
  const userData = `${root}/electron-user-data`;
  const actor = synthetic ? { fixtureRoot: root, ownerUserId: 123, token: 'a'.repeat(64) } : null;
  let selectedUserData = '/operator/user-data';
  let finishReady;
  const ready = new Promise((resolve) => { finishReady = resolve; });
  const safeStorage = {
    isEncryptionAvailable() { calls.push('keychain-probe'); return true; },
    encryptString() { calls.push('keychain-encrypt'); return Buffer.alloc(0); },
    decryptString() { calls.push('keychain-decrypt'); return ''; },
  };
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getPath: (name) => name === 'userData' ? selectedUserData : `/operator/${name}`,
    setPath(name, value) { calls.push(['setPath', name, value]); if (name === 'userData') selectedUserData = value; },
    requestSingleInstanceLock() { calls.push(['single-instance-lock', selectedUserData]); return true; },
    isReady: () => false, whenReady: () => ready, getVersion: () => 'test',
    quit() { calls.push('quit'); }, exit(code) { calls.push(['exit', code]); },
    getLoginItemSettings() { calls.push('login-item-read'); return { openAtLogin: true }; },
    setLoginItemSettings() { calls.push('login-item-write'); },
    setAsDefaultProtocolClient() { calls.push('protocol-registration'); },
  });
  class Window extends EventEmitter {
    static getAllWindows() { return windows; }
    static fromWebContents(contents) { return windows.find((window) => window.webContents === contents); }
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: 'rhythm://app/index.html#/agents' },
        getURL() { return this.mainFrame.url; }, isDestroyed: () => false,
        send() {}, setWindowOpenHandler() {}, executeJavaScript: async () => {},
      });
      windows.push(this);
    }
    isDestroyed() { return false; }
    isFocused() { return false; }
    isMinimized() { return false; }
    show() {} focus() {}
    async loadURL(url) { this.webContents.mainFrame.url = url; this.webContents.emit('did-finish-load'); }
  }
  class NativeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); calls.push(['native-notification', options]); }
    show() { calls.push('native-notification-show'); }
    close() {}
  }
  class Server {
    constructor() { this.status = { status: 'ready', owned: true }; }
    onStatusChange() {}
    async start() { return this.status; }
    async stopForQuit() {}
  }
  const env = { HOME: `${root}/home`, RHYTHM_SHELL_USER_DATA: userData,
    ...(synthetic ? { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: `${root}/manifest.json` } : {}) };
  const processBoundary = Object.assign(new EventEmitter(), {
    argv: [], env, resourcesPath: `${root}/Resources`, arch: 'arm64', platform: 'darwin',
    cwd: () => root, getuid: () => 501,
    stdout: { write() {} }, stderr: { write(value) { calls.push(['stderr', value]); } },
    exit(code) { calls.push(['process-exit', code]); },
  });
  const file = new URL('../src/main.mjs', import.meta.url);
  const context = createContext({ process: processBoundary, Buffer, URL, Response, console,
    setTimeout, clearTimeout, TextDecoder, AbortSignal,
    fetch: async (url) => {
      const sessionId = new URL(url).pathname.match(/^\/agent-sessions\/([^/]+)$/)?.[1];
      if (sessionId) {
        calls.push(['notification-session-lookup', sessionId]);
        return new Response(JSON.stringify({ session: { id: sessionId, name: 'Invented session' }, messages: [],
          transcriptPage: { hasMore: false, nextCursor: null } }));
      }
      return { ok: true, json: async () => ({ user: { id: 123, email: 'actor@example.invalid' } }) };
    },
  });
  const module = new SourceTextModule(await readFile(file, 'utf8'), {
    context, initializeImportMeta(meta) { meta.url = file.href; meta.dirname = '/virtual/app/src'; },
  });
  const noHost = () => ({ disposeCurrent: async () => {}, dispose: async () => {} });
  await module.link(async (name) => {
    let values;
    if (name === 'electron') values = {
      app, BrowserWindow: Window, Notification: NativeNotification,
      ipcMain: { on: (key, fn) => listeners.set(key, fn), handle: (key, fn) => handlers.set(key, fn) },
      net: {}, protocol: { registerSchemesAsPrivileged() {}, handle() {} }, safeStorage,
      session: { defaultSession: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
      shell: { openExternal: async (url) => { calls.push(['external-open', url]); } },
      dialog: { showErrorBox(...args) { calls.push(['error-dialog', ...args]); }, showMessageBox: async () => ({ response: 1 }) },
    };
    else if (name === './agent-server.mjs') values = {
      AgentServerService: Server, AGENT_SERVER_BASE_URL: 'http://127.0.0.1:4098', AGENT_SERVER_ENGINE_PORT: 4097,
      electronDbPath: () => `${root}/rhythm.db`, legacyFlutterDbPath: () => '/operator/rhythm.db',
      loadQualificationSyntheticActor: () => actor,
    };
    else if (name === './qualification-model-loan.mjs') values = { armQualificationModelLoanDeadline() {} };
    else if (name === './qualification-hermes-runtime.mjs') values = {
      isolateQualificationKeychain,
      qualificationHermesHostOptions: () => ({ childHome: `${root}/home`, hermesHome: `${root}/hermes-home` }),
    };
    else if (name === './native-dayflow-production-host.mjs') values = {
      RHYTHM_BUNDLE_IDENTIFIER: 'com.rhythm.desktop',
      registerNativeDayflowProductionHost: () => ({ ...noHost(), runModal: (fn) => fn(), bindWindow() {}, windowReady() {},
        startNotifications() { calls.push('native-dayflow-notification-bridge'); } }),
    };
    else if (name === './dayflow-desktop.mjs') values = {
      ...dayflowDesktop,
      createDayflowDesktopHost: (options) => dayflowDesktop.createDayflowDesktopHost({ ...options,
        validateArtifact: async ({ appRoot }) => ({ root: appRoot, version: 'test', build: 'test', identifier: 'test.dayflow' }) }),
    };
    else if (name === './hermes-server.mjs') values = { createHermesSupervisor: () => ({ getStatus: () => ({ state: 'disabled' }), onStatus() {}, async stop() {} }) };
    else if (name === './hermes-view.mjs') values = { registerHermesView: noHost, bindHermesViewSupervisor() {} };
    else if (name === './hermes-accounts-auth.mjs') values = { createAccountsAuthState: () => ({
      getSnapshot: () => ({ authenticated: true, userId: '123' }), signIn: async () => true, documentChanged() {},
    }) };
    else if (name === './hermes-agent-bridge.mjs') values = { createAgentBridgeHost: () => ({ dispose: async () => {} }) };
    else if (name === './open-design-view.mjs') values = { registerOpenDesignView: noHost };
    else if (name === './colony-host.mjs') values = { registerColonyHost: () => ({ ...noHost(), activateProfile: async () => {} }) };
    else if (name === './production-api-config.mjs') values = {
      createProductionApiConfig: () => ({ load: () => 'https://example.invalid' }), createProductionApiSetHandler: () => () => {},
    };
    else if (name === './manual-workstreams-preference.mjs') values = {
      createManualWorkstreamsPreference: () => ({ load: () => false }), manualWorkstreamsPreferenceStatus: () => ({}),
    };
    else if (name === 'node:child_process') values = {
      execFile(command, args, _options, callback) { calls.push(['native-command', command, args]); callback(null, { stdout: '', stderr: '' }); },
    };
    else if (name === 'node:fs') values = {
      ...await import(name), existsSync: () => true,
      readFileSync: () => JSON.stringify({ fixtureRoot: root, syntheticActor: {} }),
      lstatSync: () => { throw Object.assign(new Error('absent virtual file'), { code: 'ENOENT' }); },
    };
    else if (name === 'node:fs/promises') values = {
      ...await import(name), readFile: async () => { throw Object.assign(new Error('absent virtual file'), { code: 'ENOENT' }); },
      mkdir: async () => {}, rm: async () => {}, writeFile: async () => {},
    };
    else values = { ...await import(name.startsWith('.') ? new URL(name, file).href : name) };
    return new SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  app.emit('will-finish-launching');
  finishReady();
  for (let count = 0; count < 20 && !windows.length; count++) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(windows.length, 1, JSON.stringify(calls));
  const contents = windows[0].webContents;
  return { calls, handlers, listeners, safeStorage, event: { sender: contents, senderFrame: contents.mainFrame } };
}

test('qualification coexistence: fixture userData precedes the single-instance lock', async () => {
  // Bug: taking the lock first contacts the operator profile or creates its lock files.
  const { calls } = await qualificationMain();
  const redirect = calls.findIndex((call) => call[0] === 'setPath' && call[1] === 'userData');
  const lock = calls.findIndex((call) => call[0] === 'single-instance-lock');
  assert.ok(redirect >= 0 && lock > redirect);
  assert.equal(calls[lock][1], '/private/tmp/invented-coexistence/electron-user-data');
  assert.ok(!calls.includes('protocol-registration'));
});

test('qualification coexistence: Electron safeStorage never reaches the real Keychain', async () => {
  // Bug: embedded hosts can import safeStorage directly and bypass the auth adapter.
  const { calls, safeStorage } = await qualificationMain();
  assert.equal(safeStorage.isEncryptionAvailable(), false);
  assert.throws(() => safeStorage.encryptString('invented'), /Qualification keychain unavailable/);
  assert.throws(() => safeStorage.decryptString(Buffer.alloc(0)), /Qualification keychain unavailable/);
  assert.ok(!calls.some((call) => typeof call === 'string' && call.startsWith('keychain-')));
});

test('qualification coexistence: arming a chat never prompts for OS notification permission', async () => {
  // Bug: the first chat arm displays a permission primer under the operator's bundle identity.
  const { calls, listeners, event } = await qualificationMain();
  listeners.get('rhythm:agent-notifications:sync')(event, { v: 1, type: 'arm', sessionId: 'invented-session' });
  assert.equal(calls.filter((call) => call[0] === 'native-notification').length, 0);
});

test('qualification coexistence: fixture push never displays an OS notification', async () => {
  // Bug: a sandbox model's notify tool produces a real macOS banner alongside the operator's app.
  const { calls, listeners, event } = await qualificationMain();
  listeners.get('rhythm:agent-notifications:sync')(event, { v: 1, type: 'push', id: 7, title: 'Invented', body: 'Fixture only' });
  assert.equal(calls.filter((call) => call[0] === 'native-notification').length, 0);
});

test('qualification coexistence: pending fixture approval never displays an OS notification', async () => {
  // Bug: approval snapshots bypass the agent-notification route and show a real banner.
  const { calls, listeners, event } = await qualificationMain();
  listeners.get('rhythm:approval-notifications:sync')(event, [{ id: 'invented-approval', sessionId: 'invented-session', status: 'pending' }]);
  assert.equal(calls.filter((call) => call[0] === 'native-notification').length, 0);
});

test('qualification coexistence: looked-up completion and permission asks never display OS notifications', async () => {
  // Bug: asynchronous session lookups bypass the push/approval guards and display native banners.
  const { calls, listeners, event } = await qualificationMain();
  const sync = listeners.get('rhythm:agent-notifications:sync');
  sync(event, { v: 1, type: 'completion', sessionId: 'invented-session' });
  sync(event, { v: 1, type: 'ask', family: 'permission', sessionId: 'invented-session', requestId: 'invented-request' });
  for (let count = 0; count < 5; count++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter((call) => call[0] === 'notification-session-lookup').length, 2);
  assert.equal(calls.filter((call) => call[0] === 'native-notification').length, 0);
});

test('qualification coexistence: startup does not register the native Dayflow notification bridge', async () => {
  // Bug: a second com.rhythm.desktop process participates in device-wide notification routing.
  const { calls } = await qualificationMain();
  assert.ok(!calls.includes('native-dayflow-notification-bridge'));
});

test('qualification coexistence: external Dayflow Open never invokes LaunchServices', async () => {
  // Bug: open -a may reuse/focus the real Dayflow app even when the selected bundle is fixture-owned.
  const { calls, handlers, event } = await qualificationMain();
  const result = await handlers.get(dayflowDesktop.DAYFLOW_DESKTOP_CHANNELS.open)(event);
  assert.equal(calls.filter((call) => call[0] === 'native-command').length, 0);
  assert.notEqual(result.status, 'ready', 'A refused external launch must not report success');
});

test('qualification coexistence: ordinary launches retain notification and explicit external-Dayflow actions', async () => {
  // Regression caught: a qualification fix disables the same actions for ordinary user launches.
  const { calls, listeners, handlers, event } = await qualificationMain({ synthetic: false });
  listeners.get('rhythm:agent-notifications:sync')(event, { v: 1, type: 'arm', sessionId: 'invented-session' });
  listeners.get('rhythm:agent-notifications:sync')(event, { v: 1, type: 'push', id: 7, title: 'Invented', body: 'Fixture only' });
  listeners.get('rhythm:approval-notifications:sync')(event, [{ id: 'invented-approval', sessionId: 'invented-session', status: 'pending' }]);
  assert.equal(calls.filter((call) => call[0] === 'native-notification').length, 3);
  assert.ok(calls.includes('native-dayflow-notification-bridge'));
  const result = await handlers.get(dayflowDesktop.DAYFLOW_DESKTOP_CHANNELS.open)(event);
  assert.equal(calls.filter((call) => call[0] === 'native-command').length, 1);
  assert.equal(result.status, 'ready');
});
