import { WebSocket, type RawData } from 'ws';
import { readFile } from 'node:fs/promises';

import { getDb } from '../database/db';
import { logger } from '../utils/logger';
import { RelayOutboxRepository } from '../repositories/relay_outbox_repository';
import { OpencodeEventHub, type HubSubscription } from './opencode_event_hub';
import {
  parseUplinkFrame,
  serializeUplinkFrame,
  type CtrlResyncFrame,
  type FileArtifactFrame,
  type RpcReqFrame,
  type RpcResFrame,
  type PtyFrame,
  type UplinkFrame,
} from './relay_uplink_protocol';

export interface RelayUplinkClientOptions {
  urls: string[];
  bearer: string;
  userId: number;
  /** Resolve the current owner for each hello; static callers may omit this. */
  userIdProvider?: () => number;
  machineId: string;
  hub: OpencodeEventHub;
  healthProvider: () => Promise<unknown>;
  devicesProvider: () => Promise<{
    devices: Record<string, unknown>[];
    deviceProjects?: Record<string, unknown>[];
  }>;
  dispatchBaseUrl: string;
  fetchFn?: typeof fetch;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  hubMaxQueue?: number;
  maxInflightRpc?: number;
  /** Interval between outbound WS pings on a live uplink. */
  heartbeatIntervalMs?: number;
  /**
   * Terminate (and therefore redial) when nothing — pong, frame, or any other
   * byte — has arrived from the relay for this long. Without it a half-open
   * socket is invisible: the Mac keeps `isConnected()` true while every phone
   * request falls into a hole. See docs/ai/runs/2026-09-30-relay-uplink-heartbeat.md.
   */
  idleTimeoutMs?: number;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const RPC_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const ARTIFACT_BASE64_LIMIT_BYTES = 8 * 1024 * 1024;
const PTY_MAX_FRAME_BYTES = 1024 * 1024;
const PTY_MAX_PENDING_BYTES = 1024 * 1024;
const PTY_MAX_WIRE_BUFFER_BYTES = 2 * 1024 * 1024;
// Outbox rows can be multi-MB message snapshots and a backlog can reach GBs. Drain in small
// batches, yielding between them, so replication never starves the event loop (the engine's
// startup timer shares it) and never buffers the whole backlog in the socket.
const OUTBOX_BATCH_ROWS = 10;
const OUTBOX_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const OUTBOX_BACKPRESSURE_WAIT_MS = 50;

function safeDiagnosticId(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)
    ? value
    : 'unknown';
}

interface LocalPtyConnection {
  socket: WebSocket;
  pending: Array<{ dataB64: string; binary: boolean }>;
  pendingBytes: number;
  ready: boolean;
  uplink: WebSocket;
}

type DialResult = 'failed' | 'closed' | 'stopped';

export class RelayUplinkClient {
  private readonly options: RelayUplinkClientOptions;
  private readonly fetchFn: typeof fetch;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly hubMaxQueue: number;
  private readonly maxInflightRpc: number;
  private readonly heartbeatIntervalMs: number;
  private readonly idleTimeoutMs: number;

  private running = false;
  private ready = false;
  private socket: WebSocket | null = null;
  private redialTimer: ReturnType<typeof setTimeout> | null = null;
  private redialWake: (() => void) | null = null;
  private hubSubscription: HubSubscription | null = null;
  private dialTask: Promise<void> | null = null;
  private hubTask: Promise<void> | null = null;
  private inflightRpc = 0;
  private lastSentSeq = 0;
  private drainToken = 0;
  private draining = false;
  private readonly pendingInbound: Array<{
    frame: UplinkFrame;
    socket: WebSocket;
  }> = [];
  private readonly rpcQueue: Array<{
    frame: RpcReqFrame;
    socket: WebSocket;
  }> = [];
  private readonly ptyConnections = new Map<string, LocalPtyConnection>();

