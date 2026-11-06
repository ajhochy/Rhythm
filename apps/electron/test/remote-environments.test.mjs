// #1374 slice 1 — electron-remote-environment-custody.
// The Device grant issued by /relay/mobile-environments/:id/connect must never reach the renderer:
// this module is the only place in the Electron main process allowed to hold it.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  createRemoteEnvironmentsCustody,
  isAllowedRemoteGatewayRequest,
  registerRemoteEnvironments,
  remoteAttachEnabled,
} from '../src/remote-environments.mjs';

/** @param {number} status @param {unknown} body */
function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function grantStore() {
  /** @type {Buffer | null} */
  let stored = null;
  return {
    loadEncrypted: async () => stored,
    saveEncrypted: async (bytes) => { stored = bytes; },
    clearEncrypted: async () => { stored = null; },
    get raw() { return stored; },
  };
}

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`enc:${value}`),
  decryptString: (bytes) => bytes.toString('utf8').replace(/^enc:/, ''),
};

const CONNECT_PAYLOAD = {
  environmentId: 'host-1', hostId: 'host-1', deviceId: 'device-1',
  deviceToken: 'super-secret-device-token', gatewayBaseUrl: 'https://relay.example.invalid',
  capabilities: ['remote-attach-desktop-v1'],
};

function makeCustody(overrides = {}) {
  const store = grantStore();
  const calls = [];
  const fetchFn = overrides.fetchFn ?? (async () => { throw new Error('unexpected fetch'); });
  const custody = createRemoteEnvironmentsCustody({
    fetchFn: async (...args) => { calls.push(args); return fetchFn(...args); },
    getProductionApiBase: () => overrides.productionApiBase ?? 'https://api.example.invalid',
    getSessionToken: () => overrides.sessionToken ?? 'main-session-token',
    loadEncrypted: store.loadEncrypted, saveEncrypted: store.saveEncrypted, clearEncrypted: store.clearEncrypted,
    safeStorage: overrides.safeStorage ?? fakeSafeStorage,
    env: overrides.env ?? {},
  });
  return { custody, calls, store };
}

test('isAllowedRemoteGatewayRequest allows exactly the six mobile-gateway operations plus health', () => {
  const allowed = [
    ['GET', '/mobile-gateway/opencode/experimental/session'],
    ['GET', '/mobile-gateway/opencode/session/ses_1/message'],
    ['GET', '/mobile-gateway/sessions/ses_1/events'],
    ['POST', '/mobile-gateway/opencode/session/ses_1/prompt_async'],
    ['POST', '/mobile-gateway/opencode/permission/perm_1/reply'],
    ['POST', '/mobile-gateway/opencode/question/q_1/reply'],
    ['POST', '/mobile-gateway/opencode/session/ses_1/abort'],
    ['GET', '/mobile-gateway/health'],
  ];
  for (const [method, path] of allowed) assert.equal(isAllowedRemoteGatewayRequest(method, path), true, path);
});

test('isAllowedRemoteGatewayRequest rejects every other relay route', () => {
  const denied = [
    ['GET', '/mobile-gateway/devices'],
    ['DELETE', '/mobile-gateway/devices/device-1'],
    ['POST', '/mobile-gateway/pairing-codes'],
    ['GET', '/mobile-environments'],
    ['ALL', '/mobile-gateway/pty/anything'],
    ['GET', '/mobile-gateway/artifacts/some-id'],
    ['POST', '/mobile-gateway/opencode/session/ses_1/prompt_async/../../devices'],
    ['GET', '/mobile-gateway/opencode/experimental/session/../devices'],
  ];
  for (const [method, path] of denied) assert.equal(isAllowedRemoteGatewayRequest(method, path), false, path);
});

