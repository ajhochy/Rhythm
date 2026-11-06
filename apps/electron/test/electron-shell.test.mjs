// Regression: a permissive asset resolver or preload bridge could expose files or Node APIs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createContext, runInNewContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import test from 'node:test';
import {
  AGENT_SERVER_KEYS, AUTH_KEYS, BRIDGE_KEYS, COLONY_VIEW_KEYS, GATEWAY_KEYS,
  DAYFLOW_DESKTOP_KEYS, HERMES_KEYS, HERMES_VIEW_KEYS, HUMAN_APPROVAL_KEYS, UPDATE_KEYS,
} from '../src/security-smoke-receipt.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const shellRoot = resolve(here, '..');
const electron = resolve(shellRoot, 'node_modules/.bin/electron');
let smokeResult;
let saveDialog = async () => ({ canceled: true });

// Execute the real main module; replace only host boundaries, never its flag/lifecycle logic.
// No Electron child, network, screenshot writes, or real runtime ownership in this check.
async function interactiveRuntime(argv, userData = '/fixture/interactive-user-data', selectDirectory = async () => ({ canceled: true, filePaths: [] }), autoQuit = true, qualification = null, isolation = null) {
  const calls = [], windows = [], handlers = new Map(), paths = new Map(), events = new Map();
  let smokeNetworkFilter;
  const apiBase = qualification ? 'http://127.0.0.1:4098' : 'http://127.0.0.1:4001';
  const actor = qualification ? { fixtureRoot: qualification.fixtureRoot, ownerUserId: 7,
    token: 'a'.repeat(64), sandboxPorts: { api: 4098, engine: 4097, gateway: 4099, relay: 4100 } } : null;
  const manifestPath = actor ? resolve(actor.fixtureRoot, 'manifest.json') : null;
  let reportWindowReady;
  const windowReady = new Promise((ready) => { reportWindowReady = ready; });
  const processBoundary = Object.assign(new EventEmitter(), {
    argv, env: { RHYTHM_LIVE_API_URL: 'http://127.0.0.1:4098', RHYTHM_LIVE_ENGINE_URL: 'http://127.0.0.1:4097', ...(userData ? { RHYTHM_SHELL_USER_DATA: userData } : {}) },
    ...(actor ? { getuid: () => 501 } : {}),
    resourcesPath: '/fixture/Resources', arch: 'arm64',
    cwd: () => '/fixture', stderr: { write: (message) => calls.push(message) },
  });
  if (manifestPath) processBoundary.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST = manifestPath;
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, setPath: (key, value) => paths.set(key, value), getPath: (key) => { isolation?.calls.push(['getPath', key]); return paths.get(key) ?? '/default-user-data'; },
    requestSingleInstanceLock: () => { calls.push(['lock', paths.get('userData')]); return true; },
    isReady: () => false, whenReady: async () => {}, getVersion: () => 'test',
    quit: () => calls.push('quit'), exit: (code) => calls.push(['exit', code]),
  });
  class Server {
    constructor() {
      calls.push('construct');
      this.status = actor ? { status: 'ready', owned: true } : { status: 'stopped' };
    }
    onStatusChange() { calls.push('subscribe'); }
    async start() { calls.push('start'); return this.status; }
    async restart() { calls.push('restart-agent'); return { ok: true }; }
    async stopGracefully() { calls.push('stop'); }
    async stopForQuit() { calls.push('stop'); }
  }
  class Window extends EventEmitter {
    constructor(options) { super();
      this.options = options; windows.push(this);
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: { url: 'rhythm://app/index.html#/agents' }, isDestroyed: () => false, send() {}, setWindowOpenHandler() {}, executeJavaScript: async () => {} });
    }
    static fromWebContents(contents) { return windows.find((window) => window.webContents === contents) ?? null; }
    isDestroyed() { return false; }
    async loadURL(url) { isolation?.calls.push('load-window'); this.url = url; this.webContents.emit('did-finish-load'); reportWindowReady(); }
  }
  const file = new URL('../src/main.mjs', import.meta.url);
  const context = createContext({ process: processBoundary, URL, Response, console,
    ...(actor ? { fetch: async (url) => {
      assert.equal(url, `${apiBase}/auth/me`);
      return Response.json({ user: { id: actor.ownerUserId, email: 'save-fixture@example.invalid' } });
    } } : {}),
  });
  const exportValues = (values) => new SyntheticModule(Object.keys(values), function () {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { context });
  const module = new SourceTextModule(await readFile(file, 'utf8'), { context, initializeImportMeta(meta) { meta.url = file.href; meta.dirname = '/fixture'; } });
  await module.link(async (name) => {
    if (actor && name === './qualification-save-target.mjs') {
      const target = new SourceTextModule(await readFile(new URL(name, file), 'utf8'), { context });
      await target.link(async (dependency) => {
        if (dependency === 'node:fs/promises') return exportValues(qualification.fs);
        assert.equal(dependency, 'node:path');
        return exportValues({ ...await import(dependency) });
      });
      await target.evaluate();
      return target;
    }
    let values;
    if (name === 'electron') values = { app, BrowserWindow: Window, ipcMain: { on: (key, handler) => events.set(key, handler), handle: (key, fn) => handlers.set(key, fn) }, net: { fetch: async (url) => { let response; smokeNetworkFilter?.({ url, method: 'GET' }, (value) => { response = value; }); if (response?.cancel) throw new Error('Fixture session cancelled request'); throw new Error('Unexpected Electron net request'); } }, Notification: {}, protocol: { registerSchemesAsPrivileged() {}, handle() {} }, safeStorage: { isEncryptionAvailable: () => { isolation?.calls.push('safe-storage'); return false; } }, session: { defaultSession: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest: (handler) => { smokeNetworkFilter = handler; isolation?.calls.push('network-filter'); if (isolation) isolation.networkFilter = handler; } } }) }, shell: { openExternal: async (url) => calls.push(['openExternal', url]) }, dialog: { showOpenDialog: selectDirectory, showSaveDialog: (...args) => (qualification?.showSaveDialog ?? saveDialog)(...args), showErrorBox: () => calls.push('ownership-error'), showMessageBox: async () => { calls.push('migration'); return { response: 1 }; } } };
    else if (isolation && name === './human-approval-main-signer.mjs') values = { capability: async () => { isolation.calls.push('signer'); throw new Error('unexpected signer'); }, signDecision: async () => { isolation.calls.push('signer'); throw new Error('unexpected signer'); } };
    else if (isolation && name === './native-dayflow-production-host.mjs') values = { RHYTHM_BUNDLE_IDENTIFIER: 'com.ajhochhalter.rhythm', registerNativeDayflowProductionHost: (options) => { isolation.native = options; return { bindWindow() {}, windowReady() {}, runModal: (run) => run(), startNotifications: () => isolation.calls.push('native-notifications'), dispose() {}, disposeCurrent() {} }; } };
    else if (isolation && name === './colony-host.mjs') values = { registerColonyHost: (options) => { isolation.colony = options; return { activateProfile: async () => isolation.calls.push('activate-colony'), dispose() {} }; } };
    else if (name === './agent-server.mjs') values = { AgentServerService: Server, AGENT_SERVER_BASE_URL: apiBase,
      AGENT_SERVER_ENGINE_PORT: actor ? 4097 : 4096, electronDbPath: () => '/fixture/electron.db',
      legacyFlutterDbPath: () => '/fixture/legacy.db', loadQualificationSyntheticActor: () => actor };
    else if (name === './hermes-server.mjs') values = { createHermesSupervisor: () => ({ getStatus: () => ({ state: 'disabled', port: 9121, url: 'http://127.0.0.1:9121' }), onStatus() {}, async start() {}, async stop() {} }) };
    else if (name === './production-api-config.mjs') values = { createProductionApiConfig: () => ({ load: () => 'https://example.invalid' }), createProductionApiSetHandler: () => () => {} };
    else if (actor && name === './colony-host.mjs') values = { registerColonyHost: () => ({ activateProfile: async () => {}, dispose: async () => {} }) };
    else {
      values = { ...await import(name.startsWith('.') ? new URL(name, file).href : name) };
      if (isolation && name === 'node:os') values.userInfo = () => { isolation.calls.push('os-user-info'); return { homedir: '/forbidden/native-home' }; };
      if (name === 'node:fs') {
        values.existsSync = (path) => path !== '/fixture/electron.db';
        if (actor) values.readFileSync = (path) => {
          assert.equal(path, manifestPath);
          return '{}';
        };
      }
      if (actor && name === 'node:fs/promises') {
        values.writeFile = async () => { throw new Error('Qualification Save used the ordinary writer'); };
      }
    }
    return exportValues(values);
  });
  await module.evaluate();
  let readinessTimeout;
  try {
    await Promise.race([
      windowReady,
      new Promise((_, reject) => { readinessTimeout = setTimeout(() => reject(new Error('Synthetic main window did not finish loading')), 2000); }),
    ]);
  } finally { clearTimeout(readinessTimeout); }
  if (autoQuit) {
    app.emit('before-quit', { preventDefault: () => calls.push('prevent-quit') });
    await new Promise((done) => setImmediate(done));
  }
  return { app, calls, windows, handlers, paths, processBoundary, events };
}

