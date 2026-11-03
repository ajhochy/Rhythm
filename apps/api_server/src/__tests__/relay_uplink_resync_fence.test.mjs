import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

// Regression: pre-request live pushes and a reset replay are individually ordered,
// but a local frames.length slice can combine them into a misleading descending stream.
// Whole actual client/protocol/helper modules run with closed inert IO boundaries.
const source = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const clientSource = source('../services/relay_uplink_client.ts');
const protocolSource = source('../services/relay_uplink_protocol.ts');
const helperSource = source('../../../web/tests/packaged/helpers/w5-relay-stub.ts');
const serverSource = source('../services/relay_uplink_server.ts');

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
  const visit = node => { if (predicate(node)) found.push(node); ts.forEachChild(node, visit); };
  visit(tree);
  assert.equal(found.length, 1, 'actual source boundary must remain unique');
  return found[0].getText(tree);
}

function relayReplayHarness({ rows = [6, 8, 9] } = {}) {
  const forbidden = () => { throw new Error('unexpected external operation'); };
  const protocol = evaluate(protocolSource);
  const tasks = [];
  const state = { requests: [], rawSent: [], reads: [], beforeRequest: null, onRequest: null, onSend: null };
  class InertWebSocket extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = InertWebSocket.OPEN;
    bufferedAmount = 0;
    frames = [];
    closeCode = null;
    send(text, callback) {
      state.rawSent.push(text);
      const frame = JSON.parse(text);
      this.frames.push(frame);
      state.onSend?.(frame);
      callback?.();
    }
    close(code) { this.closeCode = code; this.readyState = InertWebSocket.CLOSED; this.emit('close'); }
    terminate() { this.close(1006); }
    ping() {}
  }
  const timerGlobals = {
    setTimeout(fn) { tasks.push(fn); return { unref() {} }; },
    setImmediate(fn) { tasks.push(fn); return { unref() {} }; },
    clearTimeout: forbidden,
    setInterval() { return { unref() {} }; },
    clearInterval() {},
  };
  const { RelayUplinkClient } = evaluate(clientSource, { ...timerGlobals, fetch: forbidden }, {
    ws: { WebSocket: InertWebSocket },
    'node:fs/promises': { readFile: forbidden },
    '../database/db': { getDb: forbidden },
    '../utils/logger': { logger: { warn() {}, error() {}, info() {} } },
    '../repositories/relay_outbox_repository': { RelayOutboxRepository: class {
      listSince(since, limit) {
        state.reads.push(since);
        return rows.filter(seq => seq > since).slice(0, limit).map(seq => ({
          seq, tbl: 'agent_session_messages', op: 'upsert', pk: `row-${seq}`, row: { id: `row-${seq}` },
        }));
      }
    } },
    './opencode_event_hub': { OpencodeEventHub: class { constructor() { forbidden(); } } },
    './relay_uplink_protocol': protocol,
  });
  const client = new RelayUplinkClient({
    urls: [], bearer: 'synthetic-only', userId: 7, machineId: 'fixture-host',
    hub: { subscribe: forbidden }, healthProvider: forbidden, devicesProvider: forbidden,
    dispatchBaseUrl: 'http://inert.invalid', fetchFn: forbidden,
  });
  const socket = new InertWebSocket();
  Object.assign(client, { running: true, ready: true, socket, lastSentSeq: 9 });
  let requestNumber = 0;
  const { RelayConnection } = evaluate(helperSource, {}, {
    'node:crypto': { createHash: forbidden, randomUUID: () => `request-${++requestNumber}` },
    'node:http': { createServer: forbidden },
    '../feature-test': { expect: { poll(read, { message }) {
      return { async toBe(expected) { assert.equal(read(), expected, message); } };
    } } },
  });
  const helperSocket = new EventEmitter();
  helperSocket.destroyed = false;
  helperSocket.destroy = () => { helperSocket.destroyed = true; helperSocket.emit('close'); };
  helperSocket.end = helperSocket.destroy;
  helperSocket.write = buffer => {
    assert.equal(buffer[0], 0x81);
    let offset = 2, length = buffer[1];
    if (length === 126) { length = buffer.readUInt16BE(2); offset = 4; }
    assert.equal(buffer.length, offset + length);
    const request = JSON.parse(buffer.subarray(offset).toString());
    state.requests.push(request);
    state.beforeRequest?.(request);
    if (state.onRequest) state.onRequest(request);
    else client.handleMessage(socket, Buffer.from(protocol.serializeUplinkFrame(request)));
  };
  const connection = new RelayConnection(helperSocket);
  const deliver = frame => {
    const payload = Buffer.from(JSON.stringify(frame));
    const header = payload.length < 126 ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
    helperSocket.emit('data', Buffer.concat([header, payload]));
  };
  state.onSend = deliver;
  const row = seq => ({ ch: 'repl', t: 'row', seq, tbl: 'agent_session_messages', op: 'upsert', pk: `row-${seq}`, row: { id: `row-${seq}` } });
  const request = frame => client.handleMessage(socket, Buffer.from(JSON.stringify(frame)));
  const scriptedReplay = (change = frames => frames) => {
    state.onRequest = frame => {
      const frames = [
        { ch: 'ctrl', t: 'resync-start', requestId: frame.requestId, sinceSeq: frame.sinceSeq },
        row(6), row(8), row(9),
        { ch: 'ctrl', t: 'resync-done', requestId: frame.requestId, throughSeq: 9 },
      ];
      change(frames).forEach(deliver);
    };
  };
  const plain = value => JSON.parse(JSON.stringify(value));
  return { protocol, client, socket, connection, state, tasks, deliver, row, request, scriptedReplay, plain,
    InertWebSocket, timerGlobals, forbidden };
}

