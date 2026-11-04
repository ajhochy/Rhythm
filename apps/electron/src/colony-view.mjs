import { randomUUID, createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { createColonyService } from './colony-service.mjs'
import { resolveColonyArtifact } from './colony-desktop-artifact.mjs'
import { COLONY_REQUEST_SCHEMAS, validateColonyHostEvent, validateColonyRequest, validateColonyResponse } from './colony-channel.mjs'
const ENTRY = 'rhythm-colony://app/index.html'
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
const types = /** @type {Record<string,string>} */ ({ '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.json':'application/json', '.png':'image/png', '.svg':'image/svg+xml', '.glb':'model/gltf-binary', '.hdr':'application/octet-stream', '.woff2':'font/woff2' })
/** @param {any} artifact */
export function createColonyAssetHandler(artifact) {
  const directory = path.dirname(artifact.rendererPath)
  return async (/** @type {Request} */ request) => {
    try {
      const url = new URL(request.url)
      if (request.method !== 'GET' || url.protocol !== 'rhythm-colony:' || url.host !== 'app' || url.search || url.hash || /%2e|%2f|%5c|\\|\0/i.test(request.url)) throw new Error('Denied')
      const name = decodeURIComponent(url.pathname)
      const target = path.resolve(directory, '.' + name)
      const relative = path.relative(directory, target)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Denied')
      const entry = path.relative(artifact.root, target).split(path.sep).join('/')
      const seal = artifact.manifest.integrity[entry]
      if (!seal) throw new Error('Unverified')
      const canonical = await realpath(target)
      const canonicalRoot = await realpath(directory)
      if (!canonical.startsWith(canonicalRoot + path.sep)) throw new Error('Escaping path')
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let bytes
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > 64 * 1024 * 1024) throw new Error('Invalid asset')
        bytes = await file.readFile()
      } finally { await file.close() }
      if (`sha256-${createHash('sha256').update(bytes).digest('base64')}` !== seal) throw new Error('Changed asset')
      return new Response(bytes, { headers: { 'content-type': types[path.extname(target)] ?? 'application/octet-stream', 'content-security-policy': CSP, 'x-content-type-options':'nosniff', 'cache-control':'no-store' } })
    } catch { return new Response('Colony asset unavailable', { status: 404, headers: { 'content-security-policy': CSP } }) }
  }
}

const FRAME_BYTES = 1024 * 1024
const CHANNEL_REVOCATION_REASONS = new Set(['frame-mismatch', 'scene-request-failed', 'port-closed', 'port-transfer-failed', 'scene-ready-duplicate', 'scene-ready-malformed', 'scene-navigation', 'render-process-gone', 'scene-destroyed'])
const SCENE_FAILURE_PHASES = new Set(['request-validation', 'intent-policy', 'worker-request', 'scene-projection', 'response-validation', 'port-response'])
// ponytail: the scene reassembles every page and aborts past 32 MiB total; stopping threads at 24 MiB leaves room for
// projects/warnings. Threads arrive newest first, so only the oldest history is dropped. Upgrade path: a scanner-side cap.
export const SCENE_THREAD_BUDGET = 24 * 1024 * 1024
const jsonBytes = (/** @type {any} */ value) => Buffer.byteLength(JSON.stringify(value))

/** Relabel Open from main policy and keep one scene threads page inside the frame and snapshot budgets.
 * @param {any} response @param {any} request @param {{generation:string,bytes:number}} used @param {((thread:any)=>any)|undefined} sceneThread */
export function fitSceneThreads(response, request, used, sceneThread) {
  const page = response.result
  // The worker marks every embedded thread unopenable; main owns opening, so it relabels Open here.
  if (sceneThread) page.records = page.records.map(sceneThread)
  const start = Number(request?.cursor ?? 0)
  const next = request?.cursor === undefined || used.generation !== page.generation ? { generation: page.generation, bytes: 0 } : { ...used }
  // Relabelling can push a full worker page past 1 MiB; hand the tail back through the cursor instead.
  while (page.records.length > 1 && jsonBytes(response) > FRAME_BYTES) {
    page.records.pop()
    page.nextCursor = String(start + page.records.length)
  }
  let kept = 0
  for (const record of page.records) {
    const size = jsonBytes(record) + 1 // the scene counts each record's JSON plus one byte
    if (next.bytes + size > SCENE_THREAD_BUDGET) { page.nextCursor = null; break }
    next.bytes += size
    kept++
  }
  page.records.length = kept
  return next
}

