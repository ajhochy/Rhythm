import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => {
  const state: { client: Record<PropertyKey, unknown> | null } = { client: null };
  return {
    client: new Proxy({}, {
      get(_target, key) {
        const value = state.client?.[key];
        return typeof value === 'function' ? value.bind(state.client) : value;
      },
    }),
    sessionMap: new Map<string, string>(),
    state,
  };
});

vi.mock('../services/opencode_engine', () => ({
  opencodeClient: engine.client,
  opencodeSessionMap: engine.sessionMap,
}));

vi.mock('../services/ws_gateway', () => ({
  broadcast: vi.fn(),
  broadcastSessionUpdated: vi.fn(),
}));

vi.mock('../utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { OpencodeClientService } from '../services/opencode_client_service';
import { buildOpencodeHealthPayload } from '../services/opencode_health';
import { OpencodeStreamBridge } from '../services/opencode_stream_bridge';

let servers: Server[] = [];
let bridges: OpencodeStreamBridge[] = [];

async function listen(server: Server, port?: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP listener');
  return (address as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections?.();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function reservePort(): Promise<number> {
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  return port;
}

function attachClient(url: string): OpencodeClientService {
  const client = new OpencodeClientService();
  engine.state.client = client as unknown as Record<PropertyKey, unknown>;
  vi.spyOn(client as unknown as { serverUrl: string }, 'serverUrl', 'get').mockReturnValue(url);
  return client;
}

async function waitForImmediate(predicate: () => boolean, attempts = 200): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for fake engine');
}

function retryState(bridge: OpencodeStreamBridge): {
  globalRetryTimer: ReturnType<typeof setTimeout> | null;
  globalSubscribeInFlight: boolean;
} {
  return bridge as unknown as {
    globalRetryTimer: ReturnType<typeof setTimeout> | null;
    globalSubscribeInFlight: boolean;
  };
}

afterEach(async () => {
  for (const bridge of bridges.splice(0)) bridge.dispose();
  for (const server of servers.splice(0)) await close(server);
  engine.state.client = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('gap X6 engine event bridge lifecycle', () => {
  it('recovers immediately when engine-ready follows a capped global-SSE retry delay', async () => {
    // Regression: an engine-ready callback was ignored behind a stale 30s retry timer.
    const port = await reservePort();
    const client = attachClient(`http://127.0.0.1:${port}`);
    const engineReady = vi.spyOn(client, 'isReady', 'get').mockReturnValue(false);
    const bridge = new OpencodeStreamBridge();
    bridges.push(bridge);
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });

    await bridge.ensureGlobalStream();
    await waitForImmediate(() => {
      const state = retryState(bridge);
      return !state.globalSubscribeInFlight && state.globalRetryTimer !== null;
    });
    for (const delayMs of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      await vi.advanceTimersByTimeAsync(delayMs);
      await waitForImmediate(() => {
        const state = retryState(bridge);
        return !state.globalSubscribeInFlight && state.globalRetryTimer !== null;
      });
    }

    let connections = 0;
    const fakeEngine = createServer((request, response) => {
      if (request.url !== '/global/event') {
        response.statusCode = 404;
        response.end();
        return;
      }
      connections += 1;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"directory":"/fixture","payload":{"type":"server.heartbeat"}}\n\n');
    });
    servers.push(fakeEngine);
    await listen(fakeEngine, port);

    engineReady.mockReturnValue(true);
    await bridge.ensureGlobalStream();

    expect(connections).toBe(1);
    expect(buildOpencodeHealthPayload(
      { isReady: true, statusMessage: 'ready', websearchConfigured: false },
      bridge,
    )).toMatchObject({ status: 'ready', bridgeLive: true });
  });

  it('does not become live when shutdown disposes the bridge during an in-flight global-SSE subscribe', async () => {
    // Regression: shutdown could install a late SSE subscription after the bridge had been disposed.
    let releaseHeaders!: () => void;
    let signalRequest!: () => void;
    const requestStarted = new Promise<void>((resolve) => { signalRequest = resolve; });
    const headerGate = new Promise<void>((resolve) => { releaseHeaders = resolve; });
    const fakeEngine = createServer(async (request, response) => {
      if (request.url !== '/global/event') {
        response.statusCode = 404;
        response.end();
        return;
      }
      signalRequest();
      await headerGate;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"directory":"/fixture","payload":{"type":"server.heartbeat"}}\n\n');
    });
    servers.push(fakeEngine);
    const port = await listen(fakeEngine);
    attachClient(`http://127.0.0.1:${port}`);
    const bridge = new OpencodeStreamBridge();
    bridges.push(bridge);

    const subscribe = bridge.ensureGlobalStream();
    await requestStarted;
    bridge.dispose();
    releaseHeaders();
    await subscribe;

    expect(buildOpencodeHealthPayload(
      { isReady: true, statusMessage: 'ready', websearchConfigured: false },
      bridge,
    )).toMatchObject({ status: 'unavailable', bridgeLive: false });
  });
});