test('isAllowedRemoteGatewayRequest allows the message route\'s own before= cursor and rejects every other query shape', () => {
  const path = '/mobile-gateway/opencode/session/ses_1/message';
  assert.equal(isAllowedRemoteGatewayRequest('GET', `${path}?before=msg_20`), true, 'the real relay pagination param must be allowed');
  assert.equal(isAllowedRemoteGatewayRequest('GET', path), true, 'no query string at all must still be allowed');
  assert.equal(isAllowedRemoteGatewayRequest('GET', `${path}?cursor=msg_20`), false, 'cursor is not a relay param for this route');
  assert.equal(isAllowedRemoteGatewayRequest('GET', `${path}?before=msg_20&limit=999`), false, 'no other key may ride alongside before');
  assert.equal(isAllowedRemoteGatewayRequest('GET', `${path}?before=../../etc`), false, 'before must be an opaque id, not a path trick');
  assert.equal(isAllowedRemoteGatewayRequest('GET', `${path}?before=a&before=b`), false, 'a repeated key is rejected outright, not just its first value');
  assert.equal(isAllowedRemoteGatewayRequest('GET', '/mobile-gateway/health?before=msg_20'), false, 'a route with no query contract rejects any query string');
});

test('isAllowedRemoteGatewayRequest rejects protocol-relative and absolute URLs even when the suffix looks allowed', () => {
  assert.equal(isAllowedRemoteGatewayRequest('GET', '//evil.example/mobile-gateway/health'), false);
  assert.equal(isAllowedRemoteGatewayRequest('GET', 'https://evil.example/mobile-gateway/health'), false);
});

test('remoteAttachEnabled defaults on and is disabled only by an explicit 0/false', () => {
  assert.equal(remoteAttachEnabled({}), true);
  assert.equal(remoteAttachEnabled({ RHYTHM_REMOTE_ATTACH: '0' }), false);
  assert.equal(remoteAttachEnabled({ RHYTHM_REMOTE_ATTACH: 'false' }), false);
  assert.equal(remoteAttachEnabled({ RHYTHM_REMOTE_ATTACH: '1' }), true);
});

test('listEnvironments calls production /relay/mobile-environments with the main session bearer', async () => {
  const { custody, calls } = makeCustody({
    fetchFn: async () => jsonResponse(200, { environments: [{ id: 'host-1', name: 'Rhythm Mac', status: 'online', historyAvailable: true }] }),
  });
  const result = await custody.listEnvironments();
  assert.equal(result.state, 'ok');
  assert.equal(result.environments.length, 1);
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(String(url), 'https://api.example.invalid/relay/mobile-environments');
  assert.equal(init.headers.Authorization, 'Bearer main-session-token');
});

test('connect stores the device token only via safeStorage and never returns it to the caller', async () => {
  const { custody, calls, store } = makeCustody({ fetchFn: async () => jsonResponse(201, CONNECT_PAYLOAD) });
  const result = await custody.connect('host-1');
  assert.equal(result.state, 'connected');
  assert.equal(result.deviceId, 'device-1');
  assert.equal(JSON.stringify(result).includes('super-secret-device-token'), false, 'device token must not reach the IPC result');
  assert.ok(store.raw, 'grant must be persisted');
  assert.equal(store.raw.toString('utf8').includes('super-secret-device-token'), true);
  assert.equal(store.raw.toString('utf8').startsWith('enc:'), true, 'grant bytes must be the encrypted envelope, not plaintext');
  const [url, init] = calls[0];
  assert.equal(String(url), 'https://api.example.invalid/relay/mobile-environments/host-1/connect');
  assert.equal(init.headers.Authorization, 'Bearer main-session-token');
});

test('connect declares the remote-attach capability the relay requires before it returns one', async () => {
  // Mirrors relay_gateway_routes.ts: `capabilities` is included only when the request carries the capability header.
  const { custody, store } = makeCustody({
    fetchFn: async (_url, init) => {
      const { capabilities, ...grant } = CONNECT_PAYLOAD;
      return jsonResponse(201, init.headers['X-Rhythm-Client-Capability'] === 'remote-attach-desktop-v1' ? { ...grant, capabilities } : grant);
    },
  });
  const result = await custody.connect('host-1');
  assert.equal(result.state, 'connected');
  assert.ok(store.raw, 'the relay-issued grant must be persisted');
});

