import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import test from 'node:test';

const API_BASE = 'https://disposable-auth.example';

// Loads the real main-process module; Electron and the browser OAuth handoff are the only fake boundaries.
async function launchMainFixture(t, Notification) {
  const directory = await mkdtemp(join(tmpdir(), 'rhythm-gap-logout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const handlers = new Map();
  const listeners = new Map();
  const windows = [];
  const logins = [];
  let quits = 0;
  let resolveInitialWindow;
  const initialWindow = new Promise((resolve) => { resolveInitialWindow = resolve; });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    getPath: () => directory,
    getVersion: () => 'test',
    getLoginItemSettings: () => ({ openAtLogin: false }),
    getApplicationNameForProtocol: () => '',
    requestSingleInstanceLock: () => true,
    isReady: () => false,
    setLoginItemSettings() {},
    setPath() {},
    whenReady: async () => {},
    quit() { quits += 1; },
    exit() {},
  });

  class Window extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.focuses = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: '' },
        getURL: () => this.webContents.mainFrame.url,
        isDestroyed: () => this.destroyed,
        send() {},
        setWindowOpenHandler() {},
        executeJavaScript: async () => {},
      });
      windows.push(this);
    }

    static fromWebContents(contents) { return windows.find((window) => window.webContents === contents); }
    static getAllWindows() { return windows.filter((window) => !window.destroyed); }

    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    restore() {}
    focus() { this.focuses += 1; }
    destroy() {
      this.destroyed = true;
      this.webContents.emit('destroyed');
      if (windows.every((window) => window.destroyed)) app.emit('window-all-closed');
    }
    async loadURL(url) {
      this.webContents.emit('did-start-navigation', {}, url, false, true);
      this.webContents.mainFrame = { url };
      this.webContents.emit('did-finish-load');
      resolveInitialWindow?.();
      resolveInitialWindow = undefined;
    }
  }

  class Server {
    status = { status: 'ready', owned: false };
    onStatusChange() {}
    async start() { return this.status; }
    async stopForQuit() {}
  }

  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString(),
  };
  const context = createContext({
    AbortSignal,
    Buffer,
    Headers,
    Response,
    URL,
    console,
    fetch: async () => new Response(''),
    process: Object.assign(new EventEmitter(), {
      arch: process.arch,
      argv: [],
      cwd: () => directory,
      env: { RHYTHM_PRODUCTION_API_URL: API_BASE },
      getuid: () => process.getuid(),
      platform: 'darwin',
      resourcesPath: join(directory, 'Resources'),
      stderr: { on() {}, write() {} },
      stdout: { on() {} },
    }),
  });
  const mainUrl = new URL('../src/main.mjs', import.meta.url);
  const module = new SourceTextModule(await readFile(mainUrl, 'utf8'), {
    context,
    initializeImportMeta(meta) {
      meta.url = mainUrl.href;
      meta.dirname = directory;
    },
  });
  await module.link(async (name) => {
    let values;
    if (name === 'electron') {
      values = {
        app,
        BrowserWindow: Window,
        dialog: { showErrorBox() {} },
        ipcMain: {
          on: (channel, handler) => listeners.set(channel, handler),
          handle: (channel, handler) => handlers.set(channel, handler),
          removeHandler: (channel) => handlers.delete(channel),
        },
        net: {},
        Notification,
        protocol: { handle() {}, registerSchemesAsPrivileged() {} },
        safeStorage,
        session: { defaultSession: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {} }) },
        shell: { openExternal() {} },
      };
    } else if (name === './agent-server.mjs') {
      values = {
        AGENT_SERVER_BASE_URL: 'http://127.0.0.1:4001',
        AGENT_SERVER_ENGINE_PORT: 4096,
        AgentServerService: Server,
        electronDbPath: () => join(directory, 'electron.db'),
        legacyFlutterDbPath: () => join(directory, 'legacy.db'),
        loadQualificationSyntheticActor: () => null,
      };
    } else if (name === './desktop-google-oauth.mjs') {
      values = { runDesktopGoogleOAuth: (options) => new Promise((resolve) => logins.push({ options, resolve })) };
    } else if (name === './hermes-server.mjs') {
      values = { createHermesSupervisor: () => ({ getStatus: () => ({ state: 'disabled', port: 9121, url: 'http://127.0.0.1:9121' }), onStatus() {}, async start() {}, async stop() {} }) };
    } else if (name === './human-approval-main-signer.mjs') {
      values = { capability: async () => 'fixture-capability', signDecision: async () => ({ signature: 'fixture-signature' }) };
    } else {
      values = { ...await import(name.startsWith('.') ? new URL(name, mainUrl).href : name) };
      if (name === 'node:fs') values.existsSync = () => true;
    }
    return new SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  await initialWindow;

  return {
    current: () => windows.at(-1),
    event: () => {
      const window = windows.at(-1);
      return { sender: window.webContents, senderFrame: window.webContents.mainFrame };
    },
    invoke: (channel, ...args) => {
      const window = windows.at(-1);
      return handlers.get(channel)({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, ...args);
    },
    listeners,
    logins,
    quits: () => quits,
    windows,
  };
}

test('logout removes a prior identity\'s pending approval callback before a new identity signs in', async (t) => {
  // Regression: a logout that retained an old approval callback could route prior-user work into the reauthenticated shell.
  const notifications = [];
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor() {
      super();
      this.closed = false;
      notifications.push(this);
    }
    close() { this.closed = true; this.emit('close'); }
    show() {}
  }
  const fixture = await launchMainFixture(t, Notification);
  const event = () => fixture.event();
  const signIn = (token, id) => {
    const pending = fixture.invoke('rhythm:auth:google-sign-in');
    fixture.logins.at(-1).resolve({ sessionToken: token, user: { id } });
    return pending;
  };

  await signIn('disposable-token-A', 101);
  const firstWindow = fixture.current();
  fixture.listeners.get('rhythm:approval-notifications:sync')(event(), [{
    id: 'approval-A', sessionId: 'session-A', status: 'pending',
  }]);
  assert.equal(notifications.length, 1, 'the signed-in A renderer can surface its pending approval');
  const staleApprovalClick = notifications[0].listeners('click')[0];

  await fixture.invoke('rhythm:auth:logout');
  assert.equal(firstWindow.destroyed, true, 'logout replaces the old renderer rather than retaining its identity state');
  assert.equal(fixture.quits(), 0, 'logout must keep the application process open');
  assert.equal(notifications[0].closed, true, 'logout closes the old identity\'s pending approval notification');
  assert.equal(await fixture.invoke('rhythm:auth:current-session'), null, 'the replacement renderer starts signed out');

  staleApprovalClick();
  assert.equal(fixture.current().webContents.getURL(), 'rhythm://app/index.html#/agents', 'a prior-user callback cannot navigate the replacement renderer');

  await signIn('disposable-token-B', 202);
  fixture.listeners.get('rhythm:approval-notifications:sync')(event(), [{
    id: 'approval-B', sessionId: 'session-B', status: 'pending',
  }]);
  assert.equal(notifications.length, 2, 'the new identity can surface only its freshly synchronized approval');
  notifications[1].emit('click');
  assert.equal(fixture.current().webContents.getURL(), 'rhythm://app/index.html#/agents?sessionId=session-B&approvalId=approval-B');
  assert.equal((await fixture.invoke('rhythm:auth:current-session')).user.id, 202, 'the recovered app shell exposes only B\'s session');
});
