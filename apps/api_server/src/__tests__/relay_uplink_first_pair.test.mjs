import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

// Bug: an API started before its first mobile pairing kept sending hello.userId=0
// forever, even after a device was paired and the real relay required that owner.
// No application imports: actual source is transpiled into closed, inert seams.
const source = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');
const clientSource = source('../services/relay_uplink_client.ts');
const protocolSource = source('../services/relay_uplink_protocol.ts');
const repositorySource = source('../repositories/mobile_devices_repository.ts');
const bootstrapSource = source('../server.ts');
const relaySource = source('../services/relay_uplink_server.ts');

function evaluate(text, globals = {}, modules = {}) {
  const module = { exports: {} };
  const output = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(output, {
    module, exports: module.exports, Buffer, ...globals,
    require(name) {
      assert.ok(Object.hasOwn(modules, name), `unexpected module boundary: ${name}`);
      return modules[name];
    },
  }, { timeout: 1000 });
  return module.exports;
}

function oneNode(text, predicate) {
  const tree = ts.createSourceFile('actual.ts', text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.equal(found.length, 1, 'actual source boundary must remain unique');
  return found[0].getText(tree);
}

const bootstrapExpression = oneNode(bootstrapSource, (node) =>
  ts.isNewExpression(node) && node.expression.getText() === 'RelayUplinkClient');
const acceptMethod = oneNode(relaySource, (node) =>
  ts.isMethodDeclaration(node) && node.name.getText() === 'acceptConnection');
const rawTextFunction = oneNode(relaySource, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'rawText');
const validIdentityFunction = oneNode(relaySource, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'validIdentity');

function relayFirstPairHarness() {
  const forbidden = () => { throw new Error('unexpected external operation'); };
  const state = { schema: false, rows: [], failOwnerRead: false, health: { hostId: 'fixture-host' } };
  const db = {
    exec() {}, // Real repository schema SQL is inert here; no native DB is loaded.
    prepare(sql) {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.includes('FROM sqlite_master')) return { get: () => state.schema ? { present: 1 } : undefined };
      if (query.startsWith('SELECT DISTINCT user_id')) return { all() {
        if (state.failOwnerRead) throw new Error('controlled owner lookup failure');
        return [...new Set(state.rows.map((row) => row.user_id))].slice(0, 2).map((user_id) => ({ user_id }));
      } };
      if (query.startsWith('SELECT DISTINCT host_id, user_id')) return { all: () => state.rows.slice(0, 2) };
      if (query === 'SELECT * FROM mobile_devices') return { all: () => state.rows.map((row) => ({ ...row })) };
      throw new Error('unexpected database query');
    },
  };
  const timers = new Set();
  const timerGlobals = {
    setInterval() { const timer = { unref() {} }; timers.add(timer); return timer; },
    clearInterval(timer) { timers.delete(timer); },
    setTimeout: forbidden, clearTimeout: forbidden,
  };
  class InertSocket extends EventEmitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    static created = [];
    readyState = InertSocket.CONNECTING;
    frames = [];
    closeCode = null;
    constructor(url, options) { super(); this.url = url; this.options = options; InertSocket.created.push(this); }
    open() { this.readyState = InertSocket.OPEN; this.emit('open'); }
    send(text, callback) { this.frames.push(JSON.parse(text)); callback?.(); }
    close(code = 1000) { if (this.readyState === InertSocket.CLOSED) return; this.closeCode = code; this.readyState = InertSocket.CLOSED; this.emit('close'); }
    terminate() { this.close(1006); }
    ping() {}
  }
  const protocol = evaluate(protocolSource);
  const repository = evaluate(repositorySource);
  const logger = { warn() {}, error() {}, info() {} };
  const { RelayUplinkClient } = evaluate(clientSource, {
    ...timerGlobals, fetch: forbidden,
  }, {
    ws: { WebSocket: InertSocket },
    'node:fs/promises': { readFile: forbidden },
    '../database/db': { getDb: () => db },
    '../utils/logger': { logger },
    '../repositories/relay_outbox_repository': { RelayOutboxRepository: class { constructor() { forbidden(); } } },
    './opencode_event_hub': { OpencodeEventHub: class { constructor() { forbidden(); } } },
    './relay_uplink_protocol': protocol,
  });
  const options = () => ({
    urls: ['ws://inert.invalid/mac/uplink'], bearer: 'synthetic-bearer', userId: 7,
    machineId: 'fallback-host', hub: { subscribe: forbidden },
    healthProvider: async () => state.health, devicesProvider: async () => ({ devices: state.rows }),
    dispatchBaseUrl: 'http://inert.invalid', fetchFn: forbidden,
  });
  const createFromBootstrap = () => evaluate(`module.exports.client = (${bootstrapExpression});`, {
    RelayUplinkClient, env: { relayUrls: options().urls, relayBearer: 'synthetic-bearer' },
    os: { hostname: () => 'fallback-host' }, opencodeEventHub: { subscribe: forbidden },
    getDb: () => db, findSolePairedUserId: repository.findSolePairedUserId,
    gatewayBase: 'http://inert.invalid',
    fetch: async () => ({ json: async () => state.health }),
  }).client;
  const pair = (userId = 7, hostId = 'fixture-host') => {
    state.schema = true;
    state.rows = [{ user_id: userId, host_id: hostId, revoked_at: null }];
  };
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const dial = async (client) => {
    // Exercise the actual dial/open/initialization/close handlers without start's
    // background hub/backoff loop, any timer callback, or a network constructor.
    client.running = true;
    const closed = client.dial(options().urls[0]);
    const socket = InertSocket.created.at(-1);
    socket.open();
    await turn();
    return { socket, closed, async close() { socket.close(); await closed; assert.equal(timers.size, 0); } };
  };
  const admitHello = (frame, authenticatedUserId = 7) => {
    // The actual server admission method, with only transport/storage seams.
    // The user ID argument is already bearer-authenticated in production; this
    // seam does not claim to test the external bearer validator or HTTP upgrade.
    const { Boundary } = evaluate(`${rawTextFunction}\n${validIdentityFunction}\nexport class Boundary { ${acceptMethod} }`, {
      ...timerGlobals, WebSocket: InertSocket, getDb: () => db,
      initializeMobilePairingSchema: repository.initializeMobilePairingSchema,
      MobileDevicesRepository: repository.MobileDevicesRepository,
      ...protocol, logger, UPLINK_IDLE_TIMEOUT_MS: 60000, UPLINK_PING_INTERVAL_MS: 20000,
      lastAppliedSeq: () => 0,
    });
    const boundary = new Boundary();
    Object.assign(boundary, {
      connections: new Set(), requireEnrollment: true, active: null, mirrorOrigins: new Map(),
      credentialRecheckIntervalMs: 30000, credentialRecheckTimeoutMs: 6000,
      bearerValidator: forbidden, stampUplink() {}, setOffline() {},
      disconnect(connection) {
        timerGlobals.clearInterval(connection.recheckTimer);
        timerGlobals.clearInterval(connection.heartbeatTimer);
        this.connections.delete(connection);
      },
    });
    const socket = new InertSocket('inert', {});
    socket.readyState = InertSocket.OPEN;
    boundary.acceptConnection(socket, authenticatedUserId, 'synthetic-bearer');
    socket.emit('message', Buffer.from(protocol.serializeUplinkFrame(frame)), false);
    const result = { accepted: boundary.active !== null, closeCode: socket.closeCode, frames: socket.frames };
    socket.close();
    assert.equal(timers.size, 0);
    return result;
  };
  return { state, pair, createFromBootstrap, options, RelayUplinkClient, dial, turn, admitHello, timers };
}