test('connect surfaces a 503 mac-offline response as a distinct state without throwing', async () => {
  const { custody } = makeCustody({ fetchFn: async () => jsonResponse(503, { error: 'mac_offline' }) });
  const result = await custody.connect('host-1');
  assert.equal(result.state, 'offline');
});

test('request rejects a disallowed path before any network call', async () => {
  const { custody, calls } = makeCustody();
  await assert.rejects(() => custody.request({ method: 'GET', path: '/mobile-gateway/devices' }));
  assert.equal(calls.length, 0);
});

test('request attaches the Device token and capability header, and passes through only the project id header', async () => {
  const { store } = makeCustody({ fetchFn: async () => jsonResponse(201, CONNECT_PAYLOAD) });
  await createRemoteEnvironmentsCustody({
    fetchFn: async () => jsonResponse(201, CONNECT_PAYLOAD),
    getProductionApiBase: () => 'https://api.example.invalid', getSessionToken: () => 'main-session-token',
    loadEncrypted: store.loadEncrypted, saveEncrypted: store.saveEncrypted, clearEncrypted: store.clearEncrypted,
    safeStorage: fakeSafeStorage, env: {},
  }).connect('host-1');
  const captured = [];
  const forwarding = createRemoteEnvironmentsCustody({
    fetchFn: async (url, init) => { captured.push([url, init]); return jsonResponse(200, { ok: true }); },
    getProductionApiBase: () => 'https://api.example.invalid', getSessionToken: () => 'main-session-token',
    loadEncrypted: store.loadEncrypted, saveEncrypted: store.saveEncrypted, clearEncrypted: store.clearEncrypted,
    safeStorage: fakeSafeStorage, env: {},
  });
  const result = await forwarding.request({
    method: 'GET', path: '/mobile-gateway/opencode/experimental/session',
    headers: { 'X-Rhythm-Project-ID': 'project-1', 'X-Evil-Header': 'nope' },
  });
  assert.equal(result.state, 'ok');
  const [url, init] = captured[0];
  assert.equal(String(url), 'https://relay.example.invalid/relay/mobile-gateway/opencode/experimental/session');
  assert.equal(init.headers.Authorization, 'Device super-secret-device-token');
  assert.equal(init.headers['X-Rhythm-Client-Capability'], 'remote-attach-desktop-v1');
  assert.equal(init.headers['X-Rhythm-Project-ID'], 'project-1');
  assert.equal(init.headers['X-Evil-Header'], undefined);
});

test('a 401 from a forwarded request clears the stored grant and reports revoked', async () => {
  const { custody, store } = makeCustody({ fetchFn: async () => jsonResponse(201, CONNECT_PAYLOAD) });
  await custody.connect('host-1');
  assert.ok(store.raw);
  const revoking = createRemoteEnvironmentsCustody({
    fetchFn: async () => jsonResponse(401, { error: 'revoked' }),
    getProductionApiBase: () => 'https://api.example.invalid',
    getSessionToken: () => 'main-session-token',
    loadEncrypted: () => Promise.resolve(store.raw),
    saveEncrypted: async () => {},
    clearEncrypted: async () => { store.raw !== null && (await store.clearEncrypted()); },
    safeStorage: fakeSafeStorage, env: {},
  });
  const result = await revoking.request({ method: 'GET', path: '/mobile-gateway/opencode/experimental/session' });
  assert.equal(result.state, 'revoked');
  assert.equal(store.raw, null);
});

test('the kill switch disables every handler and makes no network call even with a stored grant', async () => {
  const { custody, calls } = makeCustody({ env: { RHYTHM_REMOTE_ATTACH: '0' }, fetchFn: async () => jsonResponse(200, {}) });
  assert.deepEqual(await custody.listEnvironments(), { state: 'disabled' });
  assert.deepEqual(await custody.connect('host-1'), { state: 'disabled' });
  assert.deepEqual(await custody.request({ method: 'GET', path: '/mobile-gateway/health' }), { state: 'disabled' });
  assert.deepEqual(await custody.subscribe('ses_1', () => {}), { state: 'disabled' });
  assert.equal(calls.length, 0);
});

