import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import * as vm from 'node:vm'
import test from 'node:test'
import { registerColonyHost as registerRealColonyHost } from '../src/colony-host.mjs'
import { registerColonyView } from '../src/colony-view.mjs'
import { COLONY_VIEW_KEYS } from '../src/security-smoke-receipt.mjs'
import { makeArtifact, sourceCommit } from './support/colony-native-fixture.mjs'

class MessageChannelMain {
  constructor() {
    this.port1 = Object.assign(new EventEmitter(), { start() {}, close() {}, postMessage() {} })
    this.port2 = { close() {} }
  }
}

test('actual preload preserves coded lifecycle/capacity failures as handled promise rejections', async () => {
  let bridge;
  vm.runInNewContext(await readFile(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld(_key, value) { bridge = value; } },
      ipcRenderer: { sendSync: () => null, on() {}, removeListener() {}, send() {},
        invoke: async () => ({ kind: 'inventory-error', code: 'oversize' }) } }),
    process: { argv: [], env: {}, platform: 'darwin' }, window: { addEventListener() {}, dispatchEvent() {} }, CustomEvent: class {},
  });
  await assert.rejects(() => bridge.colonyView.inventoryPage({ collection: 'threads' }), /^Error: \[colony:oversize\] Colony operation exceeds its size or capacity limit$/);
});

async function viewFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rhythm-colony-main-wire-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const artifactRoot = path.join(root, 'artifact')
  await makeArtifact(artifactRoot)
  const ipcMain = Object.assign(new EventEmitter(), { handlers: new Map(), handle(name, fn) { this.handlers.set(name, fn) }, removeHandler(name) { this.handlers.delete(name) } })
  const partition = Object.assign(new EventEmitter(), { protocol: { handle() {}, unhandle() {} }, webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, clearStorageData: async () => {} })
  class WebContentsView {
    constructor() {
      const frame = { url: '', detached: false, postMessage() {}, send() {} }
      let url = ''
      this.webContents = Object.assign(new EventEmitter(), { mainFrame: frame, session: partition, getURL: () => url, isLoadingMainFrame: () => false,
        isDestroyed: () => false, close() {}, setWindowOpenHandler() {}, async insertCSS() {}, async loadURL(next) { url = next; frame.url = next; this.emit('did-finish-load') } })
    }
    setBounds() {}
  }
  const ownerFrame = { url: 'rhythm://app/index.html#/colony' }
  const ownerContents = Object.assign(new EventEmitter(), { mainFrame: ownerFrame, getZoomFactor: () => 1 })
  const win = { webContents: ownerContents, contentView: { addChildView() {}, removeChildView() {} }, isDestroyed: () => false, getContentBounds: () => ({ width: 800, height: 600 }) }
  let enabled = false
  let launches = 0
  const spawnChild = () => {
    launches++
    const child = Object.assign(new EventEmitter(), { pid: 7100 + launches, connected: true, exitCode: null, signalCode: null, stderr: { resume() {} }, kill() {},
      send(message) {
        if (message.type === 'colony:init') queueMicrotask(() => child.emit('message', { type: 'colony:ready', v: 1, product: 'colony', documentId: message.documentId, capabilities: ['inventory-v1', 'state-v1', 'host-intents-v1', 'state-mark-v1', 'import-v1'], runtime: { node: process.versions.node, sqlite: true } }))
        if (message.type === 'colony:dispose') queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null) })
      } })
    return child
  }
  const host = registerColonyView({ ipcMain, electron: { WebContentsView, MessageChannelMain }, getWindow: () => win, getArtifactRoot: () => artifactRoot,
    getDataDir: () => path.join(root, 'profile-state'), getSources: () => [], enabled: () => enabled, isPackaged: false,
    resourcesPath: path.join(root, 'Resources'), developmentNodePath: process.execPath, expectedElectronMajor: 40, expectedSourceCommit: sourceCommit, spawnChild })
  t.after(() => host.dispose())
  return { ipcMain, event: { sender: ownerContents, senderFrame: ownerFrame }, ownerFrame, setEnabled(value) { enabled = value }, launches: () => launches }
}