test('interactive-runtime-c1: interactive smoke keeps the visible normal route', async () => {
  const result = await interactiveRuntime(['--interactive-smoke', '--allow-test-runtime-ports']);
  assert.deepEqual(result.calls[0], ['lock', '/fixture/interactive-user-data']);
  assert.ok(result.calls.includes('prevent-quit'));
  assert.ok(result.calls.includes('quit'));
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].options.show, true);
  assert.equal(result.windows[0].url, 'rhythm://app/index.html#/agents');
});

test('interactive-runtime-c2: interactive smoke leaves the external runtime unowned while Hermes has shutdown hooks', async () => {
  const result = await interactiveRuntime(['--interactive-smoke', '--allow-test-runtime-ports']);
  assert.deepEqual(result.calls[0], ['lock', '/fixture/interactive-user-data']);
  assert.ok(!result.calls.includes('construct'));
  assert.ok(!result.calls.includes('start'));
  assert.ok(!result.calls.includes('stop'));
  assert.ok(result.calls.includes('prevent-quit'));
  assert.ok(result.calls.includes('quit'));
  assert.equal(result.processBoundary.listenerCount('SIGINT'), 1);
  assert.equal(result.processBoundary.listenerCount('SIGTERM'), 1);
  assert.equal(result.handlers.get('rhythm:agent-server:status')().status, 'stopped');
});