test('subscribe streams chunks to the caller and stop() ends the stream', async () => {
  const encoder = new TextEncoder();
  let aborted = false;
  const setup = makeCustody({ fetchFn: async () => jsonResponse(201, CONNECT_PAYLOAD) });
  await setup.custody.connect('host-1');
  const streamed = [];
  const withGrant = createRemoteEnvironmentsCustody({
    fetchFn: async (_url, init) => {
      init.signal.addEventListener('abort', () => { aborted = true; });
      return { ok: true, status: 200, body: (async function* () { yield encoder.encode('data: {"type":"session.status"}\n\n'); })() };
    },
    getProductionApiBase: () => 'https://api.example.invalid', getSessionToken: () => 'main-session-token',
    loadEncrypted: setup.store.loadEncrypted, saveEncrypted: async () => {}, clearEncrypted: async () => {},
    safeStorage: fakeSafeStorage, env: {},
  });
  const result = await withGrant.subscribe('ses_1', (chunk) => streamed.push(chunk));
  assert.equal(result.state, 'ok');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streamed.join(''), 'data: {"type":"session.status"}\n\n');
  result.stop();
  assert.equal(aborted, true);
});

test('subscribe rejects a session id that would build a disallowed path', async () => {
  const { custody, calls } = makeCustody({ fetchFn: async () => jsonResponse(201, CONNECT_PAYLOAD) });
  await custody.connect('host-1');
  await assert.rejects(() => custody.subscribe('../devices', () => {}));
  assert.equal(calls.length, 1, 'only the connect() call should have reached the network');
});

// --- registerRemoteEnvironments: IPC sender validation + SSE fan-out ---

function fakeWebContents(url = 'rhythm://app/index.html#/agents') {
  const emitter = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    mainFrame: { url },
    sent: [],
    send(channel, payload) { this.sent.push([channel, payload]); },
  });
  return emitter;
}

function fakeIpcMain() {
  const handlers = new Map();
  return { handle: (channel, fn) => handlers.set(channel, fn), handlers };
}

test('registerRemoteEnvironments rejects an event whose sender is not the owned main window document', async () => {
  const contents = fakeWebContents();
  const otherContents = fakeWebContents();
  const window = { webContents: contents, isDestroyed: () => false };
  const ipcMain = fakeIpcMain();
  const custody = { listEnvironments: async () => ({ state: 'ok', environments: [] }) };
  registerRemoteEnvironments({ ipcMain, getWindow: () => window, custody });
  const list = ipcMain.handlers.get('remote-env:list');
  await assert.rejects(() => Promise.resolve(list({ sender: otherContents, senderFrame: otherContents.mainFrame })));
  const result = await list({ sender: contents, senderFrame: contents.mainFrame });
  assert.deepEqual(result, { state: 'ok', environments: [] });
});

test('registerRemoteEnvironments streams subscribe chunks only to the requesting webContents and stops on destroy', async () => {
  const contents = fakeWebContents();
  const window = { webContents: contents, isDestroyed: () => false };
  const ipcMain = fakeIpcMain();
  let stopped = false;
  let onChunk, onEnd;
  const custody = {
    subscribe: async (_sessionId, chunkCallback, endCallback) => { onChunk = chunkCallback; onEnd = endCallback; return { state: 'ok', stop: () => { stopped = true; } }; },
  };
  registerRemoteEnvironments({ ipcMain, getWindow: () => window, custody });
  const subscribe = ipcMain.handlers.get('remote-env:subscribe');
  const result = await subscribe({ sender: contents, senderFrame: contents.mainFrame }, 'ses_1');
  assert.equal(result.state, 'ok');
  onChunk('hello');
  assert.deepEqual(contents.sent.at(-1), ['remote-env:sse-chunk', { sessionId: 'ses_1', chunk: 'hello' }]);
  contents.emit('destroyed');
  assert.equal(stopped, true);
});

