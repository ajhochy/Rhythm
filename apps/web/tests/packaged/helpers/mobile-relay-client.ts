import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedRevision } from '../feature-test';
import { requireDisposableFixture } from './w2-sessions-fixture';
import { qualificationRuntimePorts } from '../../../../shared/qualification-runtime-ports.mjs';

export type RelayDeviceSeed = {
  id: string; hostId: string; userId: number; name: string; tokenVerifier: string;
  revokedAt: null; createdAt: string;
};
export type MobileRelayClientStatus = {
  macOnline: boolean; lastUplinkAt: string | null; originMatches: boolean;
  generation: number; held: boolean; blockedUpgrades: number; closedUplinks: number;
  heartbeat: { frozen: boolean; frozenAt: number | null; frozenLastUplinkAt: string | null;
    requestsWhileFrozen: number; activeRequests: number; elapsedMs: number | null;
    pausedSocketClosed: boolean; idleWindowUncontaminated: boolean; sameGeneration: boolean };
  staticExport: { manifestSha256: string; fileCount: number };
};
export type MobileRelayClientFixture = {
  baseUrl: string; root: string; projectDirectory: string;
  status(): Promise<MobileRelayClientStatus>;
  freezeOwnedUplink(): Promise<MobileRelayClientStatus>;
  releaseOwnedUplink(): Promise<MobileRelayClientStatus>;
  close(): Promise<void>;
};