test('interactive-runtime-c3: explicit userData required before lock; alternate ports need both flags', async () => {
  await assert.rejects(interactiveRuntime(['--interactive-smoke', '--allow-test-runtime-ports'], ''), /RHYTHM_SHELL_USER_DATA/);
  await assert.rejects(interactiveRuntime(['--interactive-smoke', '--allow-test-runtime-ports'], 'relative-path'), /RHYTHM_SHELL_USER_DATA/);
  for (const argv of [[], ['--allow-test-runtime-ports'], ['--interactive-smoke'], ['--interactive-smoke', '--allow-test-runtime-ports'], ['--smoke'], ['--smoke', '--allow-test-runtime-ports']]) {
    const result = await interactiveRuntime(argv);
    const override = argv.includes('--allow-test-runtime-ports') && (argv.includes('--interactive-smoke') || argv.includes('--smoke'));
    assert.equal(result.processBoundary.env.RHYTHM_LIVE_API_URL, `http://127.0.0.1:${override ? 4098 : 4001}`, argv.join(' '));
    assert.equal(result.processBoundary.env.RHYTHM_LIVE_ENGINE_URL, `http://127.0.0.1:${override ? 4097 : 4096}`, argv.join(' '));
  }
});

test('interactive-runtime-c4: production still owns lifecycle; automated smoke stays hidden and unowned', async () => {
  const production = await interactiveRuntime([]);
  for (const call of ['construct', 'subscribe', 'migration', 'start', 'stop', 'prevent-quit']) assert.ok(production.calls.includes(call), call);
  assert.equal(production.windows[0].options.show, true);
  assert.equal(production.processBoundary.listenerCount('SIGTERM'), 1);
  const smoke = await interactiveRuntime(['--smoke']);
  assert.equal(smoke.windows[0].options.show, false);
  for (const call of ['start', 'stop', 'migration', 'prevent-quit']) assert.ok(!smoke.calls.includes(call), call);
});

test('1555:electron-local-runtime-restart-ipc:5 preload exposes a frozen restart capability', async () => {
  let bridge;
  const calls = [];
  runInNewContext(await readFile(resolve(shellRoot, 'src/preload.cjs'), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'rhythmShell'); bridge = value; } },
        ipcRenderer: { on() {}, sendSync: () => 'https://example.invalid', invoke: async (...args) => { calls.push(args); return '/selected/project'; } },
      };
    },
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {} },
  });
  assert.deepEqual(Object.keys(bridge), BRIDGE_KEYS);
  assert.equal(Object.isFrozen(bridge), true);
  assert.deepEqual(Object.keys(bridge.agentServer), AGENT_SERVER_KEYS);
  assert.equal(Object.isFrozen(bridge.agentServer), true);
  assert.equal(await bridge.selectDirectory({ properties: ['openFile'] }), '/selected/project');
  assert.deepEqual(calls, [['shell:select-directory']]);
});

test('Dayflow preload exposes exactly a frozen zero-payload capability bridge', async () => {
  let bridge;
  const calls = [];
  runInNewContext(await readFile(resolve(shellRoot, 'src/preload.cjs'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } },
      ipcRenderer: { on() {}, send() {}, sendSync: () => 'https://example.invalid', invoke: async (...args) => { calls.push(args); return { status: 'unavailable', code: 'BRIDGE_UNAVAILABLE' }; } },
    }),
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {}, dispatchEvent() {} },
  });
  assert.deepEqual(Object.keys(bridge.dayflowDesktop), DAYFLOW_DESKTOP_KEYS);
  assert.equal(Object.isFrozen(bridge.dayflowDesktop), true);
  await bridge.dayflowDesktop.getDayflowDesktopStatus({ ignored: true });
  await bridge.dayflowDesktop.openDayflowDesktop(undefined, 'ignored');
  assert.deepEqual(calls, [['dayflow-desktop:get-status'], ['dayflow-desktop:open']]);
});

test('task-safe-external-links-c2: preload exposes only openExternal to one IPC channel on bridge version 7', async () => {
  let bridge;
  const calls = [];
  runInNewContext(await readFile(resolve(shellRoot, 'src/preload.cjs'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } },
      ipcRenderer: { on() {}, send() {}, sendSync: () => 'https://example.invalid', invoke: async (...args) => { calls.push(args); } },
    }),
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {}, dispatchEvent() {} },
  });
  assert.equal(bridge.version, 7);
  assert.equal(typeof bridge.openExternal, 'function');
  await bridge.openExternal('https://example.com/path');
  assert.deepEqual(calls, [['rhythm:shell:open-external', 'https://example.com/path']]);
  assert.deepEqual(Object.keys(bridge), BRIDGE_KEYS);
  assert.equal(Object.isFrozen(bridge), true);
});