test('actual helper excludes only the pre-request live prefix and preserves every raw frame', async () => {
  const h = relayReplayHarness();
  h.state.beforeRequest = () => { h.deliver(h.row(8)); h.deliver(h.row(9)); };
  const replay = await h.connection.resync(5);
  assert.deepEqual(h.plain(replay.rows.map(row => row.seq)), [6, 8, 9]);
  assert.equal(replay.throughSeq, 9);
  assert.deepEqual(h.plain(h.connection.frames.filter(frame => frame.t === 'row').map(row => row.seq)), [8, 9, 6, 8, 9]);
  assert.equal(h.state.requests[0].requestId, 'request-1');
});

test('actual client emits the start fence before cursor reset or outbox access', () => {
  const h = relayReplayHarness();
  h.state.onSend = frame => {
    if (frame.t === 'resync-start') {
      assert.equal(h.client.lastSentSeq, 9);
      assert.deepEqual(h.state.reads, []);
    }
  };
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 5, requestId: 'exact-request' });
  assert.deepEqual(h.socket.frames.map(frame => frame.t), ['resync-start', 'row', 'row', 'row', 'resync-done']);
  assert.deepEqual(h.socket.frames.filter(frame => frame.ch === 'ctrl'), [
    { ch: 'ctrl', t: 'resync-start', requestId: 'exact-request', sinceSeq: 5 },
    { ch: 'ctrl', t: 'resync-done', throughSeq: 9, requestId: 'exact-request' },
  ]);
});

test('ordinary no-ID resync keeps the exact existing wire bytes and cursor', () => {
  const h = relayReplayHarness();
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 5 });
  assert.deepEqual(h.state.rawSent, [6, 8, 9].map(seq => JSON.stringify(h.row(seq))).concat('{"ch":"ctrl","t":"resync-done","throughSeq":9}'));
  assert.equal(h.client.lastSentSeq, 9);
});