test('bootstrap created before pairing sends the newly paired owner in its first hello', async () => {
  const h = relayFirstPairHarness();
  const client = h.createFromBootstrap();
  h.pair();
  const connection = await h.dial(client);
  try {
    assert.equal(connection.socket.frames[0]?.userId, 7);
    assert.deepEqual(connection.socket.frames.map(({ ch, t }) => [ch, t]), [['ctrl', 'hello'], ['repl', 'devices']]);
    assert.equal(connection.socket.frames[0]?.machineId, 'fixture-host');
    assert.equal(connection.socket.options.headers.Authorization, 'Bearer synthetic-bearer');
  } finally { await connection.close(); }
});

test('the same bootstrap client refreshes an unpaired hello on its next reconnect', async () => {
  const h = relayFirstPairHarness();
  const client = h.createFromBootstrap();
  const first = await h.dial(client);
  try { assert.equal(first.socket.frames[0]?.userId, 0); } finally { await first.close(); }
  h.pair();
  const second = await h.dial(client);
  try { assert.equal(second.socket.frames[0]?.userId, 7); } finally { await second.close(); }
});

test('bootstrap refresh fails closed for multiple historical owners instead of retaining the startup owner', async () => {
  const h = relayFirstPairHarness(); h.pair();
  const client = h.createFromBootstrap();
  h.state.rows.push({ user_id: 9, host_id: 'other-host', revoked_at: 'past' });
  const connection = await h.dial(client);
  try { assert.equal(connection.socket.frames[0]?.userId, 0); } finally { await connection.close(); }
});