test('task-safe-external-links-c3: main canonicalizes credential-free HTTP URLs and rejects malformed payloads before dispatch', async () => {
  const runtime = await interactiveRuntime(['--interactive-smoke'], undefined, undefined, false);
  const owner = runtime.windows[0];
  const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
  const handler = runtime.handlers.get('rhythm:shell:open-external');
  assert.equal(typeof handler, 'function');
  await handler(event, 'HTTPS://Example.COM:443/a/../guide?q=1#start');
  assert.deepEqual(runtime.calls.filter(Array.isArray).at(-1), ['openExternal', 'https://example.com/guide?q=1#start']);
  await handler(event, 'http://Example.COM:80/plain');
  assert.deepEqual(runtime.calls.filter(Array.isArray).at(-1), ['openExternal', 'http://example.com/plain']);
  const dispatched = runtime.calls.filter((call) => Array.isArray(call) && call[0] === 'openExternal').length;
  for (const payload of ['', 'x'.repeat(4097), 'not a url', 'https:example.com', ' https://example.com', 'https://example.com/\nnext', 'https://user@example.com', 'https://:secret@example.com', 'javascript:alert(1)', 'file:///tmp/a', 'data:text/plain,a', 'rhythm://settings']) {
    await assert.rejects(handler(event, payload), /Invalid external URL/);
  }
  await assert.rejects(handler(event, 'https://example.com', 'extra'), /Invalid external URL/);
  await assert.rejects(handler(event, { url: 'https://example.com' }), /Invalid external URL/);
  assert.equal(runtime.calls.filter((call) => Array.isArray(call) && call[0] === 'openExternal').length, dispatched);
  runtime.app.emit('before-quit', { preventDefault() {} });
  await new Promise((done) => setImmediate(done));
});

test('task-safe-external-links-c8: external dispatch rejects foreign sender, frame, and document ownership', async () => {
  const runtime = await interactiveRuntime(['--interactive-smoke'], undefined, undefined, false);
  const owner = runtime.windows[0];
  const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
  const handler = runtime.handlers.get('rhythm:shell:open-external');
  for (const invalid of [{ sender: {}, senderFrame: event.senderFrame }, { ...event, senderFrame: { url: event.senderFrame.url } }, { ...event, senderFrame: undefined }]) {
    await assert.rejects(handler(invalid, 'https://example.com'), /denied/);
  }
  for (const url of ['https://example.invalid', 'rhythm://other/index.html', 'rhythm-artifact://app/index.html']) {
    event.senderFrame.url = url;
    await assert.rejects(handler(event, 'https://example.com'), /denied/);
  }
  assert.equal(runtime.calls.some((call) => Array.isArray(call) && call[0] === 'openExternal'), false);
  runtime.app.emit('before-quit', { preventDefault() {} });
  await new Promise((done) => setImmediate(done));
});

