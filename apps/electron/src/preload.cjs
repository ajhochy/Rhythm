const { contextBridge, ipcRenderer } = require('electron');

const appVersion = process.argv.find((value) => value.startsWith('--rhythm-shell-version='))?.slice(23) ?? 'unknown';
/** @param {string} name */
const runtimeValue = (name) => {
  const value = process.env[name]?.trim();
  return value || undefined;
};
const gateway = Object.freeze({
  apiBase: runtimeValue('RHYTHM_LIVE_API_URL'),
  engineBase: runtimeValue('RHYTHM_LIVE_ENGINE_URL'),
  productionApiBase: ipcRenderer.sendSync('rhythm:production-api:get'),
  qualificationLocalProductionApiBase: ipcRenderer.sendSync('rhythm:qualification-local-production-api:get') || undefined,
  setProductionApiBase: (/** @type {string} */ value) => ipcRenderer.invoke('rhythm:production-api:set', value),
});
const auth = Object.freeze({
  signInWithGoogle: () => ipcRenderer.invoke('rhythm:auth:google-sign-in'),
  currentSession: () => ipcRenderer.invoke('rhythm:auth:current-session'),
  logout: () => ipcRenderer.invoke('rhythm:auth:logout'),
});
// post-m1-p7-c4d/c4e: a narrow, purpose-built surface only — never an arbitrary-sign primitive.
// The private key never crosses this bridge, only its already-finished output (capability string,
// or a signature over server-supplied fields the main process itself builds the canonical string
// from). See src/human-approval-main-signer.mjs.
const humanApproval = Object.freeze({
  capability: () => ipcRenderer.invoke('rhythm:human-approval:capability'),
  /** @param {string} approvalId @param {'approved' | 'rejected'} status @param {string} decisionNonce @param {string | null} payloadDigest */
  signDecision: (approvalId, status, decisionNonce, payloadDigest) =>
    ipcRenderer.invoke('rhythm:human-approval:sign-decision', { approvalId, status, decisionNonce, payloadDigest }),
});
// Mirrors Flutter's AgentServerController state shape (starting/ready/failed + failureReason/
// stderrTail/errorMessage) — src/agent-server.mjs owns spawning; this just reports its state.
const agentServer = Object.freeze({
  status: () => ipcRenderer.invoke('rhythm:agent-server:status'),
  /** @param {(status: unknown) => void} callback */
  onStatusChange: (callback) => {
    const listener = (/** @type {unknown} */ _event, /** @type {unknown} */ snapshot) => callback(snapshot);
    ipcRenderer.on('rhythm:agent-server:status-changed', listener);
    return () => ipcRenderer.removeListener('rhythm:agent-server:status-changed', listener);
  },
  restart: () => ipcRenderer.invoke('rhythm:agent-server:restart'),
  getManualWorkstreams: () => ipcRenderer.invoke('rhythm:agent-server:manual-workstreams:get'),
  setManualWorkstreams: (/** @type {boolean} */ enabled) => ipcRenderer.invoke('rhythm:agent-server:manual-workstreams:set', enabled),
});
const updates = Object.freeze({ openDownloadPage: () => ipcRenderer.invoke('rhythm:updates:open-download') });
const dayflowDesktop = Object.freeze({
  getDayflowDesktopStatus: () => ipcRenderer.invoke('dayflow-desktop:get-status'),
  openDayflowDesktop: () => ipcRenderer.invoke('dayflow-desktop:open'),
});
// Native Dayflow view: the lease stays in this closure (never exposed), with a local monotonic
// epoch. A stale attach result is dropped WITHOUT detaching; detach revokes locally first.
let dayflowViewEpoch = 0;
/** @type {string | undefined} */
let dayflowViewLease;
const dayflowViewCall = (/** @type {string} */ channel, /** @type {Record<string, unknown>} */ extra) => {
  const lease = dayflowViewLease;
  return lease ? ipcRenderer.invoke(channel, { attachment: lease, ...extra }).then((result) => result === true, () => false) : Promise.resolve(false);
};
const dayflowView = Object.freeze({
  getStatus: () => ipcRenderer.invoke('dayflow:view:status').catch(() => ({ state: 'unavailable', code: 'unavailable' })),
  attach: async () => {
    const epoch = ++dayflowViewEpoch;
    dayflowViewLease = undefined;
    /** @type {any} */
    let result;
    try { result = await ipcRenderer.invoke('dayflow:view:attach'); } catch { result = undefined; }
    if (epoch !== dayflowViewEpoch) return { ok: false, reason: 'detached' };
    if (result && result.ok === true && typeof result.lease === 'string') {
      dayflowViewLease = result.lease;
      return { ok: true };
    }
    return { ok: false, reason: result && (result.reason === 'denied' || result.reason === 'detached') ? result.reason : 'unavailable' };
  },
  setBounds: (/** @type {unknown} */ bounds) => dayflowViewCall('dayflow:view:bounds', { bounds }),
  setBlocked: (/** @type {boolean} */ blocked) => dayflowViewCall('dayflow:view:blocked', { blocked }),
  detach: () => {
    ++dayflowViewEpoch;
    const call = dayflowViewCall('dayflow:view:detach', {});
    dayflowViewLease = undefined;
    return call;
  },
  returnFocus: () => dayflowViewCall('dayflow:view:return-focus', {}),
  // Qualification launches only (main answers the local-API probe only for its verified fixture actor, and registers
  // the readback handler only then): the live AppKit frame/visibility of the native view, for packaged tests.
  ...(gateway.qualificationLocalProductionApiBase
    ? { readAppliedFrame: () => ipcRenderer.invoke('dayflow:view:qualification-applied-frame') }
    : {}),
});
const hermes = Object.freeze({
  enabled: process.env.RHYTHM_HERMES_ENABLED !== '0',
  getStatus: () => ipcRenderer.invoke('hermes:get-status'),
  install: () => ipcRenderer.invoke('hermes:install'),
  restart: () => ipcRenderer.invoke('hermes:restart'),
  /** @param {(status: import('./hermes-server.mjs').Status) => void} callback */
  onStatus: (callback) => {
    const listener = (/** @type {unknown} */ _event, /** @type {import('./hermes-server.mjs').Status} */ snapshot) => callback(snapshot);
    ipcRenderer.on('hermes:status', listener);
    return () => ipcRenderer.removeListener('hermes:status', listener);
  },
});
// B3 owns this key independently of B2's `hermes` supervisor bridge. Keep the
// native attachment capability private so a stale document cannot reuse it.
let hermesViewEpoch = 0;
/** @type {string | undefined} */
let hermesViewAttachment;
const hermesView = Object.freeze({
  attach: async () => {
    const epoch = ++hermesViewEpoch;
    hermesViewAttachment = undefined;
    const result = await ipcRenderer.invoke('hermes:view:attach');
    if (epoch !== hermesViewEpoch) {
      if (result?.attachment) await ipcRenderer.invoke('hermes:view:detach', { attachment: result.attachment });
      return { ok: false, reason: 'detached' };
    }
    if (result?.ok === true && typeof result.attachment === 'string') hermesViewAttachment = result.attachment;
    // issue-1570-e: version/source/fallbackReason let the Hermes page state which artifact is
    // running and why, when an installed update failed and Rhythm fell back to the bundled copy.
    return {
      ok: result?.ok === true,
      ...(result?.reason ? { reason: result.reason } : {}),
      ...(typeof result?.hermesVersion === 'string' ? { version: result.hermesVersion } : {}),
      ...(result?.source === 'installed' || result?.source === 'factory' ? { source: result.source } : {}),
      ...(typeof result?.fallbackReason === 'string' ? { fallbackReason: result.fallbackReason } : {}),
    };
  },
  /** @param {{x: number, y: number, width: number, height: number}} bounds */
  setBounds: (bounds) => ipcRenderer.invoke('hermes:view:bounds', { attachment: hermesViewAttachment, bounds }),
  detach: () => {
    ++hermesViewEpoch;
    const attachment = hermesViewAttachment;
    hermesViewAttachment = undefined;
    return ipcRenderer.invoke('hermes:view:detach', { attachment });
  },
  /** @param {unknown} intent */
  sendIntent: (intent) => ipcRenderer.invoke('hermes:intent', { attachment: hermesViewAttachment, intent }),
  // issue-1570-e: main-owned native file dialog only; no renderer-supplied path ever crosses this
  // bridge. See hermes:update:install in main.mjs.
  installUpdate: () => ipcRenderer.invoke('hermes:update:install'),
});
let colonyViewEpoch = 0;
/** @type {string | undefined} */
let colonyViewAttachment;
const colonyView = Object.freeze({
  getStatus: () => ipcRenderer.invoke('colony:host:status'),
  discoverSources: () => ipcRenderer.invoke('colony:host:discover'),
  setEnabled: (/** @type {boolean} */ enabled) => ipcRenderer.invoke('colony:host:set-enabled', enabled),
  setSource: (/** @type {string} */ id, /** @type {boolean} */ enabled) => ipcRenderer.invoke('colony:host:set-source', { id, enabled }),
  /** @param {{headless?: boolean}} [options] List-only sessions pass {headless:true} so the
   * main process never creates a WebContentsView; omitted/false keeps the original wire shape. */
  attach: async (options) => {
    const epoch = ++colonyViewEpoch;
    colonyViewAttachment = undefined;
    const result = options?.headless
      ? await ipcRenderer.invoke('colony:view:attach', { headless: true })
      : await ipcRenderer.invoke('colony:view:attach');
    if (epoch !== colonyViewEpoch) {
      if (result?.attachment) await ipcRenderer.invoke('colony:view:detach', { attachment: result.attachment });
      return { ok: false, reason: 'detached' };
    }
    if (result?.ok === true && typeof result.attachment === 'string') colonyViewAttachment = result.attachment;
    return { ok: result?.ok === true, reason: result?.reason };
  },
  /** @param {{x:number,y:number,width:number,height:number}} bounds */
  setBounds: (bounds) => ipcRenderer.invoke('colony:view:bounds', { attachment: colonyViewAttachment, bounds }),
  /** @param {{generation?:string,cursor?:string,collection?:'threads'|'projects'|'warnings',limit?:number}} page */
  inventoryPage: async (page) => {
    const result = await ipcRenderer.invoke('colony:inventory:page', { attachment: colonyViewAttachment, page });
    if (result?.kind === 'inventory-error' && Object.keys(result).length === 2 && ['oversize', 'busy', 'revoked'].includes(result.code)) {
      const detail = result.code === 'oversize' ? 'Colony operation exceeds its size or capacity limit' : result.code === 'busy' ? 'Colony inventory is busy' : 'Colony inventory document was revoked';
      throw new Error(`[colony:${result.code}] ${detail}`);
    }
    return result;
  },
  /** @param {string} generation */
  inventoryCancel: (generation) => ipcRenderer.invoke('colony:inventory:cancel', { attachment: colonyViewAttachment, generation }),
  /** @param {'open'|'showParent'|'reveal'|'copyPath'|'archive'|'restore'|'viewed'} kind @param {string} id */
  runAction: (kind, id) => ipcRenderer.invoke('colony:action:run', { attachment: colonyViewAttachment, kind, id }),
  previewImport: () => ipcRenderer.invoke('colony:import:preview'),
  commitImport: () => ipcRenderer.invoke('colony:import:commit'),
  onReset: (/** @type {() => void} */ callback) => {
    const listener = () => callback();
    ipcRenderer.on('colony:host:reset', listener);
    return () => ipcRenderer.removeListener('colony:host:reset', listener);
  },
  /** @param {{event:string,payload:unknown}} intent */
  sendIntent: (intent) => ipcRenderer.send('colony:view:intent', { attachment: colonyViewAttachment, ...intent }),
  /** @param {(message:{event:string,payload:unknown}) => void} callback */
  onEvent: (callback) => {
    const listener = (/** @type {unknown} */ _event, /** @type {any} */ message) => {
      const sceneAction = message?.event === 'scene.action';
      if (!message || typeof message !== 'object' || Array.isArray(message) || Object.keys(message).length !== 3 ||
        message.attachment !== colonyViewAttachment || (!sceneAction && !['scene.select', 'scene.status'].includes(message.event)) ||
        !message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload) ||
        (sceneAction && (Object.keys(message.payload).sort().join(',') !== 'kind,ok,sessionId' || message.payload.ok !== true ||
          message.payload.kind !== 'rhythm-session' || typeof message.payload.sessionId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(message.payload.sessionId)))) return;
      callback({ event: message.event, payload: JSON.parse(JSON.stringify(message.payload)) });
    };
    ipcRenderer.on('colony:view:event', listener);
    return () => ipcRenderer.removeListener('colony:view:event', listener);
  },
  detach: () => {
    ++colonyViewEpoch;
    const attachment = colonyViewAttachment;
    colonyViewAttachment = undefined;
    return ipcRenderer.invoke('colony:view:detach', { attachment });
  },
});
// The attachment nonce stays inside this closure. The renderer gets only
// { ok: true } or { ok: false, reason? } and never supplies a nonce, URL,
// origin, path, or PID.
let openDesignViewEpoch = 0;
/** @type {string | undefined} */
let openDesignViewAttachment;
const openDesignView = Object.freeze({
  getStatus: () => ipcRenderer.invoke('open-design:status'),
  attach: async () => {
    const epoch = ++openDesignViewEpoch;
    openDesignViewAttachment = undefined;
    let result;
    try { result = await ipcRenderer.invoke('open-design:view:attach'); } catch { result = undefined; }
    // Discard a stale completion WITHOUT detaching: main may have handed the
    // same cached nonce to the newer attach. Main route/document guards
    // suspend or revoke the view on their own.
    if (epoch !== openDesignViewEpoch) return { ok: false, reason: 'detached' };
    const attachment = result?.ok === true && typeof result.attachment === 'string' && result.attachment ? result.attachment : undefined;
    openDesignViewAttachment = attachment;
    return attachment ? { ok: true } : { ok: false, ...(typeof result?.reason === 'string' ? { reason: result.reason } : {}) };
  },
  /** @param {{x: number, y: number, width: number, height: number}} bounds */
  setBounds: (bounds) => openDesignViewAttachment
    ? ipcRenderer.invoke('open-design:view:bounds', { attachment: openDesignViewAttachment, bounds })
    : Promise.resolve(false),
  detach: () => {
    ++openDesignViewEpoch;
    const attachment = openDesignViewAttachment;
    openDesignViewAttachment = undefined;
    return attachment ? ipcRenderer.invoke('open-design:view:detach', { attachment }) : Promise.resolve(false);
  },
});
// Renderer code can only reconcile pending approval IDs with the main process. Main validates the
// closed approval/session target schema and owns all text, presentation, dedupe, and navigation.
window.addEventListener('rhythm:approval-notifications', (event) => {
  if (!(event instanceof CustomEvent)) return;
  ipcRenderer.send('rhythm:approval-notifications:sync', event.detail);
});
// ponytail: validate again in main; an owned document is not proof of a trusted component.
window.addEventListener('rhythm:agent-notifications', (event) => {
  if (!(event instanceof CustomEvent)) return;
  const detail = event.detail;
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return;
  const keys = Object.keys(detail).sort().join(',');
  /** @param {unknown} value */
  const id = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  try { if (JSON.stringify(detail).length >= 2048 || detail.v !== 1) return; } catch { return; }
  if (detail.type === 'ready' && keys === 'type,v'
    || detail.type === 'viewing' && keys === 'displayed,sessionId,type,v' && typeof detail.displayed === 'boolean' && (detail.sessionId === null || id(detail.sessionId))
    || detail.type === 'arm' && keys === 'sessionId,type,v' && id(detail.sessionId)
    || detail.type === 'completion' && keys === 'sessionId,type,v' && id(detail.sessionId)
    || (detail.type === 'ask' || detail.type === 'resolve') && keys === 'family,requestId,sessionId,type,v' && ['permission', 'question'].includes(detail.family) && id(detail.sessionId) && id(detail.requestId)
    || detail.type === 'push' && keys === 'body,id,title,type,v' && Number.isSafeInteger(detail.id) && detail.id > 0 && typeof detail.title === 'string' && typeof detail.body === 'string') {
    ipcRenderer.send('rhythm:agent-notifications:sync', detail);
  }
});
ipcRenderer.on('rhythm:agent-notifications:permission', (_event, detail) => {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return;
  if (Object.keys(detail).sort().join(',') !== 'status,v' || detail.v !== 1
    || !['granted', 'denied', 'unknown', 'unsupported'].includes(detail.status)) return;
  window.dispatchEvent(new CustomEvent('rhythm:agent-notifications:permission', { detail: { v: 1, status: detail.status } }));
});
const aiAccounts = Object.freeze({
  getStatus: () => ipcRenderer.invoke('rhythm:ai-accounts:status'),
  setGrant: (/** @type {unknown} */ mutation) => ipcRenderer.invoke('rhythm:ai-accounts:set-grant', mutation),
  setMemorySearchConsent: (/** @type {unknown} */ mutation) => ipcRenderer.invoke('rhythm:ai-accounts:set-memory-consent', mutation),
});
// #1374 — secondary-desktop continuation. The Device token lives only in main
// (src/remote-environments.mjs); this surface never sees it, only opaque ids and results.
let remoteSubscriptionAttempt = 0;
const remoteEnvironments = Object.freeze({
  enabled: !['0', 'false'].includes((process.env.RHYTHM_REMOTE_ATTACH ?? '').toLowerCase()),
  list: () => ipcRenderer.invoke('remote-env:list'),
  /** @param {string} environmentId */
  connect: (environmentId) => ipcRenderer.invoke('remote-env:connect', environmentId),
  disconnect: () => ipcRenderer.invoke('remote-env:disconnect'),
  /** @param {{method:string,path:string,body?:unknown,headers?:Record<string,string>}} request */
  request: (request) => ipcRenderer.invoke('remote-env:request', request),
  /** @param {string} sessionId @param {(chunk: string) => void} onChunk @param {() => void} [onEnd] @param {Record<string,string>} [headers] */
  subscribe: (sessionId, onChunk, onEnd, headers) => {
    const attemptId = `remote_${++remoteSubscriptionAttempt}`;
    let active = true;
    const cleanup = () => {
      active = false;
      ipcRenderer.removeListener('remote-env:sse-chunk', chunkListener);
      ipcRenderer.removeListener('remote-env:sse-end', endListener);
    };
    const chunkListener = (/** @type {unknown} */ _event, /** @type {{sessionId:string,attemptId?:string,chunk:string} | null | undefined} */ message) => {
      if (active && message?.sessionId === sessionId && message?.attemptId === attemptId) onChunk(message.chunk);
    };
    const endListener = (/** @type {unknown} */ _event, /** @type {{sessionId:string,attemptId?:string} | null | undefined} */ message) => {
      if (!active || message?.sessionId !== sessionId || message?.attemptId !== attemptId) return;
      cleanup(); onEnd?.();
    };
    ipcRenderer.on('remote-env:sse-chunk', chunkListener);
    ipcRenderer.on('remote-env:sse-end', endListener);
    return ipcRenderer.invoke('remote-env:subscribe', sessionId, attemptId, headers).then(result => {
      if (result.state !== 'ok') cleanup();
      return Object.freeze({ ...result, unsubscribe: () => {
        cleanup(); return ipcRenderer.invoke('remote-env:unsubscribe', sessionId, attemptId);
      } });
    }, error => { cleanup(); throw error; });
  },
});
contextBridge.exposeInMainWorld('rhythmShell', Object.freeze({
  version: 7,
  appVersion,
  platform: process.platform,
  openExternal: (/** @type {string} */ url) => ipcRenderer.invoke('rhythm:shell:open-external', url),
  gateway,
  auth,
  humanApproval,
  agentServer,
  updates,
  dayflowDesktop,
  dayflowView,
  selectDirectory: () => ipcRenderer.invoke('shell:select-directory'),
  saveFile: (/** @type {string} */ suggestedName, /** @type {string} */ contents) => ipcRenderer.invoke('shell:save-file', { suggestedName, contents }),
  hermes,
  hermesView,
  colonyView,
  openDesignView,
  aiAccounts,
  remoteEnvironments,
}));