test('1528:main-wiring:1-3 disabled and foreign attaches refuse; ten enabled attaches share one child', async (t) => {
  // Regressions caught: eager disabled scan, duplicate children, or attachment authority from another route.
  const f = await viewFixture(t)
  const attach = f.ipcMain.handlers.get('colony:view:attach')
  const disabled = await Promise.all(Array.from({ length: 10 }, () => attach(f.event)))
  assert.ok(disabled.every((result) => result.ok === false))
  assert.equal(f.launches(), 0)
  f.ownerFrame.url = 'rhythm://app/index.html#/agents'
  f.setEnabled(true)
  assert.equal((await attach(f.event)).ok, false)
  assert.equal(f.launches(), 0)
  f.ownerFrame.url = 'rhythm://app/index.html#/colony'
  const attached = await Promise.all(Array.from({ length: 10 }, () => attach(f.event)))
  assert.ok(attached.every((result) => result.ok === true))
  assert.equal(new Set(attached.map(({ attachment }) => attachment)).size, 1)
  assert.equal(f.launches(), 1)
  assert.equal((await attach(f.event)).attachment, attached[0].attachment)
})

test('1528:main-wiring:6 actual preload exposes one frozen exact Colony bridge', async () => {
  // Regression caught: preload leaks a path, port, worker method, or mutable attachment token.
  let bridge
  const calls = []
  vm.runInNewContext(await readFile(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron')
      return {
        contextBridge: { exposeInMainWorld(key, value) { assert.equal(key, 'rhythmShell'); bridge = value } },
        ipcRenderer: { sendSync: () => 'https://api.example.test', on() {}, removeListener() {}, send() {}, invoke: async (...args) => { calls.push(args); return { ok: true, attachment: 'private' } } },
      }
    },
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {}, dispatchEvent() {} },
    CustomEvent: class {},
  })
  assert.deepEqual(Object.keys(bridge.colonyView), COLONY_VIEW_KEYS)
  assert.equal(Object.isFrozen(bridge.colonyView), true)
  assert.equal(JSON.stringify(bridge.colonyView).includes('path'), false)
  assert.equal(JSON.stringify(bridge.colonyView).includes('port'), false)
  assert.equal(JSON.stringify(bridge.colonyView).includes('worker'), false)
  await bridge.colonyView.attach()
  await bridge.colonyView.setBounds({ x: 1, y: 2, width: 3, height: 4 })
  await bridge.colonyView.runAction('open', 'opaque-row')
  assert.equal(calls.at(-1)[0], 'colony:action:run')
  assert.deepEqual({ ...calls.at(-1)[1] }, { attachment: 'private', kind: 'open', id: 'opaque-row' })
  await bridge.colonyView.detach()
  assert.deepEqual(calls.slice(-4).map(([name]) => name), ['colony:view:attach', 'colony:view:bounds', 'colony:action:run', 'colony:view:detach'])
})

test('task-bot-crossing-open-c1-c3 real preload forwards only an attached exact Rhythm scene action', async () => {
  // Regression caught: preload drops the native scene.action result, or broadens the bridge to unsafe action payloads.
  let bridge
  const ipcRenderer = Object.assign(new EventEmitter(), {
    sendSync: () => 'https://api.example.test',
    send() {},
    invoke: async (channel) => channel === 'colony:view:attach'
      ? { ok: true, attachment: 'owned-attachment' }
      : undefined,
  })
  vm.runInNewContext(await readFile(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron')
      return { contextBridge: { exposeInMainWorld(_key, value) { bridge = value } }, ipcRenderer }
    },
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {}, dispatchEvent() {} },
    CustomEvent: class {},
  })

  await bridge.colonyView.attach()
  const received = []
  bridge.colonyView.onEvent((message) => received.push(message))
  const payload = { ok: true, kind: 'rhythm-session', sessionId: 'local-session-42' }
  ipcRenderer.emit('colony:view:event', {}, { attachment: 'owned-attachment', event: 'scene.action', payload })
  payload.sessionId = 'mutated-after-delivery'
  ipcRenderer.emit('colony:view:event', {}, { attachment: 'owned-attachment', event: 'scene.select', payload: { threadId: 'task-known' } })
  ipcRenderer.emit('colony:view:event', {}, { attachment: 'owned-attachment', event: 'scene.status', payload: { webgl: 'ready' } })

  const rejected = [
    { attachment: 'foreign', event: 'scene.action', payload: { ok: true, kind: 'rhythm-session', sessionId: 'local-session-42' } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: { ok: true, kind: 'rhythm-session', sessionId: 'local-session-42', extra: true } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: { ok: false, kind: 'rhythm-session', sessionId: 'local-session-42' } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: { ok: true, kind: 'external', sessionId: 'local-session-42' } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: { ok: true, kind: 'rhythm-session' } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: { ok: true, kind: 'rhythm-session', sessionId: 'sdk/session:42' } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: { ok: true, kind: 'rhythm-session', sessionId: 'x'.repeat(129) } },
    { attachment: 'owned-attachment', event: 'scene.action', payload: [] },
    { attachment: 'owned-attachment', event: 'arbitrary.action', payload: { ok: true, kind: 'rhythm-session', sessionId: 'local-session-42' } },
  ]
  for (const message of rejected) ipcRenderer.emit('colony:view:event', {}, message)

  assert.deepEqual(JSON.parse(JSON.stringify(received)), [
    { event: 'scene.action', payload: { ok: true, kind: 'rhythm-session', sessionId: 'local-session-42' } },
    { event: 'scene.select', payload: { threadId: 'task-known' } },
    { event: 'scene.status', payload: { webgl: 'ready' } },
  ])
})