/** Exact native frame/epoch boundary, also exercised by real Electron hostile-frame fixtures.
 * @param {any} options */
export function bindColonySceneChannel(options) {
  const { ipcMain, contents, frame, documentId, service, MessageChannelMain } = options
  let expectedFrame = typeof frame === 'function' ? null : frame
  let committed = contents.getURL() === ENTRY && !contents.isLoadingMainFrame()
  let readyEvent = /** @type {any} */ (null)
  let revoked = false
  let transferred = false
  let port = /** @type {Electron.MessagePortMain | null} */ (null)
  let pendingVisibility = /** @type {any} */ (null)
  let sceneThreads = { generation: '', bytes: 0 }
  let disposal = /** @type {Promise<void> | null} */ (null)
  const dispose = (/** @type {string} */ reason = 'owner-dispose', /** @type {unknown} */ failure = null, /** @type {string} */ phase = 'lifecycle', /** @type {string} */ method = 'none') => {
    if (disposal) return disposal
    revoked = true
    if (reason !== 'owner-dispose') {
      try {
        const state = service.status?.().state
        const serviceState = ['ready', 'starting', 'failed', 'unavailable'].includes(state) ? state : 'unknown'
        const code = /** @type {any} */ (failure)?.code
        const errorCode = ['invalid_request', 'invalid_response', 'oversize', 'revoked', 'busy', 'unavailable'].includes(code) ? code : 'other'
        console.error('[colony:channel:revoked]', JSON.stringify({ reason: CHANNEL_REVOCATION_REASONS.has(reason) ? reason : 'unknown', serviceState, errorCode,
          phase: SCENE_FAILURE_PHASES.has(phase) ? phase : 'lifecycle', method: Object.hasOwn(COLONY_REQUEST_SCHEMAS, method) ? method : 'none' }))
      } catch {}
    }
    disposal = Promise.resolve().then(() => service.stop())
    void disposal.catch(() => {})
    try { expectedFrame?.send('colony:revoke') } catch {}
    const closingPort = port
    port = null
    closingPort?.close()
    ipcMain.removeListener('colony:scene-ready', onReady)
    contents.removeListener('did-finish-load', onLoad)
    contents.removeListener('did-start-navigation', onNavigation)
    contents.removeListener('render-process-gone', onRenderGone)
    contents.removeListener('destroyed', onDestroyed)
    ipcMain.removeListener('colony:view:intent', onHostIntent)
    return disposal
  }
  function onHostIntent(/** @type {any} */ event, /** @type {any} */ value) {
    if (revoked || !port || (options.hostAuthorized && options.hostAuthorized() !== true) || !options.hostContents || !options.hostFrame || event.sender !== options.hostContents ||
      event.senderFrame !== options.hostFrame || options.hostContents.mainFrame !== options.hostFrame ||
      !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 ||
      value.attachment !== options.attachment || typeof value.event !== 'string') return
    const message = { v: 1, documentId, event: value.event, payload: value.payload }
    try {
      validateColonyHostEvent(message, documentId)
      port.postMessage(JSON.parse(JSON.stringify(message)))
    } catch {}
  }
  function sendHostEvent(/** @type {string} */ event, /** @type {any} */ payload) {
    if (revoked) return false
    const message = { v: 1, documentId, event, payload }
    try {
      validateColonyHostEvent(message, documentId)
      if (!port) {
        if (event === 'host.visibility') { pendingVisibility = JSON.parse(JSON.stringify(message)); return true }
        return false
      }
      port.postMessage(JSON.parse(JSON.stringify(message)))
      return true
    } catch { return false }
  }
  const flush = () => {
    const current = contents.mainFrame
    if (!committed && contents.getURL() === ENTRY && current?.url === ENTRY && !contents.isLoadingMainFrame()) committed = true
    if (!committed || !readyEvent || revoked || transferred) return
    if (expectedFrame === null) expectedFrame = current
    if (readyEvent.sender !== contents || readyEvent.senderFrame !== expectedFrame || current !== expectedFrame || expectedFrame.detached || expectedFrame.url !== ENTRY) { void dispose('frame-mismatch'); return }
    const channel = new MessageChannelMain()
    port = channel.port1
    transferred = true
    port?.on('message', async (event) => {
      if (revoked) return
      let phase = 'request-validation'
      try {
        if (!event.data || typeof event.data !== 'object' || !/^request-\d{1,9}$/.test(event.data.id)) throw new Error('Invalid Colony scene request identity')
        validateColonyRequest(event.data, documentId)
        if (event.data.method.startsWith('scene.')) {
          phase = 'intent-policy'
          const knownSelection = event.data.method !== 'scene.select' || options.ownsThreadId?.(event.data.payload.threadId) === true
          const lossStatus = event.data.method === 'scene.status' && event.data.payload.webgl === 'lost'
          if (knownSelection && !lossStatus) options.onSceneEvent?.(event.data.method, JSON.parse(JSON.stringify(event.data.payload)))
          const response = { v: 1, documentId, id: event.data.id, ok: true, result: null }
          phase = 'response-validation'
          validateColonyResponse(response, documentId)
          phase = 'port-response'
          if (!revoked) port?.postMessage(response)
          // Acknowledge the validated loss status before its notification can retire this guest.
          if (lossStatus) {
            phase = 'intent-policy'
            options.onSceneEvent?.(event.data.method, JSON.parse(JSON.stringify(event.data.payload)))
          }
          return
        }
        if (event.data.method === 'action.run') {
          phase = 'intent-policy'
          const result = await options.runAction?.(JSON.parse(JSON.stringify(event.data.payload)))
          if (result?.ok === true && result.kind === 'rhythm-session') options.onSceneEvent?.('scene.action', JSON.parse(JSON.stringify(result)))
          const response = { v: 1, documentId, id: event.data.id, ok: true, result }
          phase = 'response-validation'
          validateColonyResponse(response, documentId)
          phase = 'port-response'
          if (!revoked) port?.postMessage(response)
          return
        }
        phase = 'worker-request'
        const response = await service.request(event.data)
        phase = 'scene-projection'
        if (event.data.method === 'inventory.page' && response?.ok === true && response.result?.collection === 'threads' &&
          Array.isArray(response.result.records)) sceneThreads = fitSceneThreads(response, event.data.payload, sceneThreads, options.sceneThread)
        phase = 'response-validation'
        validateColonyResponse(response, documentId)
        phase = 'port-response'
        if (!revoked) port?.postMessage(response)
      } catch (error) { void dispose('scene-request-failed', error, phase, event?.data?.method) }
    })
    port?.on('close', () => { void dispose('port-closed') })
    port?.start()
    try { expectedFrame.postMessage('colony:port', { v:1, documentId }, [channel.port2]) }
    catch { channel.port2.close(); void dispose('port-transfer-failed') }
    if (pendingVisibility && !revoked) {
      port?.postMessage(pendingVisibility)
      pendingVisibility = null
    }
  }
  function onReady(/** @type {any} */ event, /** @type {any} */ message) {
    // Foreign frames cannot revoke another document, either.
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame || (expectedFrame && event.senderFrame !== expectedFrame)) return
    if (revoked) return
    let validShape = false
    try { validShape = Boolean(message && message.v === 1 && message.product === 'colony' && Object.keys(message).length === 2) } catch {}
    // Electron can deliver two valid preload notices during the initial navigation.
    // Neither grants a port until the exact entry document finishes loading.
    if (validShape && readyEvent && !committed && !transferred && contents.isLoadingMainFrame() &&
      readyEvent.sender === event.sender && readyEvent.senderFrame === event.senderFrame) return
    if (readyEvent || !validShape) {
      try {
        console.error('[colony:scene-ready:refused]', JSON.stringify({
          readySeen: Boolean(readyEvent), validShape, transferred, committed,
          sceneEntry: event.senderFrame?.url === ENTRY,
          currentEntry: contents.mainFrame?.url === ENTRY,
          loading: contents.isLoadingMainFrame(),
        }))
      } catch {}
      void dispose(readyEvent ? 'scene-ready-duplicate' : 'scene-ready-malformed')
      return
    }
    readyEvent = event
    flush()
  }
  function onLoad() { committed = true; flush() }
  function onRenderGone() { void dispose('render-process-gone') }
  function onDestroyed() { void dispose('scene-destroyed') }
  function revokeNextDocument() {
    const cleanup = () => {
      contents.removeListener('did-finish-load', onReloaded)
      contents.removeListener('destroyed', cleanup)
    }
    const onReloaded = () => {
      cleanup()
      try { contents.mainFrame?.send('colony:revoke') } catch {}
    }
    contents.once('did-finish-load', onReloaded)
    contents.once('destroyed', cleanup)
  }
  function onNavigation(/** @type {any} */ event, /** @type {string} */ _url, /** @type {boolean} */ inPlace, /** @type {boolean} */ mainFrame) {
    const main = typeof event.isMainFrame === 'boolean' ? event.isMainFrame : mainFrame
    const same = typeof event.isSameDocument === 'boolean' ? event.isSameDocument : inPlace
    if (main && !same) {
      if (committed || transferred || expectedFrame !== null) { revokeNextDocument(); void dispose('scene-navigation') }
      else readyEvent = null
    }
  }
  ipcMain.on('colony:scene-ready', onReady)
  ipcMain.on('colony:view:intent', onHostIntent)
  contents.on('did-finish-load', onLoad)
  contents.on('did-start-navigation', onNavigation)
  contents.on('render-process-gone', onRenderGone)
  contents.on('destroyed', onDestroyed)
  return { dispose, sendHostEvent }
}