for (const [name, requestId] of [
  ['null', null], ['number', 3], ['empty', ''], ['oversized', 'x'.repeat(65)],
  ['newline', 'a\nb'], ['object', { requestId: 'nested' }],
]) test(`malformed ${name} correlation is rejected before output or cursor/drain changes`, () => {
  const h = relayReplayHarness();
  Object.assign(h.client, { drainToken: 17, draining: true });
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 5, requestId });
  assert.deepEqual(h.state.rawSent, []);
  assert.deepEqual(h.state.reads, []);
  assert.equal(h.client.lastSentSeq, 9);
  assert.equal(h.client.drainToken, 17);
  assert.equal(h.client.draining, true);
});

test('correlated replay rejects an invalid cursor before sending the fence', () => {
  const h = relayReplayHarness();
  for (const sinceSeq of [-1, 1.5, '5', Number.MAX_SAFE_INTEGER + 1]) {
    h.request({ ch: 'ctrl', t: 'resync', sinceSeq, requestId: 'valid' });
  }
  assert.deepEqual(h.state.rawSent, []);
  assert.deepEqual(h.state.reads, []);
  assert.equal(h.client.lastSentSeq, 9);
});

test('64-character correlation and empty replay retain exact matching fences', async () => {
  const h = relayReplayHarness({ rows: [] });
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 9, requestId: 'a'.repeat(64) });
  assert.equal(h.socket.frames[0]?.requestId, 'a'.repeat(64));
  assert.equal(h.socket.frames.at(-1)?.requestId, 'a'.repeat(64));
  const replay = await h.connection.resync(9);
  assert.deepEqual(h.plain(replay.rows), []);
  assert.equal(replay.throughSeq, 9);
});

test('a stopped source cannot send a start fence or change replay state', () => {
  const h = relayReplayHarness();
  h.client.running = false;
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 5, requestId: 'valid' });
  assert.deepEqual(h.state.rawSent, []);
  assert.deepEqual(h.state.reads, []);
  assert.equal(h.client.lastSentSeq, 9);
  assert.equal(h.client.drainToken, 0);
});

test('a stale socket cannot admit a replay request', () => {
  const h = relayReplayHarness();
  h.client.handleMessage(new h.InertWebSocket(), Buffer.from('{"ch":"ctrl","t":"resync","sinceSeq":5,"requestId":"foreign"}'));
  assert.deepEqual(h.state.rawSent, []);
  assert.equal(h.client.lastSentSeq, 9);
});

test('superseded backpressured replay cannot complete under the newer request ID', () => {
  const h = relayReplayHarness();
  h.socket.bufferedAmount = 9 * 1024 * 1024;
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 5, requestId: 'first' });
  h.request({ ch: 'ctrl', t: 'resync', sinceSeq: 8, requestId: 'second' });
  assert.equal(h.tasks.length, 2);
  h.socket.bufferedAmount = 0;
  while (h.tasks.length) h.tasks.shift()();
  assert.deepEqual(h.socket.frames.filter(frame => frame.t === 'resync-done'), [
    { ch: 'ctrl', t: 'resync-done', throughSeq: 9, requestId: 'second' },
  ]);
  assert.deepEqual(h.socket.frames.filter(frame => frame.t === 'row').map(row => row.seq), [9]);
});

test('unrelated completion before matching start does not terminate the requested replay', async () => {
  const h = relayReplayHarness();
  h.state.beforeRequest = () => h.deliver({ ch: 'ctrl', t: 'resync-done', requestId: 'foreign', throughSeq: 77 });
  const replay = await h.connection.resync(5);
  assert.equal(replay.throughSeq, 9);
  assert.equal(h.connection.frames[0].throughSeq, 77);
});