  constructor(options: RelayUplinkClientOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? fetch;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 60_000;
    this.hubMaxQueue = options.hubMaxQueue ?? 4_096;
    this.maxInflightRpc = options.maxInflightRpc ?? 16;
    this.heartbeatIntervalMs = Math.max(
      100, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.idleTimeoutMs = Math.max(
      200, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    );
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.hubTask = this.forwardHubEnvelopes();
    if (this.options.urls.length > 0) {
      this.dialTask = this.dialLoop().catch((error) => {
        logger.error(
          `[RelayUplinkClient] uplink dial loop exited; the Mac is unreachable until restart reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        );
      });
    }
  }

  async stop(): Promise<void> {
    if (!this.running && !this.socket && !this.dialTask && !this.hubTask) {
      return;
    }

    this.running = false;
    this.ready = false;
    this.cancelRedial();
    this.hubSubscription?.close();
    this.hubSubscription = null;
    this.pendingInbound.length = 0;
    this.rpcQueue.length = 0;
    this.closeAllPtys();

    const socket = this.socket;
    if (socket) {
      this.socket = null;
      await this.closeSocket(socket);
    }

    await Promise.allSettled(
      [this.dialTask, this.hubTask].filter(
        (task): task is Promise<void> => task !== null,
      ),
    );
    this.dialTask = null;
    this.hubTask = null;
  }

  isConnected(): boolean {
    return this.ready && this.socket?.readyState === WebSocket.OPEN;
  }

  async sendHealth(): Promise<void> {
    const health = await this.options.healthProvider();
    this.sendFrame({ ch: 'ctrl', t: 'health', health });
  }

  async sendDevicesSnapshot(): Promise<void> {
    const snapshot = await this.options.devicesProvider();
    this.sendFrame({ ch: 'repl', t: 'devices', ...snapshot });
  }

  async pushArtifact(input: {
    artifactId: string;
    meta: Record<string, unknown>;
    filePath: string;
  }): Promise<void> {
    try {
      const bytes = await readFile(input.filePath);
      const encoded = bytes.toString('base64');
      const ownership = getDb().prepare(
        `SELECT a.project AS project_id,
                a.session AS session_id,
                s.owner_user_id
           FROM media_artifacts a
           JOIN agent_sessions s ON s.id = a.session OR s.sdk_session_id = a.session
          WHERE a.id = ?
          LIMIT 1`,
      ).get(input.artifactId) as {
        project_id: string;
        session_id: string;
        owner_user_id: number | null;
      } | undefined;
      if (!ownership || ownership.owner_user_id === null) {
        logger.warn(
          `[RelayUplinkClient] artifact push skipped without explicit ownership artifactId=${safeDiagnosticId(input.artifactId)} userId=${this.options.userId} state=${this.isConnected() ? 'online' : 'offline'}`,
        );
        return;
      }
      const frame: FileArtifactFrame = {
        ch: 'file',
        t: 'artifact',
        artifactId: input.artifactId,
        meta: {
          ...input.meta,
          projectId: ownership.project_id,
          sessionId: ownership.session_id,
          ownerUserId: ownership.owner_user_id,
        },
        dataB64:
          Buffer.byteLength(encoded, 'ascii') <= ARTIFACT_BASE64_LIMIT_BYTES
            ? encoded
            : null,
      };
      if (!this.sendFrame(frame)) {
        logger.warn(
          `[RelayUplinkClient] artifact push skipped while offline artifactId=${safeDiagnosticId(input.artifactId)} userId=${this.options.userId}`,
        );
      }
    } catch (error) {
      logger.warn(
        `[RelayUplinkClient] artifact push failed artifactId=${safeDiagnosticId(input.artifactId)} userId=${this.options.userId} sessionId=${safeDiagnosticId(input.meta.sessionId)} state=${this.isConnected() ? 'online' : 'offline'} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
  }

  private async dialLoop(): Promise<void> {
    let backoffMs = this.reconnectBaseMs;

    while (this.running) {
      let connectedDuringPass = false;

      // A throw anywhere in a pass must not end the loop. Before this guard an
      // exception escaping dial() left dialLoop's promise rejected and the Mac
      // permanently unreachable with no reconnect ever logged — the 2026-09-30
      // outage shape. Treat it as a failed pass and keep backing off.
      try {
        for (const url of this.options.urls) {
          if (!this.running) return;
          const result = await this.dial(url);
          if (result === 'stopped') return;
          if (result === 'closed') {
            connectedDuringPass = true;
            break;
          }
        }
      } catch (error) {
        logger.error(
          `[RelayUplinkClient] uplink dial pass threw; loop continues reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        );
      }

      if (!this.running) return;
      if (connectedDuringPass) {
        backoffMs = this.reconnectBaseMs;
        await this.waitForRedial(backoffMs);
      } else {
        logger.warn(
          `[RelayUplinkClient] uplink pass failed; retrying in ${backoffMs}ms`,
        );
        await this.waitForRedial(backoffMs);
        backoffMs = Math.min(
          this.reconnectMaxMs,
          Math.max(this.reconnectBaseMs, backoffMs * 2),
        );
      }
    }
  }

  private dial(url: string): Promise<DialResult> {
    return new Promise((resolve) => {
      if (!this.running) {
        resolve('stopped');
        return;
      }

      let socket: WebSocket;
      try {
        socket = new WebSocket(url, {
          headers: { Authorization: `Bearer ${this.options.bearer}` },
        });
      } catch {
        resolve('failed');
        return;
      }
      this.socket = socket;
      this.lastSentSeq = 0;
      let opened = false;
      let settled = false;

      const settle = (result: DialResult): void => {
        if (settled) return;
        settled = true;
        if (this.socket === socket) {
          this.socket = null;
          this.ready = false;
        }
        this.closeAllPtys(socket);
        this.removePendingInbound(socket);
        resolve(result);
      };

      let lastActivityAt = Date.now();
      const touch = (): void => {
        lastActivityAt = Date.now();
      };
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const stopHeartbeat = (): void => {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
      };

      socket.on('pong', touch);
      socket.on('ping', touch);

      socket.on('open', () => {
        opened = true;
        touch();
        heartbeat = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastActivityAt > this.idleTimeoutMs) {
            logger.warn(
              `[RelayUplinkClient] uplink idle for ${Date.now() - lastActivityAt}ms with no pong; terminating to force a redial`,
            );
            stopHeartbeat();
            socket.terminate();
            return;
          }
          try {
            socket.ping();
          } catch {
            // A failing ping means the socket is already going away; close
            // handling owns the redial.
          }
        }, this.heartbeatIntervalMs);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();
        void this.initializeConnection(socket).catch((error) => {
          logger.warn(
            `[RelayUplinkClient] connection initialization failed reason=${error instanceof Error ? error.name : 'UnknownError'}`,
          );
          socket.terminate();
        });
      });
      socket.on('message', (data: RawData) => {
        touch();
        this.handleMessage(socket, data);
      });
      socket.on('error', () => {
        // The close event drives failover/reconnect. Error must stay contained.
      });
      socket.on('close', () => {
        stopHeartbeat();
        settle(this.running ? (opened ? 'closed' : 'failed') : 'stopped');
      });
    });
  }

  private async initializeConnection(socket: WebSocket): Promise<void> {
    const health = await this.options.healthProvider();
    const enrolledHostId = typeof health === 'object' && health !== null &&
        !Array.isArray(health) &&
        typeof (health as { hostId?: unknown }).hostId === 'string'
      ? (health as { hostId: string }).hostId
      : this.options.machineId;
    if (!this.sendFrameOn(socket, {
      ch: 'ctrl',
      t: 'hello',
      userId: this.options.userIdProvider
        ? this.options.userIdProvider()
        : this.options.userId,
      machineId: enrolledHostId,
      health,
    })) {
      return;
    }

    const snapshot = await this.options.devicesProvider();
    if (!this.sendFrameOn(socket, {
      ch: 'repl',
      t: 'devices',
      ...snapshot,
    })) {
      return;
    }

    if (this.running && this.socket === socket) {
      this.ready = true;
      this.flushPendingInbound(socket);
    }
  }

  private handleMessage(socket: WebSocket, data: RawData): void {
    const frame = parseUplinkFrame(data.toString());
    if (!frame) return;

    if (!this.ready || this.socket !== socket) {
      if (this.running && this.socket === socket) {
        this.pendingInbound.push({ frame, socket });
      }
      return;
    }

    this.processFrame(socket, frame);
  }

  private processFrame(socket: WebSocket, frame: UplinkFrame): void {
    if (frame.ch === 'pty') {
      this.processPtyFrame(socket, frame);
      return;
    }
    if (frame.ch === 'ctrl' && frame.t === 'resync') {
      this.handleResync(socket, frame);
      return;
    }
    if (frame.ch === 'ctrl' && frame.t === 'ack') {
      try {
        new RelayOutboxRepository().pruneThrough(frame.seq);
      } catch {
        // Phase-1/unit harnesses may not initialize SQLite. A malformed ack or
        // unavailable local DB must not take down the uplink connection.
      }
      return;
    }
    if (frame.ch === 'rpc' && frame.t === 'req') {
      this.rpcQueue.push({ frame, socket });
      this.pumpRpcQueue();
    }
  }

  private processPtyFrame(uplink: WebSocket, frame: PtyFrame): void {
    if (frame.t === 'open') {
      if (this.ptyConnections.has(frame.id) ||
        !/^[A-Za-z0-9_-]{1,256}$/.test(frame.ptyId) ||
        !/^[A-Za-z0-9_-]{1,256}$/.test(frame.projectId) ||
        typeof frame.deviceToken !== 'string' ||
        typeof frame.ticket !== 'string' ||
        frame.ticket.length < 16 || frame.ticket.length > 4_096) {
        this.sendPtyFrame(uplink, { ch: 'pty', t: 'close', id: frame.id, code: 1008 });
        return;
      }
      const localUrl = new URL(this.options.dispatchBaseUrl);
      localUrl.protocol = localUrl.protocol === 'https:' ? 'wss:' : 'ws:';
      localUrl.pathname = `/mobile-gateway/pty/${encodeURIComponent(frame.ptyId)}/connect`;
      localUrl.search = '';
      localUrl.searchParams.set('ticket', frame.ticket);
      let local: WebSocket;
      try {
        local = new WebSocket(localUrl.toString(), {
          headers: {
            Authorization: `Device ${frame.deviceToken}`,
            'X-Rhythm-Project-ID': frame.projectId,
          },
          maxPayload: PTY_MAX_FRAME_BYTES,
          perMessageDeflate: false,
        });
      } catch {
        this.sendPtyFrame(uplink, { ch: 'pty', t: 'close', id: frame.id, code: 1011 });
        return;
      }
      const connection: LocalPtyConnection = {
        socket: local, uplink, pending: [], pendingBytes: 0, ready: false,
      };
      this.ptyConnections.set(frame.id, connection);
      const close = (code: number): void => {
        if (this.ptyConnections.get(frame.id) !== connection) return;
        this.closeLocalPty(frame.id, connection, code);
      };
      local.once('open', () => {
        connection.ready = true;
        if (!this.sendPtyFrame(uplink, { ch: 'pty', t: 'ready', id: frame.id })) {
          close(1013);
          return;
        }
        for (const payload of connection.pending) {
          const bytes = Buffer.from(payload.dataB64, 'base64');
          if (local.bufferedAmount + bytes.byteLength > PTY_MAX_PENDING_BYTES) {
            close(1013);
            return;
          }
          local.send(bytes, { binary: payload.binary }, (error) => {
            if (error) close(1011);
          });
        }
        connection.pending.length = 0;
        connection.pendingBytes = 0;
      });
      local.on('message', (data, binary) => {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (bytes.byteLength > PTY_MAX_FRAME_BYTES ||
          !this.sendPtyFrame(uplink, {
            ch: 'pty', t: 'data', id: frame.id,
            dataB64: bytes.toString('base64'), binary,
          })) close(1009);
      });
      local.once('unexpected-response', (_request, response) => {
        response.resume();
        close(response.statusCode === 401 ? 4401 :
          response.statusCode === 403 || response.statusCode === 404 ? 4403 : 1008);
      });
      local.once('error', () => close(1011));
      local.once('close', (code) => close(code));
      return;
    }
    const connection = this.ptyConnections.get(frame.id);
    if (!connection || connection.uplink !== uplink) return;
    if (frame.t === 'data' && typeof frame.dataB64 === 'string' &&
      frame.dataB64.length <= PTY_MAX_FRAME_BYTES * 2) {
      const bytes = Buffer.from(frame.dataB64, 'base64');
      if (bytes.byteLength > PTY_MAX_FRAME_BYTES) {
        this.closeLocalPty(frame.id, connection, 1009);
        return;
      }
      if (!connection.ready) {
        connection.pendingBytes += bytes.byteLength;
        if (connection.pendingBytes > PTY_MAX_PENDING_BYTES) {
          this.closeLocalPty(frame.id, connection, 1009);
        } else {
          connection.pending.push({ dataB64: frame.dataB64, binary: frame.binary === true });
        }
      } else if (connection.socket.readyState === WebSocket.OPEN &&
        connection.socket.bufferedAmount + bytes.byteLength <= PTY_MAX_PENDING_BYTES) {
        connection.socket.send(bytes, { binary: frame.binary === true }, (error) => {
          if (error) this.closeLocalPty(frame.id, connection, 1011);
        });
      } else {
        this.closeLocalPty(frame.id, connection, 1013);
      }
    } else if (frame.t === 'close') {
      this.ptyConnections.delete(frame.id);
      if (connection.socket.readyState === WebSocket.OPEN) connection.socket.close();
      else connection.socket.terminate();
    }
  }

  private sendPtyFrame(uplink: WebSocket, frame: PtyFrame): boolean {
    if (uplink.bufferedAmount + Buffer.byteLength(serializeUplinkFrame(frame)) >
      PTY_MAX_WIRE_BUFFER_BYTES) return false;
    return this.sendFrameOn(uplink, frame);
  }

  private closeLocalPty(
    id: string,
    connection: LocalPtyConnection,
    code: number,
  ): void {
    if (this.ptyConnections.get(id) !== connection) return;
    this.ptyConnections.delete(id);
    const local = connection.socket;
    if (local.readyState === WebSocket.OPEN) local.close();
    else if (local.readyState === WebSocket.CONNECTING) local.terminate();
    this.sendPtyFrame(connection.uplink, { ch: 'pty', t: 'close', id, code });
  }

  private closeAllPtys(uplink?: WebSocket): void {
    for (const [id, connection] of this.ptyConnections) {
      if (uplink && connection.uplink !== uplink) continue;
      this.ptyConnections.delete(id);
      if (connection.socket.readyState === WebSocket.OPEN) connection.socket.close();
      else if (connection.socket.readyState === WebSocket.CONNECTING) connection.socket.terminate();
    }
  }

  private flushPendingInbound(socket: WebSocket): void {
    const pending = this.pendingInbound.splice(0);
    for (const item of pending) {
      if (item.socket === socket) {
        this.processFrame(socket, item.frame);
      } else {
        this.pendingInbound.push(item);
      }
    }
  }

  private removePendingInbound(socket: WebSocket): void {
    for (let index = this.pendingInbound.length - 1; index >= 0; index -= 1) {
      if (this.pendingInbound[index]?.socket === socket) {
        this.pendingInbound.splice(index, 1);
      }
    }
  }

  private handleResync(socket: WebSocket, frame: CtrlResyncFrame): void {
    const requestId = frame.requestId;
    if (requestId !== undefined) {
      // Reject malformed correlation before changing the cursor or superseding a drain.
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId) ||
          !Number.isSafeInteger(frame.sinceSeq) || frame.sinceSeq < 0) return;
      // This fence follows any already-sent live rows and precedes this replay's reset.
      if (!this.sendFrameOn(socket, {
        ch: 'ctrl', t: 'resync-start', requestId, sinceSeq: frame.sinceSeq,
      })) return;
    }
    this.lastSentSeq = frame.sinceSeq;
    // resync-done follows every replayed row, including any live tail written meanwhile.
    this.drainOutbox(socket, () => {
      this.sendFrameOn(socket, {
        ch: 'ctrl',
        t: 'resync-done',
        throughSeq: this.lastSentSeq,
        ...(requestId === undefined ? {} : { requestId }),
      });
    });
  }

  /** Send the durable live tail after the last row emitted on this socket. */
  flushOutbox(): void {
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== WebSocket.OPEN) return;
    // An in-flight drain already owns lastSentSeq and will reach the new rows.
    if (this.draining) return;
    this.drainOutbox(socket);
  }

  /**
   * The first batch is sent synchronously, so a small live tail still precedes the envelope
   * the caller publishes next. Larger backlogs continue on later ticks. A newer drain (a
   * resync on a new socket) supersedes this one.
   */
  private drainOutbox(socket: WebSocket, onDone?: () => void): void {
    const token = ++this.drainToken;
    this.draining = true;
    const finish = (caughtUp: boolean): void => {
      if (token !== this.drainToken) return;
      this.draining = false;
      if (caughtUp) onDone?.();
    };
    const step = (): void => {
      if (token !== this.drainToken) return;
      if (!this.running || socket.readyState !== WebSocket.OPEN) return finish(false);
      if (socket.bufferedAmount > OUTBOX_MAX_BUFFERED_BYTES) {
        setTimeout(step, OUTBOX_BACKPRESSURE_WAIT_MS);
        return;
      }
      let rows;
      try {
        rows = new RelayOutboxRepository().listSince(this.lastSentSeq, OUTBOX_BATCH_ROWS);
      } catch {
        // Persistence must remain fail-soft (and harnesses may lack a DB);
        // reconnect/resync will retry every durable row later.
        return finish(true);
      }
      for (const row of rows) {
        const sent = this.sendFrameOn(socket, {
          ch: 'repl',
          t: 'row',
          seq: row.seq,
          tbl: row.tbl,
          op: row.op,
          pk: row.pk,
          ...(row.row === null ? {} : { row: row.row }),
        });
        if (!sent) return finish(false);
        this.lastSentSeq = row.seq;
        // A single row can be many MB; stop mid-batch and let the socket drain.
        if (socket.bufferedAmount > OUTBOX_MAX_BUFFERED_BYTES) {
          setTimeout(step, OUTBOX_BACKPRESSURE_WAIT_MS);
          return;
        }
      }
      if (rows.length < OUTBOX_BATCH_ROWS) return finish(true);
      setImmediate(step);
    };
    step();
  }

  private pumpRpcQueue(): void {
    while (
      this.running &&
      this.inflightRpc < this.maxInflightRpc &&
      this.rpcQueue.length > 0
    ) {
      const request = this.rpcQueue.shift()!;
      this.inflightRpc += 1;
      void this.dispatchRpc(request.frame)
        .then((response) => {
          this.sendFrameOn(request.socket, response);
        })
        .catch(() => {
          this.sendFrameOn(
            request.socket,
            this.failedRpcResponse(request.frame.id),
          );
        })
        .finally(() => {
          this.inflightRpc -= 1;
          this.pumpRpcQueue();
        });
    }
  }

  private async dispatchRpc(frame: RpcReqFrame): Promise<RpcResFrame> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    const method = frame.method.toUpperCase();
    const methodAllowsBody = method !== 'GET' && method !== 'HEAD';

    try {
      const response = await this.fetchFn(
        `${this.options.dispatchBaseUrl.replace(/\/$/, '')}${frame.path}`,
        {
          method,
          headers: frame.headers,
          body:
            !methodAllowsBody || frame.bodyB64.length === 0
              ? undefined
              : Buffer.from(frame.bodyB64, 'base64'),
          signal: controller.signal,
        },
      );
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
          headers[name] = value;
        }
      });
      const body = Buffer.from(await response.arrayBuffer()).toString('base64');
      return {
        ch: 'rpc',
        t: 'res',
        id: frame.id,
        status: response.status,
        headers,
        bodyB64: body,
      };
    } catch {
      return this.failedRpcResponse(frame.id);
    } finally {
      clearTimeout(timeout);
    }
  }

  private failedRpcResponse(id: string): RpcResFrame {
    return {
      ch: 'rpc',
      t: 'res',
      id,
      status: 504,
      headers: { 'content-type': 'application/json' },
      bodyB64: Buffer.from(
        JSON.stringify({ error: 'uplink_dispatch_failed' }),
      ).toString('base64'),
    };
  }

  private async forwardHubEnvelopes(): Promise<void> {
    while (this.running) {
      const subscription = this.options.hub.subscribe(this.hubMaxQueue);
      this.hubSubscription = subscription;
      try {
        for await (const envelope of subscription.stream) {
          if (!this.running) return;
          this.sendFrame({ ch: 'events', t: 'env', envelope });
        }
      } catch {
        // A hub or socket failure must never escape into the publisher path.
      } finally {
        subscription.close();
        if (this.hubSubscription === subscription) {
          this.hubSubscription = null;
        }
      }
    }
  }

  private sendFrame(frame: UplinkFrame): boolean {
    const socket = this.socket;
    if (!this.ready || !socket) return false;
    return this.sendFrameOn(socket, frame);
  }

  private sendFrameOn(socket: WebSocket, frame: UplinkFrame): boolean {
    if (!this.running || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(serializeUplinkFrame(frame), (error) => {
        if (error) {
          // The close/error handlers own reconnect. A send callback is terminal.
          try {
            socket.terminate();
          } catch {
            // Already closed.
          }
        }
      });
      return true;
    } catch {
      try {
        socket.terminate();
      } catch {
        // Already closed.
      }
      return false;
    }
  }

  private waitForRedial(delayMs: number): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((resolve) => {
      this.redialWake = resolve;
      this.redialTimer = setTimeout(() => {
        this.redialTimer = null;
        this.redialWake = null;
        resolve();
      }, delayMs);
    });
  }

  private cancelRedial(): void {
    if (this.redialTimer) {
      clearTimeout(this.redialTimer);
      this.redialTimer = null;
    }
    const wake = this.redialWake;
    this.redialWake = null;
    wake?.();
  }

  private closeSocket(socket: WebSocket): Promise<void> {
    if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      socket.once('close', () => resolve());
      try {
        if (socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
        } else {
          socket.close();
        }
      } catch {
        resolve();
      }
    });
  }
}