test('registerRemoteEnvironments forwards a natural stream end (not just an explicit stop) to the renderer', async () => {
  const contents = fakeWebContents();
  const window = { webContents: contents, isDestroyed: () => false };
  const ipcMain = fakeIpcMain();
  let onEnd;
  const custody = {
    subscribe: async (_sessionId, _chunkCallback, endCallback) => { onEnd = endCallback; return { state: 'ok', stop: () => {} }; },
  };
  registerRemoteEnvironments({ ipcMain, getWindow: () => window, custody });
  const subscribe = ipcMain.handlers.get('remote-env:subscribe');
  await subscribe({ sender: contents, senderFrame: contents.mainFrame }, 'ses_1');
  onEnd(); // the relay/uplink dropped the connection on its own, no unsubscribe was called
  assert.deepEqual(contents.sent.at(-1), ['remote-env:sse-end', { sessionId: 'ses_1' }]);
});

// Bug: the old attempt's end/unsubscribe used only sessionId and stopped its replacement.
test('remote attempt identity fences late stop/end/chunk and preserves HTTP terminal status', async () => {
  const contents = fakeWebContents(), ipcMain = fakeIpcMain(), attempts = [];
  const custody = { subscribe: async (_id, chunk, end) => { const a = {chunk,end,stops:0}; attempts.push(a); return {state:'ok',stop:()=>{a.stops++;}}; } };
  registerRemoteEnvironments({ipcMain,getWindow:()=>({webContents:contents,isDestroyed:()=>false}),custody});
  const event={sender:contents,senderFrame:contents.mainFrame};
  const sub=ipcMain.handlers.get('remote-env:subscribe'), unsub=ipcMain.handlers.get('remote-env:unsubscribe');
  await sub(event,'same','attempt1'); await sub(event,'same','attempt2');
  const count=contents.sent.length; attempts[0].end(); attempts[0].chunk('old'); await unsub(event,'same','attempt1');
  assert.equal(contents.sent.length,count); assert.equal(attempts[1].stops,0);
  attempts[1].chunk('new'); assert.deepEqual(contents.sent.at(-1),['remote-env:sse-chunk',{sessionId:'same',attemptId:'attempt2',chunk:'new'}]);
  await unsub(event,'same','attempt2'); assert.equal(attempts[1].stops,1);
  custody.subscribe=async()=>({state:'error',status:403});
  assert.deepEqual(await sub(event,'same','attempt3'),{state:'error',status:403});
});

test('pending old same-session subscribe completion cannot replace new attempt or survive navigation', async () => {
  const contents=fakeWebContents(), ipcMain=fakeIpcMain(); let release,oldStops=0,newStops=0;
  const pending=new Promise(r=>{release=r;}); let calls=0;
  const custody={subscribe:async()=>++calls===1?pending:{state:'ok',stop:()=>{newStops++;}}};
  registerRemoteEnvironments({ipcMain,getWindow:()=>({webContents:contents,isDestroyed:()=>false}),custody});
  const event={sender:contents,senderFrame:contents.mainFrame},sub=ipcMain.handlers.get('remote-env:subscribe');
  const old=sub(event,'same','old'); await sub(event,'same','new'); release({state:'ok',stop:()=>{oldStops++;}}); await old;
  assert.equal(oldStops,1); assert.equal(newStops,0);
  await ipcMain.handlers.get('remote-env:unsubscribe')(event,'same','new'); assert.equal(newStops,1);
  let finish; custody.subscribe=async()=>new Promise(r=>{finish=r;}); const navigating=sub(event,'same','navigating');
  contents.mainFrame={url:'https://foreign.invalid'}; finish({state:'ok',stop:()=>{oldStops++;}}); await navigating;
  assert.equal(oldStops,2);
});