/** One real router in a separate private process; no API bootstrap, provider, engine or cloud auth. */
export async function startMobileRelayClientFixture(appPath: string, seed: RelayDeviceSeed,
  scope: { projectId: string; sdkSessionId: string },
  staticExport: { root: string; manifestSha256: string }): Promise<MobileRelayClientFixture> {
  const manifest = requireDisposableFixture();
  const ports = qualificationRuntimePorts(manifest);
  if (process.env.RHYTHM_QUALIFICATION_SANDBOX !== '1' || !ports || ports.relay !== 4100
      || process.env.RHYTHM_PACKAGED_NON_QUALIFYING !== '1' || manifest.syntheticActor?.modelLoan
      || manifest.relayLoopback?.url !== `ws://127.0.0.1:${ports.relay}/relay/uplink`
      || !/^[a-f0-9]{64}$/.test(manifest.relayLoopback.bearer)
      || seed.userId !== manifest.ownerUserId || seed.revokedAt !== null
      || !seed.name.startsWith('[smoke] w3 relay device ') || !/^[a-f0-9]{64}$/.test(seed.tokenVerifier))
    throw new Error('Real relay fixture requires the exact no-model synthetic sandbox');
  const apiRoot = path.join(appPath, 'Contents/Resources/api_server');
  if (realpathSync(apiRoot) !== apiRoot) throw new Error('Packaged API root is not canonical');
  const identity = JSON.parse(readFileSync(path.join(apiRoot, 'build-identity.json'), 'utf8'));
  if (identity.schemaVersion !== 1 || identity.sourceRevision !== expectedRevision
      || manifest.sourceRevision !== expectedRevision) throw new Error('Real relay source identity differs');
  const logs = path.join(manifest.fixtureRoot, 'logs');
  const logsStat = lstatSync(logs);
  if (!logsStat.isDirectory() || logsStat.isSymbolicLink() || realpathSync(logs) !== logs
      || logsStat.uid !== process.getuid?.()) throw new Error('Fixture logs ownership differs');
  const root = mkdtempSync(path.join(logs, 'mobile-real-relay-'));
  const stat = lstatSync(root);
  if (realpathSync(root) !== root || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw new Error('Real relay root ownership differs');
  const rootIdentity = { dev: stat.dev, ino: stat.ino, uid: stat.uid };
  const nonce = randomUUID();
  for (const name of ['home', 'tmp', 'config', 'data', 'cache', 'state', 'artifacts', 'project'])
    mkdirSync(path.join(root, name), { mode: 0o700 });
  const core = ['dist/routes/relay_gateway_routes.js', 'dist/services/relay_uplink_server.js',
    'dist/middleware/mobile_device_auth.js', 'dist/services/mobile_pairing_service.js',
    'dist/database/db.js', 'dist/config/env.js'];
  const sourceHashes = Object.fromEntries(core.map(relative => {
    const file = path.join(apiRoot, relative), entry = lstatSync(file);
    if (!entry.isFile() || entry.isSymbolicLink() || realpathSync(file) !== file)
      throw new Error('Real relay product source is not a canonical regular file');
    return [relative, createHash('sha256').update(readFileSync(file)).digest('hex')];
  }));
  writeFileSync(path.join(root, 'custody.json'), JSON.stringify({ schemaVersion: 1, nonce,
    status: 'pending', sourceRevision: expectedRevision, rootIdentity, sourceHashes,
    port: ports.relay, policy: 'retain-entire-root-on-all-outcomes' }) + '\n', { flag: 'wx', mode: 0o600 });
  let output: number, failureOutput: number, failureIdentity: ReturnType<typeof fstatSync>;
  const opened: number[] = [];
  try {
    output = openSync(path.join(root, 'child.log'), 'wx', 0o600); opened.push(output);
    failureOutput = openSync(path.join(root, 'failure-classification.json'), 'wx+', 0o600); opened.push(failureOutput);
    failureIdentity = fstatSync(failureOutput);
  } catch (primary) {
    const errors = [primary];
    for (const fd of opened) { try { closeSync(fd); } catch (error) { errors.push(error); } }
    throw new AggregateError(errors, 'Real relay descriptor setup failed; fixture retained');
  }
  // No inherited environment, NODE_OPTIONS, config authority, account paths, proxy or provider flags.
  // In particular config/env.ts must NOT repoint this child at the packaged fixture's SQLite DB.
  const env = {
    PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'),
    TMP: path.join(root, 'tmp'), TEMP: path.join(root, 'tmp'), LANG: 'en_US.UTF-8', TZ: 'UTC',
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'),
    NODE_ENV: 'test', DB_CLIENT: 'sqlite', DB_PATH: ':memory:', RHYTHM_ROLE: 'relay',
    PORT: String(ports.relay), API_BIND_HOST: '127.0.0.1',
    RHYTHM_OPENCODE_ENGINE_PORT: String(ports.engine), MOBILE_GATEWAY_PORT: String(ports.gateway),
    RHYTHM_API_LOG_PATH: path.join(root, 'api.log'),
    RHYTHM_DECISION_ROUTER_FILE: path.join(root, 'decision-router.json'),
    RHYTHM_ACCOUNTS_FILE: path.join(root, 'anthropic-accounts.json'),
    RHYTHM_OPENAI_ACCOUNTS_FILE: path.join(root, 'openai-accounts.json'),
    LIVE_ARTIFACT_STORAGE_DIR: path.join(root, 'artifacts'),
    MEMORY_VAULT_PATH: path.join(root, 'memory'), MEMORY_VAULT_SUBDIR: '',
    RHYTHM_NUMBAT_MONITORING_DISABLED: '1',
  };
  let child: ChildProcess;
  try {
    child = fork(fileURLToPath(new URL('./mobile-relay-client-child.mjs', import.meta.url)), [], {
      cwd: root, env, execPath: process.execPath, execArgv: [], stdio: ['ignore', output, output, 'ipc', failureOutput],
    });
  } catch (error) {
    closeSync(failureOutput); throw error;
  } finally { closeSync(output); }
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  const allowedCodes = ['UNKNOWN', 'EACCES', 'EPERM', 'EADDRINUSE', 'ENOENT', 'EPIPE', 'ECONNRESET', 'ERR_ASSERTION'];
  let childFailure: { errorCode: string; permissionDenied: boolean } | undefined;
  const recordRelayFailure = (value: unknown): Error => {
    const item = value as { errorCode?: unknown; permissionDenied?: unknown } | undefined;
    const errorCode = typeof item?.errorCode === 'string' && allowedCodes.includes(item.errorCode) ? item.errorCode : 'UNKNOWN';
    childFailure = { errorCode, permissionDenied: childFailure?.permissionDenied === true || item?.permissionDenied === true
      || errorCode === 'EACCES' || errorCode === 'EPERM' };
    return Object.assign(new Error(childFailure.permissionDenied
      ? `Real relay permission denial; STOP (EACCES/EPERM; code=${errorCode})`
      : `Real relay child operation failed (code=${errorCode})`), { permissionDenied: childFailure.permissionDenied });
  };
  let spawnError: Error | undefined;
  let closed = false;
  const childClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('error', error => { spawnError = recordRelayFailure({ errorCode: (error as NodeJS.ErrnoException).code }); });
    child.once('close', (code, signal) => {
      closed = true;
      for (const waiter of pending.values()) waiter.reject(new Error('Real relay child closed before acknowledgement'));
      pending.clear(); resolve({ code, signal });
    });
  });
  child.on('message', value => {
    if (!value || typeof value !== 'object') return;
    const reply = value as { nonce?: string; type?: string; id?: string; ok?: boolean; value?: unknown };
    if (reply.type === 'fixture-failure' && (reply.nonce === nonce || reply.nonce === undefined)) {
      // This listener belongs to the exact child; an unsolicited failure must not be discarded
      // merely because it has no outstanding request ID. Pre-start failures have no nonce yet.
      const error = recordRelayFailure(reply.value);
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear(); return;
    }
    if (reply.nonce !== nonce || typeof reply.id !== 'string') return;
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    if (reply.ok !== true) {
      waiter.reject(recordRelayFailure(reply.value));
    }
    else waiter.resolve(reply.value);
  });
  const bounded = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Real relay child deadline exceeded; fixture retained')), ms);
    })]); } finally { if (timer) clearTimeout(timer); }
  };
  const request = async (operation: string, payload: object = {}): Promise<unknown> => {
    if (childFailure && operation !== 'stop') throw recordRelayFailure(childFailure);
    if (closed || !child.connected) throw new Error('Real relay child unavailable');
    const id = randomUUID();
    const reply = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.send({ nonce, id, operation, ...payload }, error => {
        if (error) { pending.delete(id); reject(recordRelayFailure({ errorCode: (error as NodeJS.ErrnoException).code })); }
      });
    });
    try { return await bounded(reply, 20_000); } finally { pending.delete(id); }
  };
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    let failure: unknown;
    let ack: unknown;
    try { ack = await request('stop'); } catch (error) { failure = error; }
    if (failure && !closed && child.pid && child.exitCode === null && child.signalCode === null) {
      // One graceful signal to this exact ChildProcess only; no PID discovery or process-group signal.
      try { child.kill('SIGINT'); } catch (error) { failure = new AggregateError([failure, error], 'Real relay interruption failed'); }
    }
    let result: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    try { result = await bounded(childClosed, 20_000); } catch (error) {
      failure = failure ? new AggregateError([failure, error], 'Real relay close remains uncertain') : error;
    }
    try {
      // Read only the exact pre-opened classification FD, never child.log or a path supplied by IPC.
      const current = fstatSync(failureOutput);
      if (!current.isFile() || current.dev !== failureIdentity.dev || current.ino !== failureIdentity.ino
          || current.uid !== failureIdentity.uid || current.size < 0 || current.size > 256)
        throw new Error('Real relay classification custody/size differs');
      if (current.size) {
        const bytes = Buffer.alloc(current.size);
        if (readSync(failureOutput, bytes, 0, bytes.length, 0) !== bytes.length)
          throw new Error('Real relay classification is incomplete');
        const item = JSON.parse(bytes.toString('utf8')) as { errorCode?: unknown; permissionDenied?: unknown };
        if (!item || Object.keys(item).sort().join(',') !== 'errorCode,permissionDenied'
            || typeof item.errorCode !== 'string' || !allowedCodes.includes(item.errorCode)
            || typeof item.permissionDenied !== 'boolean') throw new Error('Real relay classification schema differs');
        recordRelayFailure(item);
      }
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], 'Real relay classification unavailable') : error;
    } finally { closeSync(failureOutput); }
    if (failure || spawnError || childFailure || !ack || (ack as { closed?: boolean }).closed !== true || !result
        || result.code !== 0 || result.signal !== null)
      throw Object.assign(new AggregateError([failure, spawnError, childFailure && recordRelayFailure(childFailure)].filter(Boolean),
        childFailure?.permissionDenied ? 'Real relay permission denial; STOP (EACCES/EPERM); fixture retained'
          : 'Real relay closure proof unavailable; fixture retained'), { permissionDenied: childFailure?.permissionDenied === true });
    const current = lstatSync(root);
    if (!current.isDirectory() || current.isSymbolicLink() || realpathSync(root) !== root
        || current.dev !== rootIdentity.dev || current.ino !== rootIdentity.ino || current.uid !== rootIdentity.uid)
      throw new Error('Real relay root identity changed; retained');
    writeFileSync(path.join(root, 'closed.json'), JSON.stringify({ schemaVersion: 1, nonce,
      status: 'complete', sourceRevision: expectedRevision, rootIdentity,
      childClosed: true, socketsClosed: true, databaseClosed: true }) + '\n', { flag: 'wx', mode: 0o600 });
  })();
  try {
    await request('start', { apiRoot, root, rootIdentity, sourceRevision: expectedRevision,
      port: ports.relay, bearer: manifest.relayLoopback.bearer, seed, scope, staticExport });
  } catch (primary) {
    try { await close(); } catch (cleanup) { throw Object.assign(new AggregateError([primary, cleanup],
      childFailure?.permissionDenied ? 'Real relay permission denial; STOP (EACCES/EPERM); retained'
        : 'Real relay startup/cleanup failed; retained'), { permissionDenied: childFailure?.permissionDenied === true }); }
    throw primary;
  }
  return { baseUrl: `http://127.0.0.1:${ports.relay}/relay`, root,
    projectDirectory: path.join(root, 'project'),
    status: async () => await request('status') as MobileRelayClientStatus,
    freezeOwnedUplink: async () => await request('freeze') as MobileRelayClientStatus,
    releaseOwnedUplink: async () => await request('release') as MobileRelayClientStatus,
    close };
}