test('static callers retain their supplied user ID across reconnects', async () => {
  const h = relayFirstPairHarness();
  const client = new h.RelayUplinkClient(h.options());
  for (const owner of [9, 11]) {
    h.pair(owner);
    const connection = await h.dial(client);
    try { assert.equal(connection.socket.frames[0]?.userId, 7); } finally { await connection.close(); }
  }
});

test('provider is sampled after health resolves and again on each new hello', async () => {
  const h = relayFirstPairHarness();
  let owner = 0; let release;
  const client = new h.RelayUplinkClient({ ...h.options(), userIdProvider: () => owner,
    healthProvider: () => new Promise((resolve) => { release = resolve; }) });
  const first = await h.dial(client);
  try {
    assert.equal(first.socket.frames.length, 0);
    owner = 7; release({ hostId: 'fixture-host' }); await h.turn();
    assert.equal(first.socket.frames[0]?.userId, 7);
  } finally { await first.close(); }
  const second = await h.dial(client);
  try {
    owner = 9; release({ hostId: 'fixture-host' }); await h.turn();
    assert.equal(second.socket.frames[0]?.userId, 9);
  } finally { await second.close(); }
});

test('a provider failure closes the dial without sending the stale static identity', async () => {
  const h = relayFirstPairHarness();
  const client = new h.RelayUplinkClient({ ...h.options(), userIdProvider: () => { throw new Error('controlled provider failure'); } });
  const connection = await h.dial(client);
  try {
    assert.equal(connection.socket.frames.length, 0);
    assert.equal(connection.socket.closeCode, 1006);
    await connection.closed;
  } finally { await connection.close(); }
});

test('an invalid provider identity never falls back to the static owner and relay refuses it', async () => {
  const h = relayFirstPairHarness(); h.pair();
  const client = new h.RelayUplinkClient({ ...h.options(), userIdProvider: () => 0 });
  const connection = await h.dial(client);
  let hello;
  try { hello = connection.socket.frames[0]; assert.equal(hello?.userId, 0); } finally { await connection.close(); }
  const outcome = h.admitHello(hello);
  assert.equal(outcome.accepted, false); assert.equal(outcome.closeCode, 1008);
});

test('stopping during the health wait still prevents any hello or devices frame', async () => {
  const h = relayFirstPairHarness(); let release;
  const client = new h.RelayUplinkClient({ ...h.options(), userIdProvider: () => 7,
    healthProvider: () => new Promise((resolve) => { release = resolve; }) });
  const connection = await h.dial(client);
  try {
    await client.stop(); release({ hostId: 'fixture-host' }); await h.turn();
    assert.equal(connection.socket.frames.length, 0);
    assert.equal(h.timers.size, 0);
  } finally { await connection.close(); }
});

test('real server admission accepts matching hello identity and enrollment and requests resync', () => {
  const h = relayFirstPairHarness(); h.pair();
  const result = h.admitHello({ ch: 'ctrl', t: 'hello', userId: 7, machineId: 'fixture-host', health: {} });
  assert.equal(result.accepted, true);
  assert.deepEqual(result.frames, [{ ch: 'ctrl', t: 'resync', sinceSeq: 0 }]);
});

for (const [name, owner, host, enrollment] of [
  ['mismatched authenticated owner', 9, 'fixture-host', 'matching'],
  ['missing enrollment', 7, 'fixture-host', 'missing'],
  ['mismatched enrollment host', 7, 'foreign-host', 'matching'],
  ['mismatched enrollment owner', 7, 'fixture-host', 'foreign-owner'],
]) {
  test(`real server admission still refuses ${name}`, () => {
    const h = relayFirstPairHarness();
    if (enrollment !== 'missing') h.pair(enrollment === 'foreign-owner' ? 9 : 7);
    const result = h.admitHello({ ch: 'ctrl', t: 'hello', userId: owner, machineId: host, health: {} });
    assert.equal(result.accepted, false); assert.equal(result.closeCode, 1008);
    assert.deepEqual(result.frames, []);
  });
}
