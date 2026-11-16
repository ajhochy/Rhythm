import type { GatewayMode } from '.';

export interface RuntimeInfo {
  engine: {
    port: number;
    pid: number | null;
    bootId: string | null;
    version: string | null;
    status: 'ready' | 'unavailable';
    bridgeLive: boolean;
  };
  api: { port: number };
  remoteOverride: string | null;
}

export interface RuntimeBlocker {
  type: 'session' | 'permission' | 'restart';
  id?: string;
  name?: string;
  status?: string;
  sessionId?: string;
  permissionId?: string;
  summary?: string;
  message?: string;
}

export interface RuntimeRestartResult {
  status: 'ready';
  bootId: string;
  previousBootId: string | null;
}

export type SessionRetentionMode = 'off' | 'dry-run' | 'on';

/** GET/PUT /system/session-retention on the local API (docs/ai/decisions/2026-09-29-session-db-retention.md). */
export interface SessionRetentionState {
  mode: SessionRetentionMode;
  source: 'env' | 'setting' | 'default';
  setting: SessionRetentionMode | null;
  lastReport?: {
    mode: SessionRetentionMode;
    finishedAt: string;
    reclaimableBytes: { engine: number | null; rhythm: number | null };
    rowsWritten: { engine: number | null; rhythm: number | null };
  };
}

export interface RuntimeGateway {
  readonly mode: GatewayMode;
  get(signal?: AbortSignal): Promise<RuntimeInfo>;
  restartEngine(): Promise<RuntimeRestartResult>;
  sessionRetention(): Promise<SessionRetentionState>;
  setSessionRetention(mode: SessionRetentionMode): Promise<SessionRetentionState>;
}

export class RuntimeGatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly blockers: RuntimeBlocker[] = [],
  ) {
    super(message);
  }
}

async function response<T>(operation: string, pending: Promise<Response>): Promise<T> {
  try {
    const result = await pending;
    const payload = await result.json().catch(() => ({})) as {
      statusMessage?: string;
      reason?: string;
      blockers?: RuntimeBlocker[];
      error?: { message?: string };
    };
    if (!result.ok) {
      throw new RuntimeGatewayError(
        result.status,
        payload.statusMessage ?? payload.error?.message ?? payload.reason ?? `${operation} failed (${result.status})`,
        payload.blockers ?? [],
      );
    }
    return payload as T;
  } catch (error) {
    if (error instanceof RuntimeGatewayError) throw error;
    throw new RuntimeGatewayError(0, `${operation} service unavailable`);
  }
}

export function createLiveRuntimeGateway(apiBase: string, fetcher: typeof fetch = fetch): RuntimeGateway {
  return {
    mode: 'live',
    get: (signal) => response<RuntimeInfo>('Load runtime', fetcher(`${apiBase}/opencode/runtime`, { method: 'GET', signal })),
    restartEngine: () => response<RuntimeRestartResult>('Restart engine', fetcher(`${apiBase}/system/restart-engine`, { method: 'POST' })),
    sessionRetention: () => response<SessionRetentionState>('Load session cleanup', fetcher(`${apiBase}/system/session-retention`, { method: 'GET' })),
    setSessionRetention: (mode) => response<SessionRetentionState>('Save session cleanup', fetcher(`${apiBase}/system/session-retention`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
    })),
  };
}

export type LocalRestartState =
  | { phase: 'idle' | 'pending' }
  | { phase: 'ready'; info: RuntimeInfo }
  | { phase: 'failed'; message: string };

function createLocalRestart(runtime: RuntimeGateway) {
  let state: LocalRestartState = { phase: 'idle' };
  let pending: Promise<RuntimeInfo> | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: LocalRestartState) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    clear() { if (!pending && state.phase !== 'idle') publish({ phase: 'idle' }); },
    wait: () => pending,
    start(restart: () => Promise<void>) {
      if (pending) return;
      const operation = Promise.resolve().then(async () => {
        await restart();
        // Desktop process health can return before the API has attached its engine SDK.
        const signal = AbortSignal.timeout(30_000);
        while (!signal.aborted) {
          try {
            const info = await runtime.get(signal);
            if (info?.engine?.status === 'ready' && info.engine.bridgeLive) return info;
          } catch (error) {
            if (!(error instanceof RuntimeGatewayError) || ![0, 503].includes(error.status)) throw error;
          }
          if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new Error('The local runtime restarted, but the OpenCode engine did not become ready. Check the engine or retry the local runtime.');
      });
      pending = operation;
      publish({ phase: 'pending' });
      void operation.then(info => {
        pending = undefined;
        publish({ phase: 'ready', info });
      }, error => {
        pending = undefined;
        publish({ phase: 'failed', message: error instanceof Error ? error.message : 'Local runtime restart failed' });
      });
    },
  };
}

// A workspace access reset retires private view state while retaining its gateway.
// An account/gateway replacement gets a different operation and cannot display this result.
const localRestarts = new WeakMap<RuntimeGateway, ReturnType<typeof createLocalRestart>>();
export function localRestartFor(runtime: RuntimeGateway) {
  let operation = localRestarts.get(runtime);
  if (!operation) {
    operation = createLocalRestart(runtime);
    localRestarts.set(runtime, operation);
  }
  return operation;
}