for (const [name, mutate, error] of [
  ['missing start', frames => frames.slice(1), /exact request start fence/],
  ['wrong start ID', frames => [{ ...frames[0], requestId: 'foreign' }, ...frames.slice(1)], /exact request start fence/],
  ['wrong start cursor', frames => [{ ...frames[0], sinceSeq: 4 }, ...frames.slice(1)], /exact request start fence/],
  ['duplicate start', frames => [frames[0], ...frames], /exact request start fence/],
  ['wrong done ID', frames => [...frames.slice(0, -1), { ...frames.at(-1), requestId: 'foreign' }], /matching resync-done/],
  ['completion before start', frames => [frames.at(-1), ...frames.slice(0, -1)], /exact request start fence/],
  ['interleaved resync', frames => [frames[0], { ...frames[0], requestId: 'other' }, ...frames.slice(1)], /interleaved/],
  ['within-replay disorder', frames => [frames[0], frames[2], frames[1], ...frames.slice(3)], /strictly increasing/],
  ['within-replay duplicate', frames => [frames[0], frames[1], frames[1], ...frames.slice(2)], /strictly increasing/],
  ['wrong completion cursor', frames => [...frames.slice(0, -1), { ...frames.at(-1), throughSeq: 10 }], /completion cursor/],
]) test(`actual helper refuses ${name} without erasing its evidence`, async () => {
  const h = relayReplayHarness();
  h.scriptedReplay(mutate);
  await assert.rejects(h.connection.resync(5), error);
  assert.ok(h.connection.frames.length > 0);
});

test('actual server still requires authenticated-owner hello and enrollment before any new control marker', () => {
  const h = relayReplayHarness();
  const accept = oneNode(serverSource, node => ts.isMethodDeclaration(node) && node.name.getText() === 'acceptConnection');
  const raw = oneNode(serverSource, node => ts.isFunctionDeclaration(node) && node.name?.text === 'rawText');
  const valid = oneNode(serverSource, node => ts.isFunctionDeclaration(node) && node.name?.text === 'validIdentity');
  const { Boundary } = evaluate(`${raw}\n${valid}\nexport class Boundary { ${accept} }`, {
    ...h.timerGlobals, ...h.protocol, WebSocket: h.InertWebSocket,
    getDb: () => ({}), initializeMobilePairingSchema() {},
    MobileDevicesRepository: class { findSoleEnrollment() { return { hostId: 'fixture-host', userId: 7 }; } },
    logger: { warn() {} }, UPLINK_IDLE_TIMEOUT_MS: 60000, UPLINK_PING_INTERVAL_MS: 20000,
    lastAppliedSeq: () => 5,
  });
  for (const [frame, admitted] of [
    [{ ch: 'ctrl', t: 'resync-start', requestId: 'valid', sinceSeq: 5 }, false],
    [{ ch: 'ctrl', t: 'resync-done', requestId: 'valid', throughSeq: 9 }, false],
    [{ ch: 'ctrl', t: 'hello', userId: 8, machineId: 'fixture-host', health: {} }, false],
    [{ ch: 'ctrl', t: 'hello', userId: 7, machineId: 'foreign-host', health: {} }, false],
    [{ ch: 'ctrl', t: 'hello', userId: 7, machineId: 'fixture-host', health: {} }, true],
  ]) {
    const boundary = new Boundary();
    Object.assign(boundary, {
      connections: new Set(), requireEnrollment: true, active: null, mirrorOrigins: new Map(),
      credentialRecheckIntervalMs: 30000, credentialRecheckTimeoutMs: 6000,
      bearerValidator: h.forbidden, stampUplink() {}, setOffline() {}, disconnect() {},
    });
    const socket = new h.InertWebSocket();
    boundary.acceptConnection(socket, 7, 'synthetic-bearer');
    socket.emit('message', Buffer.from(JSON.stringify(frame)), false);
    assert.equal(boundary.active !== null, admitted);
    assert.equal(socket.closeCode, admitted ? null : 1008);
    assert.deepEqual(socket.frames, admitted ? [{ ch: 'ctrl', t: 'resync', sinceSeq: 5 }] : []);
  }
});