test('late old grant HTTP 401 cannot revoke newly connected environment', async () => {
  let finish; const pending=new Promise(r=>{finish=r;}); let connects=0;
  const {custody}=makeCustody({fetchFn:async(url)=>String(url).endsWith('/connect')?jsonResponse(201,{...CONNECT_PAYLOAD,hostId:`host_${++connects}`}):pending});
  await custody.connect('host_1'); const request=custody.request({method:'GET',path:'/mobile-gateway/health'});
  await Promise.resolve(); await custody.connect('host_2'); finish(jsonResponse(401,{}));
  assert.equal((await request).state,'not_connected');
});

test('main auth switch retires late connection grant and blocks former account request', async () => {
  let token='synthetic_a',finish; const store=grantStore();
  const custody=createRemoteEnvironmentsCustody({getProductionApiBase:()=> 'https://relay.invalid',getSessionToken:()=>token,
    ...store,safeStorage:fakeSafeStorage,env:{},fetchFn:async()=>new Promise(r=>{finish=r;})});
  const pending=custody.connect('host_1'); token='synthetic_b'; finish(jsonResponse(201,CONNECT_PAYLOAD));
  assert.equal((await pending).state,'signed_out');
  assert.equal((await custody.request({method:'GET',path:'/mobile-gateway/health'})).state,'not_connected');
});

test('persisted grant restores only for the exact authenticated account binding; legacy unbound grant is held', async () => {
  const setup=makeCustody({fetchFn:async()=>jsonResponse(201,CONNECT_PAYLOAD)});await setup.custody.connect('host-1');
  for(const [token,bytes] of [['different_synthetic_account',setup.store.raw],['main-session-token',Buffer.from(`enc:${JSON.stringify(CONNECT_PAYLOAD)}`)]]) {
    let requests=0;const custody=createRemoteEnvironmentsCustody({fetchFn:async()=>{requests++;return jsonResponse(200,[]);},
      getProductionApiBase:()=> 'https://api.example.invalid',getSessionToken:()=>token,
      loadEncrypted:async()=>bytes,saveEncrypted:async()=>{},clearEncrypted:async()=>{},safeStorage:fakeSafeStorage,env:{}});
    assert.equal((await custody.request({method:'GET',path:'/mobile-gateway/health'})).state,'not_connected');assert.equal(requests,0);
  }
});

test('canonical response byte ceiling cancels actual reader and reports held history', async () => {
  let cancelled=0,reads=0;
  const setup=makeCustody({fetchFn:async(url)=>String(url).endsWith('/connect')?jsonResponse(201,CONNECT_PAYLOAD):{
    ok:true,status:200,body:{getReader:()=>({read:async()=>({done:false,value:new Uint8Array(1024*1024)}),cancel:async()=>{cancelled++;},releaseLock(){reads++;}})},headers:{get:()=>null}}});
  await setup.custody.connect('host-1');const result=await setup.custody.request({method:'GET',path:'/mobile-gateway/opencode/session/s1/message'});
  assert.equal(result.state,'history_limit');assert.equal(cancelled,1);assert.equal(reads,1);
});

test('request admitted before async grant load cannot execute against a later environment', async () => {
  let finishLoad; const loading=new Promise(r=>{finishLoad=r;}); const forwarded=[];
  const custody=createRemoteEnvironmentsCustody({getProductionApiBase:()=> 'https://api.invalid',getSessionToken:()=> 'synthetic',
    loadEncrypted:()=>loading,saveEncrypted:async()=>{},clearEncrypted:async()=>{},safeStorage:fakeSafeStorage,env:{},
    fetchFn:async(url)=>{forwarded.push(String(url));return jsonResponse(201,CONNECT_PAYLOAD);}});
  const old=custody.request({method:'POST',path:'/mobile-gateway/opencode/session/same/prompt_async',body:{messageID:'old'}});
  await custody.connect('new_host'); finishLoad(null);
  assert.equal((await old).state,'not_connected');assert.equal(forwarded.length,1);assert.ok(forwarded[0].endsWith('/connect'));
});

