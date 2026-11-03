// A loopback stand-in for the Synology relay's /relay/uplink endpoint. The packaged Mac uplink
// (relay_uplink_client.ts) dials it exactly as it dials the real relay; the stub plays the relay's half of the
// protocol (resync/ack/rpc) so a test can drive the real Mac side of the hop. It can also go silent (a half-open
// relay: no pongs, nothing read) to exercise the Mac's heartbeat idle timeout.
// ponytail: a minimal RFC 6455 server (text/ping/close, no extensions) instead of a typed `ws` dependency.
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { expect } from '../feature-test';

export type UplinkFrame = { ch: string; t: string; [key: string]: unknown };
export type RpcResult = { status: number; headers: Record<string, string>; text: string; body: unknown };

export class RelayConnection {
  readonly frames: UplinkFrame[] = [];
  readonly openedAt = Date.now();
  closedAt?: number;
  /** When true nothing is read or answered: pings go unanswered and arriving frames are discarded. */
  stalled = false;
  readonly closed: Promise<void>;
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  constructor(private readonly socket: Socket) {
    this.closed = new Promise(resolve => socket.once('close', () => { this.closedAt = Date.now(); resolve(); }));
    // node:http upgrade sockets are allowHalfOpen: when the Mac terminates (FIN), only 'end' fires and 'close' waits
    // for our own end(), which a stalled relay never sends. A real relay's ws server closes on FIN; do the same.
    socket.once('end', () => socket.destroy());
    socket.on('data', chunk => { if (!this.stalled) { this.buffer = Buffer.concat([this.buffer, chunk]); this.parse(); } });
    socket.on('error', () => {});
  }

  private parse() {
    for (;;) {
      if (this.buffer.length < 2) return;
      const fin = (this.buffer[0] & 0x80) !== 0, opcode = this.buffer[0] & 0x0f, masked = (this.buffer[1] & 0x80) !== 0;
      let length = this.buffer[1] & 0x7f, offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (this.buffer.length < 10) return; length = Number(this.buffer.readBigUInt64BE(2)); offset = 10; }
      const maskOffset = offset; if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= this.buffer[maskOffset + (i % 4)];
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 0x9) this.write(0xa, payload);
      else if (opcode === 0x8) { this.write(0x8, payload.subarray(0, 2)); this.socket.end(); return; }
      else if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          try { this.frames.push(JSON.parse(text) as UplinkFrame); } catch { /* not a protocol frame */ }
        }
      }
    }
  }

  private write(opcode: number, payload: Buffer) {
    if (this.socket.destroyed) return;
    const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
      : payload.length < 65_536 ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
        : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(payload.length), 2); return h; })();
    this.socket.write(Buffer.concat([header, payload]));
  }

  send(frame: UplinkFrame) { this.write(0x1, Buffer.from(JSON.stringify(frame), 'utf8')); }
  /** Drop the TCP connection with no close handshake (a vanished relay). */
  terminate() { this.socket.destroy(); }

  async waitFor<T extends UplinkFrame>(match: (frame: UplinkFrame) => boolean, timeout: number, what: string, from = 0): Promise<T> {
    await expect.poll(() => this.frames.slice(from).some(match), { timeout, message: `relay stub never received ${what}` }).toBe(true);
    return this.frames.slice(from).find(match) as T;
  }

  /** Relay → Mac rpc, exactly as a phone request is forwarded; resolves with the Mac's rpc response. */
  async rpc(method: string, path: string, headers: Record<string, string>, body?: unknown, { awaitResponse = true } = {}): Promise<RpcResult | undefined> {
    const id = randomUUID();
    const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
    this.send({ ch: 'rpc', t: 'req', id, method, path, bodyB64: bytes.toString('base64'),
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } });
    if (!awaitResponse) return undefined;
    const res = await this.waitFor<UplinkFrame & { status: number; headers: Record<string, string>; bodyB64: string }>(
      frame => frame.ch === 'rpc' && frame.t === 'res' && frame.id === id, 60_000, `rpc response for ${method} ${path}`);
    const text = Buffer.from(res.bodyB64, 'base64').toString('utf8');
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    return { status: res.status, headers: res.headers, text, body: parsed };
  }

  /** Observe one ordered replay without mixing in live rows already in flight before the request. */
  async resync(sinceSeq: number) {
    const requestId = randomUUID();
    const from = this.frames.length;
    this.send({ ch: 'ctrl', t: 'resync', sinceSeq, requestId });
    const done = await this.waitFor<UplinkFrame & { throughSeq: number }>(
      frame => frame.ch === 'ctrl' && frame.t === 'resync-done' && frame.requestId === requestId,
      60_000, 'matching resync-done', from);
    const end = this.frames.indexOf(done);
    const starts = this.frames.slice(from, end).filter(frame =>
      frame.ch === 'ctrl' && frame.t === 'resync-start' && frame.requestId === requestId);
    if (starts.length !== 1 || starts[0].sinceSeq !== sinceSeq) {
      throw new Error('Relay replay is missing its exact request start fence');
    }
    const replay = this.frames.slice(this.frames.indexOf(starts[0]) + 1, end);
    if (replay.some(frame => frame.ch === 'ctrl' && (frame.t === 'resync-start' || frame.t === 'resync-done'))) {
      throw new Error('Relay replay was interleaved with another resync');
    }
    const rows = replay.filter(frame => frame.ch === 'repl' && frame.t === 'row') as Array<UplinkFrame & ReplRow>;
    let throughSeq = sinceSeq;
    for (const row of rows) {
      if (!Number.isSafeInteger(row.seq) || row.seq <= throughSeq) {
        throw new Error('Relay replay rows are not strictly increasing');
      }
      throughSeq = row.seq;
    }
    if (done.throughSeq !== throughSeq) throw new Error('Relay replay completion cursor does not match its rows');
    return { rows, throughSeq: done.throughSeq };
  }
}

export type ReplRow = { seq: number; tbl: string; op: 'upsert' | 'delete'; pk: string; row?: Record<string, unknown> };

export class RelayStub {
  readonly connections: RelayConnection[] = [];
  readonly refused: string[] = [];
  private server?: Server;
  constructor(readonly port: number, private readonly bearer: string) {}

  async start() {
    this.server = createServer((_request, response) => { response.writeHead(404).end(); });
    this.server.on('upgrade', (request: IncomingMessage, socket: Socket) => {
      const key = request.headers['sec-websocket-key'];
      if (request.url !== '/relay/uplink' || typeof key !== 'string' || request.headers.authorization !== `Bearer ${this.bearer}`) {
        this.refused.push(`${request.url} ${request.headers.authorization ? 'wrong-bearer' : 'no-bearer'}`);
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.connections.push(new RelayConnection(socket));
    });
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(this.port, '127.0.0.1', () => resolve()); });
  }

  /** The next connection opened after `count` connections, once its hello and device snapshot arrived. */
  async connection(count: number, timeout: number) {
    await expect.poll(() => this.connections.length, { timeout, message: `the Mac uplink never dialed connection #${count + 1}` }).toBeGreaterThan(count);
    const connection = this.connections[count];
    const hello = await connection.waitFor<UplinkFrame & { machineId: string; health: Record<string, unknown> }>(
      frame => frame.ch === 'ctrl' && frame.t === 'hello', 30_000, 'hello');
    await connection.waitFor(frame => frame.ch === 'repl' && frame.t === 'devices', 30_000, 'device snapshot');
    return { connection, hello };
  }

  async stop() {
    for (const connection of this.connections) connection.terminate();
    await new Promise<void>(resolve => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}