/** @param {any} options */
export function registerColonyView(options) {
  const { ipcMain, getWindow } = options
  let current = /** @type {any} */ (null)
  let transition = Promise.resolve()
  let barrier = Promise.resolve()
  let epoch = 0
  let disposed = false
  const enabled = options.enabled ?? (() => false)
  const ownsHost = (/** @type {any} */ event) => {
    const win = getWindow()
    return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && /^rhythm:\/\/app\/index\.html#\/colony(?:\?.*)?$/.test(event.senderFrame.url)
  }
  const disposeCurrent = async () => {
    epoch++
    const record = current
    current = null
    if (!record) return barrier
    options.onDispose?.(record.attachment)
    barrier = barrier.then(async () => {
      let failure = /** @type {unknown} */ (null)
      const attempt = async (/** @type {() => any} */ work) => {
        try { await work() } catch (error) { failure ??= error }
      }
      // A headless record (list-only mode) never created a WebContentsView, partition or
      // scene channel, so it only ever owns the service/worker.
      if (record.headless) {
        await attempt(() => record.service.dispose())
      } else {
        let stopping = /** @type {Promise<void> | undefined} */ (undefined)
        await attempt(() => { stopping = record.channel?.dispose() })
        await attempt(() => { if (!record.win.isDestroyed()) record.win.contentView.removeChildView(record.view) })
        await attempt(() => { if (!record.view.webContents.isDestroyed()) record.view.webContents.close({ waitForBeforeUnload:false }) })
        await attempt(() => stopping)
        await attempt(() => record.service.dispose())
        for (const cleanup of record.cleanups) await attempt(cleanup)
        await attempt(() => record.partition.clearStorageData())
        await attempt(() => record.partition.protocol.unhandle('rhythm-colony'))
      }
      if (failure) throw failure
    })
    void barrier.catch(() => {})
    return barrier
  }
  const suspendCurrent = () => {
    const record = current
    if (!record || record.suspended) return false
    record.suspended = true
    if (!record.headless) {
      record.view.setBounds({ x:0,y:0,width:0,height:0 })
      record.channel?.sendHostEvent('host.visibility', { hidden:true })
      if (!record.win.isDestroyed()) record.win.webContents.focus()
    }
    return true
  }
  const resumeCurrent = () => {
    const record = current
    if (!record || !record.suspended) return false
    record.suspended = false
    if (!record.headless) record.channel?.sendHostEvent('host.visibility', { hidden:false })
    return true
  }
  // A list-only (headless) session runs the same owned worker without ever creating a
  // WebContentsView; a full-scene session additionally owns the native view/partition/channel.
  const attach = async (/** @type {any} */ event, /** @type {any[]} */ args) => {
    if (disposed || !enabled() || !ownsHost(event)) return { ok:false, reason:'Bot Crossing is disabled or unavailable in this window.' }
    let headless = false
    if (args.length === 1) {
      const value = args[0]
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 || typeof value.headless !== 'boolean') {
        return { ok:false, reason:'Bot Crossing is disabled or unavailable in this window.' }
      }
      headless = value.headless
    } else if (args.length !== 0) {
      return { ok:false, reason:'Bot Crossing is disabled or unavailable in this window.' }
    }
    if (current) {
      if (current.headless === headless) {
        resumeCurrent()
        return { ok:true, attachment:current.attachment }
      }
      // Switching modes: fully tear down the previous record (and its worker) before a
      // replacement is created below, so at most one worker ever exists at a time.
      try { await disposeCurrent() }
      catch (error) { return { ok:false, reason:error instanceof Error ? error.message : 'Bot Crossing teardown is incomplete.' } }
    }
    try { await barrier }
    catch (error) { return { ok:false, reason:error instanceof Error ? error.message : 'Bot Crossing teardown is incomplete.' } }
    const requestEpoch = ++epoch
    const win = getWindow()
    const dataDir = options.getDataDir?.()
    if (!dataDir || !path.isAbsolute(dataDir)) return { ok:false, reason:'Bot Crossing requires an active local profile.' }
    let service = /** @type {any} */ (null)
    let view
    try {
      const config = { artifactRoot:options.getArtifactRoot(), expectedSourceCommit:options.expectedSourceCommit, expectedElectronMajor:options.expectedElectronMajor ?? 40 }
      const documentId = randomUUID()
      service = createColonyService({ ...options, ...config, dataDir, sources:options.getSources(), enabled })
      await service.start({ documentId })
      if (disposed || epoch !== requestEpoch || !ownsHost(event) || !enabled()) throw new Error('Bot Crossing attachment revoked')
      if (headless) {
        const record = { headless:true, suspended:false, service, documentId, attachment:randomUUID(), cleanups:[] }
        current = record
        if (current !== record || epoch !== requestEpoch || !enabled()) throw new Error('Bot Crossing attachment revoked')
        return { ok:true, attachment:record.attachment }
      }
      const artifact = await resolveColonyArtifact(config)
      const electron = options.electron ?? await import('electron')
      view = new electron.WebContentsView({ webPreferences: { preload:artifact.preloadPath, partition:`colony-${randomUUID()}`, sandbox:true, contextIsolation:true, nodeIntegration:false, nodeIntegrationInSubFrames:false, webSecurity:true, webviewTag:false } })
      const contents = view.webContents
      const skin = await readFile(new URL('./colony-skin.css', import.meta.url), 'utf8')
      const partition = contents.session
      partition.protocol.handle('rhythm-colony', createColonyAssetHandler(artifact))
      partition.webRequest.onBeforeRequest((/** @type {any} */ details, /** @type {any} */ callback) => {
        let allowed = false
        try { const url = new URL(details.url); allowed = url.protocol === 'rhythm-colony:' && url.host === 'app' } catch {}
        callback({ cancel:!allowed })
      })
      partition.setPermissionRequestHandler((/** @type {any} */ _contents, /** @type {any} */ _permission, /** @type {any} */ callback) => callback(false))
      partition.setPermissionCheckHandler(() => false)
      const denyDownload = (/** @type {any} */ download) => download.preventDefault()
      partition.on('will-download', denyDownload)
      contents.setWindowOpenHandler(() => ({ action:'deny' }))
      contents.on('will-attach-webview', (/** @type {any} */ navigation) => navigation.preventDefault())
      contents.on('will-navigate', (/** @type {any} */ navigation) => navigation.preventDefault())
      contents.on('will-redirect', (/** @type {any} */ navigation) => navigation.preventDefault())
      contents.on('will-frame-navigate', (/** @type {any} */ navigation) => navigation.preventDefault())
      const record = { headless:false, suspended:false, win, view, partition, service, documentId, attachment:randomUUID(), channel:/** @type {ReturnType<typeof bindColonySceneChannel> | null} */(null), cleanups:/** @type {(() => void)[]} */ ([]) }
      record.channel = bindColonySceneChannel({ ipcMain, contents, frame:() => contents.mainFrame, documentId, service, MessageChannelMain:electron.MessageChannelMain,
        attachment:record.attachment, hostContents:win.webContents, hostFrame:event.senderFrame,
        hostAuthorized:() => current === record && !record.suspended && ownsHost(event),
        ownsThreadId:(/** @type {string} */ threadId) => options.ownsThreadId?.(threadId) === true,
        runAction:options.runAction, sceneThread:options.sceneThread,
        onSceneEvent:(/** @type {string} */ sceneEvent, /** @type {any} */ payload) => {
          if (current === record && !disposed) win.webContents.send('colony:view:event', { attachment:record.attachment, event:sceneEvent, payload })
        } })
      current = record
      const hostHashNavigation = () => { if (ownsHost(event)) resumeCurrent(); else suspendCurrent() }
      const hostDocumentNavigation = (/** @type {any} */ navigation, /** @type {string} */ _url, /** @type {boolean} */ inPlace, /** @type {boolean} */ mainFrame) => {
        const main = typeof navigation?.isMainFrame === 'boolean' ? navigation.isMainFrame : mainFrame
        const same = typeof navigation?.isSameDocument === 'boolean' ? navigation.isSameDocument : inPlace
        if (main && !same) void disposeCurrent().catch(() => {})
        else if (main) hostHashNavigation()
      }
      const hostGone = () => { void disposeCurrent().catch(() => {}) }
      win.webContents.on('did-navigate-in-page', hostHashNavigation)
      win.webContents.on('did-start-navigation', hostDocumentNavigation)
      win.webContents.on('render-process-gone', hostGone)
      win.webContents.on('destroyed', hostGone)
      record.cleanups.push(() => {
        win.webContents.removeListener('did-navigate-in-page', hostHashNavigation)
        win.webContents.removeListener('did-start-navigation', hostDocumentNavigation)
        win.webContents.removeListener('render-process-gone', hostGone)
        win.webContents.removeListener('destroyed', hostGone)
        partition.removeListener('will-download', denyDownload)
      })
      contents.on('render-process-gone', () => { if (current === record) void disposeCurrent().catch(() => {}) })
      view.setBounds({ x:0,y:0,width:0,height:0 })
      win.contentView.addChildView(view)
      await contents.loadURL(ENTRY)
      await contents.insertCSS(skin)
      const applySkin = () => { void contents.insertCSS(skin).catch(() => {}) }
      contents.on('did-finish-load', applySkin)
      record.cleanups.push(() => contents.removeListener('did-finish-load', applySkin))
      if (current !== record || epoch !== requestEpoch || !enabled()) throw new Error('Bot Crossing attachment revoked')
      return { ok:true, attachment:record.attachment }
    } catch (error) {
      let failure = error
      try {
        if (current) await disposeCurrent()
        else { if (view && !view.webContents.isDestroyed()) view.webContents.close({waitForBeforeUnload:false}); await service?.dispose() }
      } catch (teardownError) { failure = teardownError }
      return { ok:false, reason:failure instanceof Error ? failure.message : 'Bot Crossing unavailable' }
    }
  }
  /** @param {any} event @param {...any} args */
  function attachHandler(event, ...args) {
    const next = transition.then(() => attach(event, args))
    transition = next.then(() => {}, () => {})
    return next
  }
  ipcMain.handle('colony:view:attach', attachHandler)
  ipcMain.handle('colony:view:bounds', (/** @type {any} */ event, /** @type {any} */ value) => {
    if (!current || current.headless || !ownsHost(event) || !enabled() || value?.attachment !== current.attachment || !value.bounds) return false
    const { x,y,width,height } = value.bounds
    if (![x,y,width,height].every(Number.isFinite) || width < 0 || height < 0) return false
    resumeCurrent()
    const zoom = current.win.webContents.getZoomFactor()
    const area = current.win.getContentBounds()
    const left = Math.min(area.width, Math.max(0,Math.round(x*zoom)))
    const top = Math.min(area.height, Math.max(0,Math.round(y*zoom)))
    current.view.setBounds({ x:left,y:top,width:Math.max(0,Math.min(area.width-left,Math.round(width*zoom))),height:Math.max(0,Math.min(area.height-top,Math.round(height*zoom))) })
    return true
  })
  ipcMain.handle('colony:view:detach', async (/** @type {any} */ event, /** @type {any} */ value) => {
    if (!current || !ownsHost(event) || value?.attachment !== current.attachment) return false
    suspendCurrent(); return true
  })
  return { disposeCurrent,
    currentAttachment: () => current?.attachment ?? '',
    async requestHost(/** @type {any} */ value) {
      if (disposed || !current || !enabled() || !value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== 4 || value.attachment !== current.attachment || !/^host-\d{1,9}$/.test(value.id) ||
        typeof value.method !== 'string' || !value.payload || typeof value.payload !== 'object' || Array.isArray(value.payload)) {
        throw new Error('Bot Crossing inventory document is unavailable')
      }
      return current.service.request({ v:1, documentId:current.documentId, id:value.id, method:value.method, payload:value.payload })
    },
    async dispose() {
    disposed = true
    let failure = /** @type {unknown} */ (null)
    for (const work of [() => disposeCurrent(), () => transition, () => disposeCurrent()]) {
      try { await work() } catch (error) { failure ??= error }
    }
    for (const name of ['colony:view:attach','colony:view:bounds','colony:view:detach']) ipcMain.removeHandler(name)
    if (failure) throw failure
  } }
}