test('directory-picker: owned native dialog returns only a canonical existing directory or null', async () => {
  const parent = await mkdtemp(resolve(tmpdir(), 'rhythm-directory-picker-'));
  const dir = resolve(parent, 'workspace ');
  await mkdir(dir);
  try {
    let response;
    const dialogs = [];
    const runtime = await interactiveRuntime(['--interactive-smoke'], undefined, async (owner, options) => {
      dialogs.push({ owner, options }); return response;
    });
    const owner = runtime.windows[0];
    const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const handler = runtime.handlers.get('shell:select-directory');
    for (const [result, expected] of [
      [{ canceled: false, filePaths: [dir, '/second'], bookmarks: ['never exposed'] }, await realpath(dir)],
      [{ canceled: true, filePaths: [dir] }, null],
      [{ canceled: false, filePaths: [] }, null],
      [{ canceled: false, filePaths: [''] }, null],
      [{ canceled: false, filePaths: [123] }, null],
    ]) {
      response = result;
      assert.equal(await handler(event), expected);
      assert.equal(dialogs.at(-1).owner, owner);
      assert.deepEqual(JSON.parse(JSON.stringify(dialogs.at(-1).options)), { properties: ['openDirectory', 'createDirectory'] });
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('directory-picker: foreign senders, frames, hosts and payloads cannot open the dialog', async () => {
  let opened = 0;
  const runtime = await interactiveRuntime(['--interactive-smoke'], undefined, async () => { opened++; return { canceled: true, filePaths: [] }; });
  const owner = runtime.windows[0];
  const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
  const handler = runtime.handlers.get('shell:select-directory');
  for (const invalid of [{ sender: {}, senderFrame: event.senderFrame }, { ...event, senderFrame: { url: event.senderFrame.url } }, { ...event, senderFrame: undefined }]) {
    await assert.rejects(handler(invalid), /denied/);
  }
  for (const url of ['https://example.invalid', 'rhythm://other/index.html', 'rhythm-artifact://app/index.html']) {
    event.senderFrame.url = url;
    await assert.rejects(handler(event), /denied/);
  }
  event.senderFrame.url = 'rhythm://app/index.html#/agents';
  await assert.rejects(handler(event, { properties: ['openFile'] }), /Invalid IPC payload/);
  owner.isDestroyed = () => true;
  await assert.rejects(handler(event), /owner unavailable/);
  assert.equal(opened, 0);
});

test('directory-selection: owned host canonicalizes only the directory returned by the native picker', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'rhythm-directory-validation-'));
  try {
    const file = resolve(dir, 'not-a-directory.txt');
    await writeFile(file, 'fixture', 'utf8');
    let selected = dir;
    let canceled = false;
    const runtime = await interactiveRuntime(
      ['--interactive-smoke'],
      undefined,
      async () => ({ canceled, filePaths: selected ? [selected] : [] }),
    );
    const owner = runtime.windows[0];
    const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const handler = runtime.handlers.get('shell:select-directory');

    assert.equal(await handler(event), await realpath(dir));
    selected = file;
    assert.equal(await handler(event), null);
    selected = resolve(dir, 'missing');
    assert.equal(await handler(event), null);
    canceled = true;
    assert.equal(await handler(event), null);
    await assert.rejects(handler(event, dir), /Invalid IPC payload/);
    await assert.rejects(handler({ sender: {}, senderFrame: event.senderFrame }), /denied/);
    runtime.app.emit('before-quit', { preventDefault() {} });
    await new Promise((done) => setImmediate(done));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('save-file: owned document saves text only where the native dialog points, with a sanitized suggested name', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'rhythm-save-file-'));
  try {
    const dialogs = [];
    saveDialog = async (owner, options) => { dialogs.push({ owner, options }); return { canceled: false, filePath: resolve(dir, 'picked.html') }; };
    const runtime = await interactiveRuntime(['--interactive-smoke'], undefined, undefined, false);
    const owner = runtime.windows[0];
    const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
    const handler = runtime.handlers.get('shell:save-file');
    assert.equal(await handler(event, { suggestedName: '../../Week 4/run.html', contents: '<h1>Report</h1>' }), resolve(dir, 'picked.html'));
    assert.equal(await readFile(resolve(dir, 'picked.html'), 'utf8'), '<h1>Report</h1>');
    assert.equal(dialogs[0].owner, owner);
    assert.equal(dialogs[0].options.defaultPath, resolve('/default-user-data', '-..-Week 4-run.html'));
    assert.deepEqual(JSON.parse(JSON.stringify(dialogs[0].options.filters)), [{ name: 'HTML', extensions: ['html'] }]);
    saveDialog = async () => ({ canceled: true, filePath: resolve(dir, 'never.md') });
    assert.equal(await handler(event, { suggestedName: 'run.md', contents: '# r' }), null);
    for (const [payload, extra] of [
      [undefined, []], ['run.html', []], [{ suggestedName: 'run.exe', contents: 'x' }, []], [{ suggestedName: 'run.html' }, []],
      [{ suggestedName: 'run.html', contents: 'x', path: '/etc/passwd' }, []], [{ suggestedName: 'run.html', contents: 'x' }, ['/tmp/x']],
      [{ suggestedName: 'run.html', contents: 'x'.repeat(20 * 1024 * 1024 + 1) }, []],
    ]) await assert.rejects(handler(event, payload, ...extra), /Invalid IPC payload/);
    event.senderFrame.url = 'https://example.invalid';
    await assert.rejects(handler(event, { suggestedName: 'run.html', contents: 'x' }), /denied/);
    event.senderFrame.url = 'rhythm://app/index.html#/tools/deep-research';
    saveDialog = async (window) => { window.webContents.mainFrame.url = 'https://example.invalid'; return { canceled: false, filePath: resolve(dir, 'stale.html') }; };
    await assert.rejects(handler(event, { suggestedName: 'run.html', contents: 'x' }), /denied/);
    await assert.rejects(readFile(resolve(dir, 'stale.html')), /ENOENT/);
  } finally {
    saveDialog = async () => ({ canceled: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test('save-file: synthetic launches admit only one exact private path before opening the panel', async (t) => {
  // Main and its save target execute in the VM. Host services are stubs, and
  // the fixture paths and files exist only in memory.
  const fixtureRoot = '/private/tmp/rhythm-ai-fixture-SaVe01';
  const directory = resolve(fixtureRoot, 'qualification-native-saves');
  const expected = resolve(directory, 'report.md');
  const files = new Map();
  const dialogs = [];
  let directoryPresent = false;
  let selectedPath = null;
  let beforeWrite;
  const qualification = {
    fixtureRoot,
    showSaveDialog: async (owner, options) => {
      dialogs.push({ owner, options });
      return { canceled: selectedPath === null, filePath: selectedPath };
    },
    fs: {
      async lstat(file) {
        assert.ok(file === directory || file === expected);
        if (file === directory && directoryPresent) {
          return { isDirectory: () => true, isSymbolicLink: () => false, uid: 501, mode: 0o700, dev: 1, ino: 2 };
        }
        if (files.has(file)) return {};
        throw Object.assign(new Error('Missing virtual path'), { code: 'ENOENT' });
      },
      async realpath(file) {
        assert.equal(file, directory);
        beforeWrite?.();
        return file;
      },
      async writeFile(file, contents, options) {
        assert.equal(file, expected);
        assert.equal(options.flag, 'wx');
        assert.equal(options.mode, 0o600);
        assert.equal(options.encoding, 'utf8');
        assert.equal(files.has(file), false);
        files.set(file, Buffer.from(contents, options.encoding));
      },
    },
  };
  const runtime = await interactiveRuntime([], undefined, undefined, false, qualification);
  t.after(async () => {
    runtime.app.emit('before-quit', { preventDefault() {} });
    await new Promise((done) => setImmediate(done));
  });
  const owner = runtime.windows[0];
  const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
  const handler = runtime.handlers.get('shell:save-file');
  const payload = { suggestedName: 'report.md', contents: '# Owned report\nfixturé\n' };
  await assert.rejects(handler(event, payload), /Qualification save directory is unavailable/);
  assert.equal(dialogs.length, 0);

  directoryPresent = true;
  const stale = handler(event, payload);
  owner.webContents.mainFrame = { url: event.senderFrame.url };
  await assert.rejects(stale, /Privileged IPC denied/);
  owner.webContents.mainFrame = event.senderFrame;
  assert.equal(dialogs.length, 0);

  const destroyed = handler(event, payload);
  owner.isDestroyed = () => true;
  await assert.rejects(destroyed, /Save dialog owner unavailable/);
  owner.isDestroyed = () => false;
  assert.equal(dialogs.length, 0);

  selectedPath = resolve(fixtureRoot, 'elsewhere.md');
  await assert.rejects(handler(event, payload), /differs from the admitted target/);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].owner, owner);
  assert.equal(dialogs[0].options.defaultPath, expected);
  assert.equal(files.size, 0);
  selectedPath = expected;
  const expectedDocument = event.senderFrame;
  const showSaveDialog = qualification.showSaveDialog;
  qualification.showSaveDialog = async (...args) => {
    beforeWrite = () => { owner.webContents.mainFrame = { url: expectedDocument.url }; };
    return showSaveDialog(...args);
  };
  await assert.rejects(handler(event, payload), /Privileged IPC denied/);
  assert.equal(files.size, 0);
  beforeWrite = undefined;
  qualification.showSaveDialog = showSaveDialog;
  owner.webContents.mainFrame = expectedDocument;

  assert.equal(await handler(event, payload), expected);
  assert.deepEqual(files.get(expected), Buffer.from(payload.contents, 'utf8'));
  await assert.rejects(handler(event, payload), /Qualification save target already exists/);
  assert.equal(dialogs.length, 3);
});

test('save-file: preload forwards only the name and contents to one channel', async () => {
  let bridge;
  const calls = [];
  runInNewContext(await readFile(resolve(shellRoot, 'src/preload.cjs'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } },
      ipcRenderer: { on() {}, send() {}, sendSync: () => 'https://example.invalid', invoke: async (...args) => { calls.push(args); return '/saved.html'; } },
    }),
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {}, dispatchEvent() {} },
  });
  assert.equal(await bridge.saveFile('run.html', '<p>x</p>', '/etc/passwd'), '/saved.html');
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['shell:save-file', { suggestedName: 'run.html', contents: '<p>x</p>' }]]);
});

