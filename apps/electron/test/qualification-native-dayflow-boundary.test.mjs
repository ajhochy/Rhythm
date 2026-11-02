import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { DAYFLOW_ROUTE, QUALIFICATION_FRAME_CHANNEL, RHYTHM_BUNDLE_IDENTIFIER, registerNativeDayflowProductionHost } from '../src/native-dayflow-production-host.mjs';

// In-memory host dependencies only: no Electron, sidecar, addon, files or OS APIs.
function fixture({ synthetic = true } = {}) {
  const calls = [];
  const handlers = new Map();
  const actor = {
    fixtureRoot: '/private/tmp/rhythm-dayflow-boundary-test', ownerUserId: 501, token: 'e'.repeat(64),
    sandboxPorts: { api: 4098, engine: 4097, gateway: 4099, relay: 4100 },
  };
  const nativeCall = (name, result) => {
    calls.push(name);
    if (synthetic) throw new Error(`synthetic native boundary crossed: ${name}`);
    return result;
  };
  const mainFrame = { url: DAYFLOW_ROUTE };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame, isDestroyed: () => false, getURL: () => DAYFLOW_ROUTE, focus() {},
  });
  const window = Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    getNativeWindowHandle: () => nativeCall('windowHandle', Buffer.alloc(8)),
  });
  const wrapper = {
    install: () => nativeCall('install'),
    configureHelper: () => nativeCall('configureHelper', true),
    startServices: () => nativeCall('startServices', true),
    stopServices: () => nativeCall('stopServices'),
    setLaunchAtLoginState: () => nativeCall('setLaunchAtLoginState'),
    startNotificationBridge: () => nativeCall('startNotificationBridge', true),
    stopNotificationBridge: () => nativeCall('stopNotificationBridge'),
    attach: () => nativeCall('attach', { attached: true }),
    detach: () => nativeCall('detach'),
    setLifecycle: () => nativeCall('setLifecycle'),
    getState: () => nativeCall('getState'),
  };
  const mod = {
    resolvePackagedLayout: () => nativeCall('resolvePackagedLayout', { addonPath: '/fixture/native-dayflow/addon.node' }),
    createEmbeddedDayflowHost: () => nativeCall('createEmbeddedDayflowHost', wrapper),
    createInstallConfiguration: (configuration) => nativeCall('createInstallConfiguration', configuration),
    resolveHelperPath: () => nativeCall('resolveHelperPath', '/fixture/helper'),
  };
  const host = registerNativeDayflowProductionHost({
    ipcMain: { handle: (channel, listener) => handlers.set(channel, listener), removeHandler: (channel) => handlers.delete(channel) },
    getWindow: () => window,
    loadModule: () => nativeCall('loadModule', mod),
    loadAddon: () => { calls.push('loadAddon'); throw new Error('native addons are forbidden in this unit test'); },
    nativeRoot: '/fixture/native-dayflow', appBundlePath: '/fixture/Rhythm.app',
    dataRoot: synthetic ? `${actor.fixtureRoot}/native-dayflow` : '/fixture/dayflow',
    qualificationActor: synthetic ? actor : undefined,
    identity: { bundleIdentifier: RHYTHM_BUNDLE_IDENTIFIER, displayName: 'Rhythm', shortVersion: '1', build: '1' },
    isSupported: () => true, exists: () => nativeCall('exists', true),
    openDownloadPage: () => nativeCall('openDownloadPage'),
    loginItem: { get: () => nativeCall('loginItem.get', false), set: () => nativeCall('loginItem.set') },
    showQuitReopenInstruction: () => nativeCall('showQuitReopenInstruction'),
    scheduler: { set: () => nativeCall('schedule', 1), clear: () => nativeCall('clearSchedule') },
    newLease: () => 'test-lease',
  });
  const call = (channel, ...args) => handlers.get(channel)({ sender: webContents, senderFrame: mainFrame }, ...args);
  return { host, window, calls, handlers, call };
}

test('native-boundary-c1: sandbox synthetic status is unavailable without loading the wrapper', async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  assert.deepEqual(await f.call('dayflow:view:status'), { state: 'unavailable', code: 'unavailable' });
  assert.deepEqual(f.calls, []);
});

test('native-boundary-c2: sandbox synthetic attach is unavailable without loading native services', async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  assert.deepEqual(await f.call('dayflow:view:attach'), { ok: false, reason: 'unavailable' });
  assert.deepEqual(f.calls, []);
});

test('native-boundary-c3: sandbox synthetic notification startup refuses before loading the wrapper', async (t) => {
  const f = fixture();
  t.after(() => f.host.dispose());
  f.host.windowReady();
  assert.equal(f.host.startNotifications(), false);
  assert.deepEqual(f.calls, []);
});

test('native-boundary-c4: sandbox synthetic lifecycle and remaining IPC methods stay inert', async () => {
  const f = fixture();
  f.host.bindWindow(f.window);
  f.host.windowReady();
  assert.equal(f.host.runModal(() => 'result'), 'result');
  for (const [channel, payload] of [
    ['bounds', { attachment: 'test-lease', bounds: { x: 0, y: 0, width: 100, height: 100 } }],
    ['blocked', { attachment: 'test-lease', blocked: false }],
    ['detach', { attachment: 'test-lease' }],
    ['return-focus', { attachment: 'test-lease' }],
  ]) assert.equal(await f.call(`dayflow:view:${channel}`, payload), false);
  assert.deepEqual(await f.call(QUALIFICATION_FRAME_CHANNEL), { attached: false, view: null });
  await f.host.disposeCurrent();
  await f.host.dispose();
  assert.deepEqual(f.calls, []);
  assert.equal(f.handlers.size, 0);
});

test('native-boundary-c5: ordinary actors retain status, notification and attachment behavior', async (t) => {
  const f = fixture({ synthetic: false });
  t.after(() => f.host.dispose());
  assert.deepEqual(f.calls, [], 'registration stays lazy');
  assert.deepEqual(await f.call('dayflow:view:status'), { state: 'ready' });
  assert.deepEqual(f.calls, ['loadModule', 'resolvePackagedLayout', 'exists']);
  assert.equal(f.host.startNotifications(), true);
  assert.equal(f.calls.includes('startNotificationBridge'), true);
  assert.equal(f.calls.includes('install'), false, 'notification registration does not install services');
  assert.deepEqual(await f.call('dayflow:view:attach'), { ok: true, lease: 'test-lease' });
  assert.equal(f.calls.filter((name) => name === 'createEmbeddedDayflowHost').length, 1);
  assert.equal(f.calls.filter((name) => name === 'startServices').length, 1);
  assert.ok(f.calls.indexOf('install') < f.calls.indexOf('startServices'));
  assert.ok(f.calls.indexOf('startServices') < f.calls.indexOf('attach'));
  assert.equal(f.calls.includes('loadAddon'), false);
});
