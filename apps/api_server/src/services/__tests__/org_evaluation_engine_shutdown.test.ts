import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Only source text enters these harnesses. No service imports, stores, actual
// child processes, listeners, credentials, or native boundaries are reachable.
const vendor = resolve('vendor/opencode-ai-sdk');
const servicePath = resolve('src/services/opencode_client_service.ts');
class Child extends EventEmitter {
  pid: number | undefined = 73001;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn(() => true);
  finish(code = 0) {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}
function sdk() {
  const child = new Child();
  const launch = vi.fn((..._args: unknown[]) => child);
  const groupRecords: Array<{ fd: number; value: unknown }> = [];
  const writeGroup = vi.fn((fd: number, bytes: string) => { groupRecords.push({ fd, value: JSON.parse(bytes) }); });
  const processMock = { env: { RHYTHM_EVALUATION_WORKER: '1' }, platform: 'darwin', kill: vi.fn() };
  const common = { process: processMock, setTimeout, clearTimeout, AbortController };
  const processSource = readFileSync(resolve(vendor, 'process.js'), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const lifecycle = runInNewContext(`${processSource}\n({stop, bindAbort,
    createOwnedProcessShutdown: typeof createOwnedProcessShutdown === 'function' ? createOwnedProcessShutdown : undefined})`,
  { ...common, spawnSync: () => { throw Error('Unexpected native spawn'); } });
  const serverSource = readFileSync(resolve(vendor, 'server.js'), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const create = runInNewContext(`${serverSource}\ncreateOpencodeServer`, { ...common, ...lifecycle, launch, writeSync: writeGroup });
  return { child, launch, create, processMock, groupRecords, writeGroup };
}
async function ready(h: ReturnType<typeof sdk>, extra = {}) {
  const pending = h.create({ port: 57301, evaluationOwnedShutdown: true, ...extra });
  h.child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:57301\n'));
  return pending;
}
async function ticks() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }
function service(worker = true, createOpencode?: (options: unknown) => Promise<unknown>) {
  const source = ts.createSourceFile(servicePath, readFileSync(servicePath, 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'OpencodeClientService')! as ts.ClassDeclaration;
  const fields = new Set(['status', 'client', 'server', 'attachedEngineUrl', 'lifecycleGeneration', 'error', '_shuttingDown',
    '_initializing', '_initPromise', '_engineReadyAt', '_disposeLogged', 'evaluationLifetime', 'evaluationShutdownPromise']);
  const methods = new Set(['initialize', '_initializeImpl', 'dispose', 'disposeEvaluationAsync', 'closeEvaluationServer']);
  const members = declaration.members.filter(node => node.name && (fields.has(node.name.getText(source)) || methods.has(node.name.getText(source))));
  const code = ts.transpileModule(`class OpencodeClientService {${members.map(node => node.getText(source)).join('\n')}}
    globalThis.Service = OpencodeClientService;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const forbidden = vi.fn(() => { throw Error('Unexpected initialization boundary'); });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => true });
  const context: Record<string, unknown> = { AbortController, AbortSignal, URL, fetch: fetchMock, process: { env: worker
    ? { RHYTHM_EVALUATION_WORKER: '1', RHYTHM_API_BASE: 'http://127.0.0.1:57300' } : {} },
    logger: { info() {}, error() {}, warn() {} }, sandboxEngineAttachment: forbidden, OPENCODE_ENGINE_PORT: 57301 };
  if (createOpencode) Object.assign(context, {
    sandboxEngineAttachment: () => null, augmentPathForOpencode() {}, disableEngineExternalSharing() {}, pinEngineSessionStore() {},
    Function: function () { return async () => ({ createOpencode }); },
    ensureGeminiProjectConfig: () => ({}), ensureGeminiProjectEnv() {}, ensureOmlxProviderConfig: () => ({ enabled: false }),
    reclaimStalePortForOpencode: forbidden, resolveWebsearchConfig: () => null, clearTrustedMcpVerifier() {},
    resolveOpencodeCorsOrigins: () => [], resolveOpencodeStartupTimeout: () => 5000,
    buildOpencodeServerOptions: (port: number) => ({ port }), prepareSandboxEngineLaunch() {},
  });
  runInNewContext(code, context);
  const Service = context.Service as new () => any;
  return { instance: new Service(), forbidden, fetchMock };
}
afterEach(() => vi.useRealTimers());

describe('evaluation owned engine lifetime', () => {
  it('does not acknowledge shutdown until the exact engine child closes', async () => {
    const h = sdk();
    const handle = await ready(h);
    let acknowledged = false;
    const closing = handle.closeAsync().then(() => { acknowledged = true; });
    await ticks();
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    expect(h.processMock.kill).not.toHaveBeenCalled();
    expect(acknowledged).toBe(false);
    h.child.emit('exit', 0, null);
    await ticks();
    expect(acknowledged).toBe(false);
    h.child.finish();
    await closing;
    expect(acknowledged).toBe(true);
  });

  it('coalesces repeated shutdown requests into one direct graceful signal', async () => {
    const h = sdk();
    const handle = await ready(h);
    const first = handle.closeAsync();
    const second = handle.closeAsync();
    handle.close();
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    h.child.finish();
    await Promise.all([first, second]);
    expect(h.processMock.kill).not.toHaveBeenCalled();
  });

  it('does not signal an exited child while awaiting its stdio close acknowledgement', async () => {
    const h = sdk();
    const handle = await ready(h);
    h.child.exitCode = 0; h.child.emit('exit', 0, null);
    let acknowledged = false;
    const closing = handle.closeAsync().then(() => { acknowledged = true; });
    await ticks();
    expect(h.child.kill).not.toHaveBeenCalled();
    expect(acknowledged).toBe(false);
    h.child.emit('close', 0, null); await closing;
  });

  it('refuses an already aborted launch before creating a child', async () => {
    const h = sdk();
    const controller = new AbortController(); controller.abort(Error('cancelled'));
    await expect(h.create({ port: 57301, evaluationOwnedShutdown: true, signal: controller.signal })).rejects.toThrow('cancelled');
    expect(h.launch).not.toHaveBeenCalled();
  });

  it('retains uncertainty when a pending spawn has not supplied its owned PID', async () => {
    const h = sdk(); h.child.pid = undefined;
    const pending = h.create({ port: 57301, evaluationOwnedShutdown: true }).catch((error: Error) => error);
    await ticks();
    expect(h.child.kill).not.toHaveBeenCalled();
    h.child.pid = 73001; h.child.emit('spawn');
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    h.child.finish();
    expect(await pending).toMatchObject({ code: 'EVALUATION_ENGINE_CLOSE_UNCONFIRMED' });
  });

  it('never launches an evaluation engine on daily Rhythm ports', async () => {
    const h = sdk();
    for (const port of [4001, 4002, 4096]) {
      await expect(h.create({ port, evaluationOwnedShutdown: true })).rejects.toThrow(/private evaluation worker/);
    }
    expect(h.launch).not.toHaveBeenCalled();
  });

  it('awaits child close after abort during engine readiness', async () => {
    const h = sdk();
    const controller = new AbortController();
    let rejected = false;
    const pending = h.create({ port: 57301, evaluationOwnedShutdown: true, signal: controller.signal })
      .catch((error: Error) => { rejected = true; return error; });
    controller.abort(Error('cancelled'));
    await ticks();
    expect(rejected).toBe(false);
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    h.child.finish();
    expect((await pending).message).toBe('cancelled');
  });

  it('awaits close after a post-spawn error and refuses a later ready marker', async () => {
    const h = sdk();
    let rejected = false;
    const pending = h.create({ port: 57301, evaluationOwnedShutdown: true }).catch((error: Error) => { rejected = true; return error; });
    h.child.emit('error', Error('stream failure'));
    h.child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:57301\n'));
    await ticks();
    expect(rejected).toBe(false);
    h.child.finish();
    expect((await pending).message).toBe('stream failure');
  });

  it('reports uncertain shutdown after its bound without force or group signals', async () => {
    vi.useFakeTimers();
    const h = sdk();
    const handle = await ready(h);
    const closing = handle.closeAsync().catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await closing).message).toMatch(/close.*unconfirmed/i);
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    expect(h.processMock.kill).not.toHaveBeenCalled();
  });

  // Vacancy is checked by the trusted runtime parent; this worker's sandbox
  // cannot observe grandchildren that were reparented after engine shutdown.
  it('registers its exact detached group on the private pipe before engine readiness', async () => {
    const h = sdk();
    const pending = h.create({ port: 57301, evaluationOwnedShutdown: true });
    expect(h.groupRecords).toEqual([{ fd: 4, value: { engineProcessGroup: 73001 } }]);
    expect(h.launch.mock.calls[0]![2]).toMatchObject({ detached: true });
    expect(h.launch.mock.calls[0]![2]).not.toHaveProperty('stdio');
    h.child.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:57301\n'));
    const handle = await pending;
    const closing = handle.closeAsync(); h.child.finish(); await closing;
  });

  it('stops and awaits its engine when group registration fails but retains uncertainty', async () => {
    const h = sdk(); h.writeGroup.mockImplementation(() => { throw Error('private pipe unavailable'); });
    let settled = false;
    const pending = h.create({ port: 57301, evaluationOwnedShutdown: true }).catch((error: Error) => { settled = true; return error; });
    await ticks(); expect(settled).toBe(false);
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    h.child.finish();
    expect(await pending).toMatchObject({ code: 'EVALUATION_ENGINE_CLOSE_UNCONFIRMED' });
  });

  it('does not interrupt a ready engine before the service has disposed its instances', async () => {
    const h = sdk(); const controller = new AbortController();
    const handle = await ready(h, { signal: controller.signal });
    expect(handle.isAlive()).toBe(true);
    controller.abort(); await ticks(); expect(h.child.kill).not.toHaveBeenCalled();
    const closing = handle.closeAsync(); h.child.finish(); await closing;
    expect(handle.isAlive()).toBe(false);
  });

  it('preserves ordinary synchronous SDK close behavior', async () => {
    const h = sdk();
    const handle = await ready(h, { evaluationOwnedShutdown: false });
    handle.close();
    expect(h.processMock.kill.mock.calls).toEqual([[-73001, 'SIGTERM']]);
  });

  it('awaits an assigned service engine and clears state only after close', async () => {
    const { instance } = service();
    let finish!: () => void;
    let started!: () => void;
    const closeStarted = new Promise<void>(resolveStarted => { started = resolveStarted; });
    const closeAsync = vi.fn(() => new Promise<void>(resolveClose => { finish = resolveClose; started(); }));
    const handle = { url: 'http://127.0.0.1:57301', isAlive: () => true, closeAsync, close: vi.fn() };
    instance.server = handle; instance.client = {}; instance.status = 'ready';
    const closing = instance.disposeEvaluationAsync();
    await closeStarted;
    expect(instance.server).toBe(handle);
    expect(handle.close).not.toHaveBeenCalled();
    finish(); await closing;
    expect(instance.server).toBeNull();
    expect(instance.status).toBe('uninitialized');
  });

  it('latches cancellation before initialize without touching startup boundaries', async () => {
    const { instance, forbidden } = service();
    await instance.disposeEvaluationAsync();
    await expect(instance.initialize()).rejects.toThrow(/disposed|cancelled|shutdown/i);
    expect(forbidden).not.toHaveBeenCalled();
  });

  it('wires actual service initialization to owned SDK abort without reclaiming a listener', async () => {
    const h = sdk();
    const create = vi.fn(async (options: unknown) => ({ client: {}, server: await h.create(options) }));
    const { instance, forbidden } = service(true, create);
    const initialization = instance.initialize().catch((error: Error) => error);
    await ticks();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ evaluationOwnedShutdown: true });
    expect(forbidden).not.toHaveBeenCalled();
    let acknowledged = false;
    const closing = instance.disposeEvaluationAsync().then(() => { acknowledged = true; });
    await ticks();
    expect(h.child.kill.mock.calls).toEqual([['SIGINT']]);
    expect(acknowledged).toBe(false);
    h.child.finish();
    await closing;
    expect((await initialization).message).toMatch(/disposed/);
    expect(instance.server).toBeNull();
    expect(h.processMock.kill).not.toHaveBeenCalled();
  });

  it('retains startup cleanup uncertainty through the service disposal result', async () => {
    const { instance } = service();
    instance._initPromise = Promise.reject(Object.assign(Error('Evaluation engine close is unconfirmed'),
      { code: 'EVALUATION_ENGINE_CLOSE_UNCONFIRMED' }));
    await expect(instance.disposeEvaluationAsync()).rejects.toThrow('unconfirmed');
  });

  it('waits pending initialization and closes a late owned handle', async () => {
    const { instance } = service();
    let completeInit!: () => void;
    let completeClose!: () => void;
    let started!: () => void;
    const closeStarted = new Promise<void>(resolveStarted => { started = resolveStarted; });
    instance._initPromise = new Promise<void>(resolveInit => { completeInit = resolveInit; });
    const closeAsync = vi.fn(() => new Promise<void>(resolveClose => { completeClose = resolveClose; started(); }));
    let acknowledged = false;
    const pending = instance.disposeEvaluationAsync().then(() => { acknowledged = true; });
    await ticks();
    expect(acknowledged).toBe(false);
    instance.server = { url: 'http://127.0.0.1:57301', isAlive: () => true, closeAsync, close: vi.fn() }; completeInit(); await closeStarted;
    expect(closeAsync).toHaveBeenCalledTimes(1);
    expect(acknowledged).toBe(false);
    completeClose(); await pending;
  });

  it('retains an unconfirmed service handle and rejects reuse of failed shutdown', async () => {
    const { instance } = service();
    const handle = { url: 'http://127.0.0.1:57301', isAlive: () => true, closeAsync: vi.fn().mockRejectedValue(Error('Engine close unconfirmed')), close: vi.fn() };
    instance.server = handle;
    await expect(instance.disposeEvaluationAsync()).rejects.toThrow('unconfirmed');
    await expect(instance.disposeEvaluationAsync()).rejects.toThrow('unconfirmed');
    expect(instance.server).toBe(handle);
    expect(handle.closeAsync).toHaveBeenCalledTimes(1);
  });

  it('refuses the evaluation disposer on an ordinary service instance', async () => {
    const { instance } = service(false);
    await expect(instance.disposeEvaluationAsync()).rejects.toThrow(/evaluation/i);
  });

  it('awaits the owned engine global disposal response before signalling its child', async () => {
    const { instance, fetchMock } = service();
    let completeDispose!: (value: unknown) => void;
    fetchMock.mockImplementation(() => new Promise(resolveDispose => { completeDispose = resolveDispose; }));
    const closeAsync = vi.fn().mockResolvedValue(undefined);
    instance.server = { url: 'http://127.0.0.1:57301', isAlive: () => true, closeAsync };
    const closing = instance.disposeEvaluationAsync(); await ticks();
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:57301/global/dispose', expect.objectContaining({ method: 'POST', redirect: 'error' }));
    expect(closeAsync).not.toHaveBeenCalled();
    completeDispose({ ok: true, json: async () => true }); await closing;
    expect(closeAsync).toHaveBeenCalledTimes(1);
  });

  it('retains MCP disposal uncertainty even after owned engine closure succeeds', async () => {
    const { instance, fetchMock } = service();
    fetchMock.mockRejectedValue(Error('global disposal failed'));
    const closeAsync = vi.fn().mockResolvedValue(undefined);
    instance.server = { url: 'http://127.0.0.1:57301', isAlive: () => true, closeAsync };
    await expect(instance.disposeEvaluationAsync()).rejects.toMatchObject({ code: 'EVALUATION_ENGINE_CLOSE_UNCONFIRMED' });
    expect(closeAsync).toHaveBeenCalledTimes(1);
    expect(instance.server).not.toBeNull();
  });

  it('refuses any disposal HTTP request outside the exact owned private engine URL', async () => {
    for (const url of ['https://example.invalid', 'http://127.0.0.1:4001', 'http://127.0.0.1:57301/other']) {
      const { instance, fetchMock } = service();
      const closeAsync = vi.fn().mockResolvedValue(undefined);
      instance.server = { url, isAlive: () => true, closeAsync };
      await expect(instance.disposeEvaluationAsync()).rejects.toMatchObject({ code: 'EVALUATION_ENGINE_CLOSE_UNCONFIRMED' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(closeAsync).toHaveBeenCalledTimes(1);
    }
  });

  it('waits pending initialization before disposing its instances and stops before-readiness without HTTP', async () => {
    const { instance, fetchMock } = service();
    let completeInit!: () => void;
    instance._initPromise = new Promise<void>(resolveInit => { completeInit = resolveInit; });
    instance.server = { url: 'http://127.0.0.1:57301', isAlive: () => true, closeAsync: vi.fn().mockResolvedValue(undefined) };
    const closing = instance.disposeEvaluationAsync(); await ticks();
    expect(fetchMock).not.toHaveBeenCalled();
    completeInit(); await closing;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const beforeReady = service();
    await beforeReady.instance.disposeEvaluationAsync();
    expect(beforeReady.fetchMock).not.toHaveBeenCalled();
  });

  it('does not POST to a stale engine URL after its owned child has exited', async () => {
    const { instance, fetchMock } = service();
    const closeAsync = vi.fn().mockResolvedValue(undefined);
    instance.server = { url: 'http://127.0.0.1:57301', isAlive: () => false, closeAsync };
    await expect(instance.disposeEvaluationAsync()).rejects.toMatchObject({ code: 'EVALUATION_ENGINE_CLOSE_UNCONFIRMED' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(closeAsync).toHaveBeenCalledTimes(1);
  });
});