test('directory-picker: navigation during selection cannot receive a stale path', async () => {
  const runtime = await interactiveRuntime(['--interactive-smoke'], undefined, async (owner) => {
    owner.webContents.mainFrame.url = 'https://example.invalid';
    return { canceled: false, filePaths: ['/private/project'] };
  });
  const contents = runtime.windows[0].webContents;
  await assert.rejects(runtime.handlers.get('shell:select-directory')({ sender: contents, senderFrame: contents.mainFrame }), /denied/);
});

test('1555:electron-local-runtime-restart-ipc:5 restart IPC accepts only the owned document with no payload', async () => {
  const runtime = await interactiveRuntime([], undefined, undefined, false);
  const owner = runtime.windows[0];
  const event = { sender: owner.webContents, senderFrame: owner.webContents.mainFrame };
  const handler = runtime.handlers.get('rhythm:agent-server:restart');
  assert.equal(typeof handler, 'function');
  assert.deepEqual(await handler(event), { ok: true });
  assert.ok(runtime.calls.includes('restart-agent'));
  await assert.rejects(handler({ sender: {}, senderFrame: event.senderFrame }), /denied/);
  await assert.rejects(handler(event, { force: true }), /Invalid IPC payload/);
  runtime.app.emit('before-quit', { preventDefault() {} });
  await new Promise((done) => setImmediate(done));
});

test('slice-5-c1: resolves only files under the packaged web dist', async () => {
  const { resolveAsset } = await import('../src/policy.mjs');
  assert.equal(resolveAsset('/index.html'), resolve(shellRoot, '../web/dist/index.html'));
  assert.equal(resolveAsset('/../package.json'), null);
  assert.equal(resolveAsset('/missing.js'), null);
});