const tick = () => new Promise((resolveTick) => setImmediate(resolveTick))

/** Loads real main wiring while replacing Electron and sidecar owners with inert VM seams. */
async function ownedSessionVerifierFixture(t, { runtime = 'electron' } = {}) {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'rhythm-colony-main-verifier-'))
  const handlers = new Map()
  const requests = []
  const replies = []
  let colonyApp
  let colonyHost
  let inventoryRecords = []
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    setPath() {},
    getPath: () => userDataPath,
    getVersion: () => 'test',
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings() {},
    getApplicationNameForProtocol: (protocol) => protocol.startsWith('codex://') ? 'Codex' : '',
    requestSingleInstanceLock: () => true,
    isReady: () => false,
    whenReady: async () => {},
    quit() {},
    exit() {},
  })
  const windows = []
  class Window extends EventEmitter {
    constructor() {
      super()
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: '' },
        isDestroyed: () => this.destroyed === true,
        send() {},
        setWindowOpenHandler() {},
        executeJavaScript: async () => undefined,
      })
      windows.push(this)
    }
    static getAllWindows() { return windows }
    static fromWebContents(contents) { return windows.find((window) => window.webContents === contents) }
    isDestroyed() { return this.destroyed === true }
    destroy() { this.destroyed = true; this.emit('closed') }
    isMinimized() { return false }
    restore() {}
    focus() {}
    show() {}
    async loadURL(url) {
      this.emit('did-start-navigation', {}, url, false, true)
      this.webContents.mainFrame = { url }
      this.webContents.emit('did-finish-load')
    }
  }
  const ipcMain = {
    on() {},
    handle(name, handler) { handlers.set(name, handler) },
    removeHandler(name) { handlers.delete(name) },
  }
  const fakeFetch = async (url, init = {}) => {
    const headers = new Headers(init.headers)
    requests.push({
      url: String(url), authorization: headers.get('authorization'), registrar: headers.get('x-rhythm-bridge-registrar'), redirect: init.redirect,
    })
    const reply = replies.shift()
    return typeof reply === 'function' ? reply() : reply ?? new Response(null, { status: 404 })
  }
  const environment = {
    RHYTHM_SHELL_USER_DATA: userDataPath,
    RHYTHM_LIVE_API_URL: 'http://127.0.0.1:6298',
    RHYTHM_COLONY_ARTIFACT_DIR: path.join(userDataPath, 'artifact'),
    RHYTHM_COLONY_NODE: process.execPath,
  }
  const context = vm.createContext({
    process: Object.assign(new EventEmitter(), {
      argv: [],
      env: environment,
      resourcesPath: '/fixture/Resources',
      platform: 'darwin',
      arch: 'arm64',
      cwd: () => '/fixture',
      stdout: { write() {} },
      stderr: { write() {} },
      versions: { electron: '40.0.0' },
    }),
    URL, Response, Headers, AbortSignal, TextDecoder, Buffer, console, fetch: fakeFetch,
  })
  const mainUrl = new URL('../src/main.mjs', import.meta.url)
  const module = new vm.SourceTextModule(await readFile(mainUrl, 'utf8'), {
    context,
    identifier: mainUrl.href,
    initializeImportMeta(meta) { meta.url = mainUrl.href; meta.dirname = '/fixture' },
  })
  const noOpView = () => ({ bindWindow() {}, disposeCurrent: async () => {}, dispose: async () => {}, runModal: (work) => work(), startNotifications() {}, windowReady() {} })
  const registerView = () => ({
    currentAttachment: () => 'owned-attachment',
    requestHost: async ({ method }) => method === 'inventory.page'
      ? { ok: true, result: { generation: 'rw11-generation', collection: 'threads', records: inventoryRecords } }
      : { ok: false },
    disposeCurrent: async () => {},
    dispose: async () => {},
  })
  const agentRuntimeStatus = {
    status: 'ready', ownership: runtime, owned: runtime === 'electron', failureReason: null, stderrTail: null, errorMessage: null, manualWorkstreamsLaunch: null,
  }
  class FixtureAgentServer {
    constructor() { this.status = agentRuntimeStatus }
    start() { return Promise.resolve(this.status) }
    onStatusChange() { return () => {} }
    stopForQuit() { return Promise.resolve() }
  }
  const local = {
    './smoke-network-isolation.mjs': { ...await import(new URL('../src/smoke-network-isolation.mjs', import.meta.url).href) },
    './agent-server.mjs': { AGENT_SERVER_BASE_URL: 'http://127.0.0.1:4001', AGENT_SERVER_ENGINE_PORT: 4096,
      AgentServerService: FixtureAgentServer, electronDbPath: () => '/fixture/electron.db', legacyFlutterDbPath: () => '/fixture/legacy.db', loadQualificationSyntheticActor: () => null },
    './artifact-frame-protocol.mjs': { injectArtifactFrameBridge() {}, isAllowedArtifactFrameNavigation: () => false, parseArtifactFrameRequest: () => null },
    './build-config.mjs': { GOOGLE_DESKTOP_CLIENT_ID: 'fixture-client', RHYTHM_AUTH_API_BASE: 'https://production.example' },
    './desktop-google-oauth.mjs': { runDesktopGoogleOAuth: async () => ({ sessionToken: 'desktop-session-token', user: { id: 7 } }) },
    './human-approval-main-signer.mjs': { capability: async () => '', signDecision: async () => ({}) },
    './hermes-server.mjs': { createHermesSupervisor: () => ({ getStatus: () => ({ state: 'disabled' }), onStatus() {}, stop: async () => {} }) },
    './policy.mjs': { createExternalOpenLimiter: () => () => true, deepLinkFromArgv: () => null, externalHttpUrl: () => null, resolveAsset: () => null, validateRequest: () => false, webDist: '/fixture/dist' },
    './manual-workstreams-preference.mjs': { createManualWorkstreamsPreference: () => ({ load: () => false, save: async (value) => value }), manualWorkstreamsPreferenceStatus: () => ({}) },
    './production-api-config.mjs': { createProductionApiConfig: () => ({ load: () => 'https://production.example', save: async (value) => value }), createProductionApiSetHandler: () => async () => {} },
    './qualification-save-target.mjs': { createQualificationSaveTarget() { throw new Error('Unexpected qualification save') } },
    './runtime-config.mjs': { resolveGoogleDesktopClientId: () => 'fixture-client' },
    './security-smoke-receipt.mjs': { validateSecuritySmokeReceipt: () => ({ ok: true }) },
    './hermes-accounts-auth.mjs': { createAccountsAuthState: () => ({ getSnapshot: () => ({ authenticated: true, authGeneration: 'fixture', documentEpoch: 1 }), signIn: async () => true, restore: async () => {}, invalidate: async () => {}, documentChanged() {} }) },
    './hermes-accounts-main.mjs': { createHermesAccountsMain: () => ({}) },
    './hermes-agent-bridge.mjs': { createAgentBridgeHost: () => ({ revokeAll: async () => {}, onRegistrarReady: async () => {}, retire: async () => {}, mintForAttempt: () => ({}) }) },
    './hermes-view.mjs': { bindHermesViewSupervisor() {}, registerHermesView: noOpView },
    './qualification-hermes-runtime.mjs': { isolateQualificationKeychain() {}, qualificationHermesHostOptions: () => ({}) },
    './qualification-model-loan.mjs': { armQualificationModelLoanDeadline() {} },
    './hermes-desktop-updates.mjs': { installHermesDesktopUpdate: async () => ({ version: 'fixture' }) },
    './hermes-backend-artifact.mjs': { resolveOptionalHermesBackendArtifact: () => undefined },
    './colony-host.mjs': { registerColonyHost: (options) => {
      colonyApp = options.app
      colonyHost = registerRealColonyHost({ ...options, registerView })
      return colonyHost
    } },
    './colony-smoke.mjs': { runColonySmoke: async () => ({}) },
    './dayflow-desktop.mjs': { createDayflowDesktopHost: () => ({}), registerDayflowDesktopIpc() {} },
    './native-dayflow-production-host.mjs': { RHYTHM_BUNDLE_IDENTIFIER: 'test.rhythm', registerNativeDayflowProductionHost: noOpView },
    './open-design-view.mjs': { registerOpenDesignView: noOpView },
    './remote-environments.mjs': { createRemoteEnvironmentsCustody: () => ({ disconnect: async () => {} }), registerRemoteEnvironments() {} },
    './rhythm-agent-tools.mjs': { createAgentToolAdapterRegistry: () => new Map(), registerAgentToolAdapter() {} },
  }
  await module.link(async (name) => {
    let values = local[name]
    if (!values && name === 'electron') values = {
      app, BrowserWindow: Window, ipcMain, net: {}, Notification: { isSupported: () => false },
      protocol: { registerSchemesAsPrivileged() {}, handle() {} }, safeStorage: { isEncryptionAvailable: () => false },
      session: { defaultSession: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) }, shell: { openExternal: async () => {} }, dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox() {} },
    }
    if (!values && name === 'node:fs') values = { appendFileSync() {}, existsSync: () => true, lstatSync() {}, mkdirSync() {}, mkdtempSync: () => '/fixture/tmp', readFileSync: () => '', realpathSync: (value) => value, rmSync() {} }
    if (!values && name === 'node:fs/promises') values = {
      mkdir: async () => {}, readFile: async () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error }, realpath: async (value) => value,
      rm: async () => {}, stat: async () => ({}), writeFile: async () => {},
    }
    if (!values && name === 'node:os') values = { tmpdir: () => '/private/tmp', userInfo: () => ({ homedir: '/fixture/home' }) }
    if (!values && name === './hermes-inbox-main.mjs') values = { ...await import(new URL('../src/hermes-inbox-main.mjs', import.meta.url).href) }
    if (!values) values = { ...await import(name) }
    return new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value) }, { context })
  })
  await module.evaluate()
  for (let attempt = 0; attempt < 20 && (!colonyHost || windows.length === 0); attempt += 1) await tick()
  assert.ok(colonyHost, 'real main must register the Colony host')
  assert.equal(windows.length, 1, 'real main must create its owned window')
  const event = () => ({ sender: windows.at(-1).webContents, senderFrame: windows.at(-1).webContents.mainFrame })
  await handlers.get('rhythm:auth:google-sign-in')(event())
  t.after(async () => {
    await colonyHost?.dispose()
    await fs.rm(userDataPath, { recursive: true, force: true })
  })
  const setRoute = (route) => { windows.at(-1).webContents.mainFrame = { url: `rhythm://app/index.html#/${route}` } }
  return {
    facade: colonyApp,
    reply: (response) => replies.push(response),
    requests,
    openOwnedRecord: async (record) => {
      inventoryRecords = [record]
      setRoute('settings')
      await handlers.get('colony:host:set-enabled')(event(), true)
      setRoute('colony')
      await handlers.get('colony:inventory:page')(event(), {
        attachment: 'owned-attachment',
        page: { collection: 'threads' },
      })
      return handlers.get('colony:action:run')(event(), {
        attachment: 'owned-attachment',
        kind: 'open',
        id: record.id,
      })
    },
    setApiBase: (value) => { environment.RHYTHM_LIVE_API_URL = value },
    reload: () => windows.at(-1).webContents.emit('did-start-navigation', {}, 'rhythm://app/index.html#/agents', false, true),
    logout: () => handlers.get('rhythm:auth:logout')(event()),
  }
}