test('terminal canonical denial keeps its status without reading an error body', async () => {
  const setup=makeCustody({fetchFn:async(url)=>String(url).endsWith('/connect')?jsonResponse(201,CONNECT_PAYLOAD):{
    ok:false,status:403,text:async()=>{throw new Error('must not read private/error body');}}});
  await setup.custody.connect('host-1');
  assert.deepEqual(await setup.custody.request({method:'GET',path:'/mobile-gateway/opencode/session/s1/message'}),{state:'ok',status:403,body:''});
});

// Real custody with the same asynchronous save/clear contract used by main.mjs.
// Only storage and HTTP are inert; generation checks, envelope load, connect, disconnect
// and restarted request admission all execute the production implementation.
function delayedGrantPersistenceFixture() {
  let stored = null, saves = 0, clears = 0, release, started;
  const firstSaveStarted = new Promise(resolve => { started = resolve; });
  const firstSaveRelease = new Promise(resolve => { release = resolve; });
  const forwarded = [];
  const settings = {
    getProductionApiBase: () => 'https://api.example.invalid',
    getSessionToken: () => 'synthetic-stable-account',
    loadEncrypted: async () => stored,
    saveEncrypted: async bytes => {
      if (++saves === 1) { started(); await firstSaveRelease; }
      stored = bytes;
    },
    clearEncrypted: async () => { clears++; stored = null; },
    safeStorage: fakeSafeStorage, env: {},
    fetchFn: async url => {
      const value = String(url), match = value.match(/\/mobile-environments\/([^/]+)\/connect$/);
      if (match) return jsonResponse(201, { ...CONNECT_PAYLOAD, hostId: match[1], gatewayBaseUrl: `https://${match[1]}.relay.example.invalid` });
      forwarded.push(value); return jsonResponse(200, []);
    },
  };
  return {
    custody: createRemoteEnvironmentsCustody(settings), firstSaveStarted, release,
    restart: () => createRemoteEnvironmentsCustody(settings), forwarded,
    get stored() { return stored; }, get clears() { return clears; },
  };
}
const flushGrantPersistence = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };

test('completed disconnect cannot be resurrected by a delayed prior encrypted save after restart', async () => {
  const f = delayedGrantPersistenceFixture();
  const connecting = f.custody.connect('host-old'); await f.firstSaveStarted;
  const disconnecting = f.custody.disconnect(); await flushGrantPersistence();
  const clearsBeforeRelease = f.clears;
  f.release();
  const [oldResult] = await Promise.all([connecting, disconnecting]);
  assert.equal(oldResult.state, 'signed_out');
  const result = await f.restart().request({ method: 'GET', path: '/mobile-gateway/health' });
  assert.equal(result.state, 'not_connected', 'the exact same account cannot restore the disconnected grant');
  assert.equal(f.stored, null);
  assert.equal(f.forwarded.length, 0, 'no retired Device grant is dispatched after restart');
  assert.equal(clearsBeforeRelease, 0, 'clear waits for an already admitted save');
  assert.equal(f.clears, 1);
});

test('delayed older connection save cannot replace the newer connection persisted envelope', async () => {
  const f = delayedGrantPersistenceFixture();
  const oldConnect = f.custody.connect('host-old'); await f.firstSaveStarted;
  const newConnect = f.custody.connect('host-new'); await flushGrantPersistence();
  f.release();
  const [oldResult, newResult] = await Promise.all([oldConnect, newConnect]);
  assert.equal(oldResult.state, 'signed_out');
  assert.equal(newResult.state, 'connected'); assert.equal(newResult.environmentId, 'host-new');
  const result = await f.restart().request({ method: 'GET', path: '/mobile-gateway/health' });
  assert.equal(result.state, 'ok');
  assert.deepEqual(f.forwarded, ['https://host-new.relay.example.invalid/relay/mobile-gateway/health']);
});