test('slice-5-c2: rejects unknown hosts, unsupported methods, and malformed protocol paths', async () => {
  const { validateRequest } = await import('../src/policy.mjs');
  assert.equal(validateRequest({ host: 'app', method: 'GET', pathname: '/index.html' }), true);
  for (const request of [
    { host: 'other', method: 'GET', pathname: '/index.html' },
    { host: 'app', method: 'POST', pathname: '/index.html' },
    { host: 'app', method: 'GET', pathname: '/%2e%2e/package.json' },
  ]) assert.equal(validateRequest(request), false);
});

test('slice-5-c3: actual Electron launch loads the local agents route', async () => {
  const result = await smoke();
  assert.equal(result.url, 'rhythm://app/index.html#/agents');
});

test('slice-5-c4: actual preload exposes only frozen versioned lifecycle, gateway configuration, Google auth, human-approval signing, and agent-server status', async () => {
  const result = await smoke();
  assert.deepEqual(result.runtime, { apiBase: 'http://127.0.0.1:4001', engineBase: 'http://127.0.0.1:4096', testOverride: false });
  assert.deepEqual(result.bridge.keys, BRIDGE_KEYS);
  assert.equal(result.bridge.frozen, true);
  assert.deepEqual(result.bridge.gateway.keys, GATEWAY_KEYS);
  assert.equal(result.bridge.gateway.frozen, true);
  assert.deepEqual(result.bridge.gateway.configured, {
    apiBase: true,
    engineBase: true,
    productionApiBase: true,
  });
  assert.deepEqual(result.bridge.gateway.values, {
    apiBase: 'http://127.0.0.1:4001',
    engineBase: 'http://127.0.0.1:4096',
  });
  assert.deepEqual(result.bridge.auth.keys, AUTH_KEYS);
  assert.equal(result.bridge.auth.frozen, true);
  // post-m1-p7-c4e: a narrow, purpose-built surface only — never an arbitrary-sign primitive.
  assert.deepEqual(result.bridge.humanApproval.keys, HUMAN_APPROVAL_KEYS);
  assert.equal(result.bridge.humanApproval.frozen, true);
  assert.deepEqual(result.bridge.agentServer.keys, AGENT_SERVER_KEYS);
  assert.equal(result.bridge.agentServer.frozen, true);
  assert.deepEqual(result.bridge.updates.keys, UPDATE_KEYS);
  assert.equal(result.bridge.updates.frozen, true);
  assert.deepEqual(result.bridge.hermes.keys, HERMES_KEYS);
  assert.equal(result.bridge.hermes.frozen, true);
  assert.deepEqual(result.bridge.hermesView.keys, HERMES_VIEW_KEYS);
  assert.equal(result.bridge.hermesView.frozen, true);
  assert.deepEqual(result.bridge.colonyView.keys, COLONY_VIEW_KEYS);
  assert.equal(result.bridge.colonyView.frozen, true);
  assert.equal(result.bridge.hermes.enabled, process.env.RHYTHM_HERMES_ENABLED !== '0');
  assert.equal(result.bridge.hermes.status.state, process.env.RHYTHM_HERMES_ENABLED === '0' ? 'disabled' : 'stopped');
  assert.equal(result.bridge.hermes.status.url, `http://127.0.0.1:${process.env.RHYTHM_HERMES_PORT ?? '9121'}`);
  assert.equal(result.bridge.nodeExposed, false);
});

test('production repair: alternate local ports require an explicit smoke-only flag', async () => {
  const userData = await mkdtemp(resolve(tmpdir(), 'rhythm-electron-test-ports-'));
  try {
    const output = await runElectron(['.', '--smoke', '--allow-test-runtime-ports'], userData);
    assert.equal(output.code, 0, output.stderr);
    assert.deepEqual(JSON.parse(output.stdout.trim()).runtime, {
      apiBase: 'http://127.0.0.1:4098',
      engineBase: 'http://127.0.0.1:4097',
      testOverride: true,
    });
  } finally {
    await rm(userData, { recursive: true, force: true });
  }
});