test('rw11: main gives Colony an owned-runtime local verifier without leaking a hosted bearer', async (t) => {
  // Regression caught: an adopted loopback runtime received the hosted bearer and returned a forged owned-session response.
  if (typeof vm.SourceTextModule !== 'function') {
    const child = spawnSync(process.execPath, ['--experimental-vm-modules', '--test', '--test-name-pattern=^rw11: main gives Colony an owned-runtime local verifier without leaking a hosted bearer$', fileURLToPath(import.meta.url)], {
      cwd: process.cwd(), env: process.env, encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr || child.stdout)
    return
  }
  const adopted = await ownedSessionVerifierFixture(t, { runtime: 'external' })
  const adoptedRecord = { id: 'rhythm:adopted', harness: 'rhythm', ref: { sessionId: 'adopted-runtime-session' } }
  // A forbidden adopted listener would make this action succeed if the verifier contacted it.
  adopted.reply(Response.json({ sessionId: 'adopted-runtime-session', owned: true }))
  assert.deepEqual(await adopted.openOwnedRecord(adoptedRecord), {
    ok: false, reason: 'This Rhythm task cannot verify its active local session.',
  })
  assert.deepEqual(adopted.requests, [], 'an adopted runtime must receive no verifier request')

  const f = await ownedSessionVerifierFixture(t)
  assert.deepEqual(Object.keys(f.facade).sort(), ['getApplicationNameForProtocol', 'verifyOwnedRhythmSession'])
  assert.equal(f.facade.getApplicationNameForProtocol('codex://threads/example'), 'Codex')
  assert.equal(typeof f.facade.verifyOwnedRhythmSession, 'function')

  const record = { id: 'rhythm:owned', harness: 'rhythm', ref: { sessionId: 'local-owned' } }
  f.reply(Response.json({ sessionId: 'local-owned', owned: true }))
  const opened = await f.openOwnedRecord(record)
  assert.deepEqual(f.requests[0], {
    url: 'http://127.0.0.1:4001/agent-sessions/local-owned/ownership', authorization: 'Bearer desktop-session-token', registrar: null, redirect: 'error',
  })
  assert.deepEqual(opened, { ok: true, kind: 'rhythm-session', sessionId: 'local-owned' })

  f.reply(new Response(null, { status: 404 }))
  assert.equal(await f.facade.verifyOwnedRhythmSession('local-foreign'), null)
  f.reply(new Response(null, { status: 404 }))
  assert.equal(await f.facade.verifyOwnedRhythmSession('local-missing'), null)
  f.reply(new Response(JSON.stringify({ sessionId: 'local-over-budget', owned: true }), { headers: { 'content-length': '65537' } }))
  assert.equal(await f.facade.verifyOwnedRhythmSession('local-over-budget'), null)
  f.reply(Response.json({ sessionId: 'different-local-id', owned: true }))
  assert.equal(await f.facade.verifyOwnedRhythmSession('local-mismatch'), null)
  f.reply(Response.json({ session: [] }))
  assert.equal(await f.facade.verifyOwnedRhythmSession('local-malformed'), null)
  f.setApiBase('https://not-loopback.example')
  f.reply(Response.json({ sessionId: 'local-runtime-only', owned: true }))
  assert.equal(await f.facade.verifyOwnedRhythmSession('local-runtime-only'), 'local-runtime-only')
  assert.deepEqual(f.requests.at(-1), {
    url: 'http://127.0.0.1:4001/agent-sessions/local-runtime-only/ownership', authorization: 'Bearer desktop-session-token', registrar: null, redirect: 'error',
  })

  let resolveReloadResponse
  f.reply(new Promise((resolveResponsePromise) => { resolveReloadResponse = resolveResponsePromise }))
  const reloading = f.facade.verifyOwnedRhythmSession('local-before-reload')
  await tick()
  f.reload()
  resolveReloadResponse(Response.json({ sessionId: 'local-before-reload', owned: true }))
  assert.equal(await reloading, null)

  let resolveLogoutResponse
  f.reply(new Promise((resolveResponsePromise) => { resolveLogoutResponse = resolveResponsePromise }))
  const pending = f.facade.verifyOwnedRhythmSession('local-before-logout')
  await tick()
  await f.logout()
  resolveLogoutResponse(Response.json({ sessionId: 'local-before-logout', owned: true }))
  assert.equal(await pending, null)
})