test('slice-5-c5: actual shell denies navigation, popups, permissions, and downloads', async () => {
  const result = await smoke();
  assert.deepEqual(result.denials, { navigation: true, popup: true, permission: true, download: true });
  // window.open, <a target=_blank> and a main-frame navigation reach the (smoke-stubbed) system
  // browser; javascript:/file:/custom-scheme/credentialed URLs never do, and no window is spawned.
  assert.deepEqual(result.externalOpens, ['https://example.invalid/', 'https://example.invalid/anchor', 'https://example.invalid/navigate']);
  assert.equal(result.windowCount, 1);
  assert.match(result.url, /^rhythm:\/\/app\//);
  const missing = await runElectron(['.', '--smoke', '--missing-dist']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /requires built web assets/);
});

test('production repair: actual Electron artifact protocol authenticates and executes a sandboxed frame', async () => {
  const userData = await mkdtemp(resolve(tmpdir(), 'rhythm-electron-artifact-'));
  try {
    const output = await runElectron(['.', '--smoke', '--artifact-frame-smoke'], userData);
    assert.equal(output.code, 0, output.stderr);
    const receipt = JSON.parse(output.stdout.trim());
    assert.deepEqual(receipt.artifactFrame, {
      loaded: true,
      protocol: 'rhythm-artifact:',
      navigationBlocked: true,
      bridge: {
        n: 'smoke-nonce',
        id: 'smoke-request',
        ok: true,
        data: { operation: 'list_service_types', data: { marker: 'host-round-trip' } },
      },
      request: {
        url: 'https://api.vcrcapps.com/live-artifacts/00000000-0000-4000-8000-000000000801/render',
        authenticated: true,
      },
    });
  } finally {
    await rm(userData, { recursive: true, force: true });
  }
});

async function smoke() {
  if (smokeResult) return smokeResult;
  const userData = await mkdtemp(resolve(tmpdir(), 'rhythm-electron-shell-'));
  try {
    const output = await runElectron(['.', '--smoke'], userData);
    if (output.code !== 0) throw new Error(`smoke exited ${output.code}: ${output.stderr}`);
    smokeResult = JSON.parse(output.stdout.trim());
    return smokeResult;
  } finally {
    await rm(userData, { recursive: true, force: true });
  }
}

async function runElectron(args, userData, env = {}) {
  // Always redirect userData to a harness-owned temp dir, even for launches that throw before
  // will-quit (e.g. --missing-dist): the app's own cleanup never runs on those paths, and an
  // un-redirected launch would write to ~/Library/Application Support/rhythm-electron-shell.
  const owned = userData ?? (await mkdtemp(resolve(tmpdir(), 'rhythm-electron-smoke-')));
  try {
    return await spawnElectron(args, owned, env);
  } finally {
    if (!userData) await rm(owned, { recursive: true, force: true });
  }
}

function spawnElectron(args, userData, overrides = {}) {
  return new Promise((resolvePromise, reject) => {
      const child = spawn(electron, args, {
        cwd: shellRoot,
        env: {
          ...process.env,
          RHYTHM_LIVE_API_URL: 'http://127.0.0.1:4098',
          RHYTHM_LIVE_ENGINE_URL: 'http://127.0.0.1:4097',
          RHYTHM_PRODUCTION_API_URL: 'https://api.vcrcapps.com',
          ...overrides,
          ...(userData ? { RHYTHM_SHELL_USER_DATA: userData } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    });
}

// Regression: a constructed-but-unstarted local runtime admitted the real signer in --smoke.
test('SMI02: actual smoke main denies signer/restart/OAuth and never discovers native home or notifications', async () => {
  const isolation = { calls: [], networkFilter: null, native: null, colony: null };
  const r = await interactiveRuntime(['--smoke'], '/fixture/isolated-smoke-user-data', undefined, false, null, isolation);
  const contents = r.windows[0].webContents;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  assert.ok(!r.calls.includes('construct'), 'smoke must have no local runtime authority object');
  assert.ok(isolation.networkFilter, 'session egress filter must be installed before load');
  assert.ok(isolation.calls.indexOf('network-filter') < isolation.calls.indexOf('load-window'));
  assert.ok(!isolation.calls.includes('os-user-info'));
  assert.ok(!isolation.calls.includes('safe-storage'));
  let denied;
  isolation.networkFilter({ url: 'http://127.0.0.1:4001/health', method: 'GET' }, (value) => { denied = value; });
  assert.deepEqual(denied, { cancel: true });
  await assert.rejects(r.handlers.get('rhythm:human-approval:capability')(event), /runtime_unowned/);
  await assert.rejects(r.handlers.get('rhythm:human-approval:sign-decision')(event, {
    approvalId: 'p', status: 'approved', decisionNonce: 'org_0_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', payloadDigest: 'a'.repeat(64),
  }), /runtime_unowned/);
  assert.equal((await r.handlers.get('rhythm:agent-server:restart')(event)).reason, 'runtime_unowned');
  assert.throws(() => r.handlers.get('rhythm:auth:google-sign-in')(event), /smoke_native_unavailable/);
  r.app.emit('will-finish-launching');
  assert.ok(!isolation.calls.includes('native-notifications'));
  assert.ok(!isolation.calls.includes('signer'));
  assert.ok(!isolation.calls.some((item) => Array.isArray(item) && item[0] === 'getPath' && item[1] === 'home'));
  assert.equal(isolation.native.isSupported(), false);
  assert.equal(isolation.native.dataRoot, '/fixture/isolated-smoke-user-data/df');
  assert.equal(isolation.colony.home, '/fixture/isolated-smoke-user-data/home');
  assert.equal(isolation.colony.ownsHost(event), false);
  assert.equal(isolation.colony.ownsSettingsHost(event), false);
});

// Actual Electron net and Chromium still load the built application/preload in the original smoke.
test('SMI04: actual Electron smoke proves session-level cancellation before loading renderer', async () => {
  const result = await smoke();
  assert.deepEqual(result.smokeIsolation, { networkProbeBlocked: true, runtimeOwned: false });
});

test('SMI03: external/native smoke flags cannot replace the closed unit-smoke admission', async () => {
  for (const flag of ['--live-smoke', '--profile-security-smoke', '--colony-smoke']) {
    await assert.rejects(interactiveRuntime(['--smoke', flag], '/fixture/isolated-smoke-user-data', undefined, false,
      null, { calls: [] }), /smoke_external_runtime_unavailable/);
  }
});
