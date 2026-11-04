// Launch the real packaged Rhythm.app and attach Playwright over CDP.
// ponytail: hardened fuses disable Node inspection, so `_electron.launch` cannot work;
// the app owns its runtime on the validated fixture's ports.
import { test as base, chromium, type Browser, type Page } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { packagedRuntimeConfiguration } from './packaged-runtime.mjs';
import { readQualificationListenerPids } from '../../../api_server/resources/qualification-listener-observation.cjs';

const appPath = process.env.RHYTHM_PACKAGED_APP ?? '';
// A qualification fixture supplies private HOME and Chromium profile authority. Only explicit
// ordinary smoke/discovery mode retains the saved-profile fallback; sandbox mode rejects it.
const fixtureManifest = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const fixture = fixtureManifest ? readQualificationFixture(fixtureManifest, process.env.RHYTHM_FEATURE_EXPECTED_REVISION) : undefined;
const runtime = packagedRuntimeConfiguration(fixture?.manifest, process.env.RHYTHM_QUALIFICATION_SANDBOX === '1');
export const API = runtime.api;
export const ENGINE = runtime.engine;
export const GATEWAY = runtime.gateway;
export const API_PORT = runtime.apiPort;
export const ENGINE_PORT = runtime.enginePort;
export const GATEWAY_PORT = runtime.gatewayPort;
export const RUNTIME_PORTS = [...runtime.runtimePorts];
export const PACKAGED_LOG_PATH = fixture ? path.join(fixture.manifest.fixtureRoot, 'logs', 'packaged-app.log')
  : path.join(tmpdir(), 'rhythm-packaged-smoke.log');
if (fixture && process.env.RHYTHM_SMOKE_USER_DATA && process.env.RHYTHM_SMOKE_USER_DATA !== fixture.userDataPath)
  throw new Error('Qualification fixture Chromium profile differs');
const userData = fixture?.userDataPath ?? process.env.RHYTHM_SMOKE_USER_DATA
  ?? path.join(homedir(), 'Library/Application Support/rhythm-electron-shell');
export const loginMode = process.env.RHYTHM_SMOKE_LOGIN === '1';

export function listeningPid(port: number): string {
  if (process.platform === 'darwin') return readQualificationListenerPids([port])[port].join('\n');
  let output: string;
  try {
    output = execFileSync('/usr/sbin/lsof', ['-w', '-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 5_000 }).trim();
  } catch (error) {
    const result = error as { status?: number; stdout?: unknown; stderr?: unknown };
    if (result.status === 1 && !String(result.stdout ?? '').trim() && !String(result.stderr ?? '').trim()) return '';
    throw new Error(`Cannot inspect listener ownership for port ${port}`, { cause: error });
  }
  if (output && !output.split('\n').every((pid) => /^\d+$/.test(pid) && Number.isSafeInteger(Number(pid)) && Number(pid) > 1))
    throw new Error(`Invalid listener ownership output for port ${port}`);
  return output;
}

type OwnedRuntimeProcess = { pid: string; identity: string };

function processIdentity(pid: string): string | null {
  try {
    return execFileSync('/bin/ps', ['-p', pid, '-o', 'lstart=', '-o', 'comm='], { encoding: 'utf8', timeout: 5_000 }).trim() || null;
  } catch (error) {
    const result = error as { status?: number; stdout?: unknown; stderr?: unknown };
    if (result.status === 1 && !String(result.stdout ?? '').trim() && !String(result.stderr ?? '').trim()) return null;
    throw new Error(`Cannot inspect process identity for PID ${pid}`, { cause: error });
  }
}

/** Capture start time + command only while the app's parent chain proves ownership. */
export function captureOwnedListeners(ports: number[], root: number): OwnedRuntimeProcess[] {
  const owned: OwnedRuntimeProcess[] = [];
  const pids = new Set(ports.flatMap((port) => listeningPid(port).split('\n').filter(Boolean)));
  for (const pid of pids) {
    const identity = processIdentity(pid);
    if (identity && descendsFrom(pid, root) && processIdentity(pid) === identity) owned.push({ pid, identity });
  }
  return owned;
}

/**
 * Wait until `ports` have no listener. A SIGKILLed shell orphans its api_server/engine, which
 * exit on their own parent watchdog (~2.5s observed); after `graceMs`, force only `owned` pids
 * whose start time and command still match the snapshot captured under this run's app.
 */
export async function releasePorts(ports: number[], owned: Iterable<OwnedRuntimeProcess>, { graceMs = 10_000, killWaitMs = 5_000 } = {}) {
  const busy = () => ports.filter((port) => listeningPid(port));
  const waitFree = async (ms: number) => {
    for (const deadline = Date.now() + ms; busy().length && Date.now() < deadline;) await delay(250);
  };
  await waitFree(graceMs);
  if (!busy().length) return;
  for (const { pid, identity } of owned) {
    const listeners = new Set(ports.flatMap((port) => listeningPid(port).split('\n').filter(Boolean)));
    if (!listeners.has(pid) || !identity || processIdentity(pid) !== identity) continue;
    try { process.kill(Number(pid), 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  await waitFree(killWaitMs);
  const remaining = busy();
  if (remaining.length) throw new Error(`Packaged runtime ports did not drain: ${remaining.join(', ')}`);
}

/** True when `pid` is `root` or one of its descendants (never adopt a foreign listener). */
export function descendsFrom(pid: string, root: number): boolean {
  for (let current = Number(pid), hops = 0; current > 1 && hops < 32; hops++) {
    if (current === root) return true;
    try {
      current = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(current)], { encoding: 'utf8', timeout: 5_000 }).trim());
    } catch { return false; }
  }
  return false;
}

export function bundleVersion(app: string): string {
  return execFileSync('/usr/bin/defaults', ['read', path.join(app, 'Contents/Info.plist'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim();
}

export type PackagedApp = {
  page: Page;
  child: ChildProcess;
  appPath: string;
  pageErrors: string[];
  output(): string;
  /** Idempotent: SIGTERM (graceful quit), escalate to SIGKILL after 15s. */
  quit(): Promise<{ code: number | null; signal: string | null }>;
  /**
   * Quit and relaunch against the same fixture; this object then holds the new process and page. `appPath` launches a
   * different bundle (a fixture-owned clone, e.g. a purpose-built corrupted candidate) until the next plain restart.
   */
  restart(options?: { appPath?: string }): Promise<Page>;
  /**
   * Same process, new CDP client: drop this connection, wait until DevTools lists a committed rhythm://app window,
   * attach again and return that window. For an in-process window replacement (logout). Leaves `page`/`pageErrors` to the caller.
   */
  reconnect(): Promise<Page>;
};

export function packagedLaunchEnvironment(
  environment: NodeJS.ProcessEnv,
  userDataPath: string,
  fixtureRoot?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...environment,
    ...(fixtureRoot ? {
      HOME: path.join(fixtureRoot, 'home'),
      XDG_CONFIG_HOME: path.join(fixtureRoot, 'xdg-config'),
      XDG_DATA_HOME: path.join(fixtureRoot, 'xdg-data'),
      XDG_CACHE_HOME: path.join(fixtureRoot, 'xdg-cache'),
      XDG_STATE_HOME: path.join(fixtureRoot, 'xdg-state'),
      OPENCODE_TEST_HOME: path.join(fixtureRoot, 'engine-home'),
      TMPDIR: path.join(fixtureRoot, 'tmp'),
      TMP: path.join(fixtureRoot, 'tmp'),
      TEMP: path.join(fixtureRoot, 'tmp'),
    } : {}),
    RHYTHM_SHELL_USER_DATA: userDataPath,
  };
  if (fixtureRoot) {
    delete env.RHYTHM_HERMES_DESKTOP_ARTIFACT_DIR;
    delete env.RHYTHM_HERMES_DESKTOP_ALLOW_DIRTY_ARTIFACT;
  }
  return env;
}

async function launch(bundle = appPath): Promise<{ app: PackagedApp; browser: Browser }> {
  if (fixtureManifest) readQualificationFixture(fixtureManifest, process.env.RHYTHM_FEATURE_EXPECTED_REVISION);
  if (!bundle || !existsSync(path.join(bundle, 'Contents/MacOS/Rhythm'))) {
    throw new Error(`Set RHYTHM_PACKAGED_APP to a Rhythm.app bundle (got "${bundle}")`);
  }
  // Only the candidate itself or a clone inside the disposable fixture may ever be launched against the fixture.
  if (bundle !== appPath && !(fixture && path.resolve(bundle).startsWith(`${fixture.manifest.fixtureRoot}/`))) {
    throw new Error(`Refusing to launch ${bundle}: an alternate bundle must live inside the qualification fixture`);
  }
  const launchEnv = packagedLaunchEnvironment(process.env, userData, fixture?.manifest.fixtureRoot);
  if (fixture) {
    const temporary = launchEnv.TMPDIR!;
    try { mkdirSync(temporary, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = lstatSync(temporary);
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(temporary) !== temporary
      || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700)
      throw new Error('Qualification temporary directory ownership invalid before engine probe');
  }
  const expectedRevision = process.env.RHYTHM_FEATURE_EXPECTED_REVISION;
  if (expectedRevision) {
    const identityPath = path.join(bundle, 'Contents/Resources/api_server/build-identity.json');
    const identity = existsSync(identityPath) ? JSON.parse(readFileSync(identityPath, 'utf8')) : null;
    if (identity?.schemaVersion !== 1 || identity.sourceRevision !== expectedRevision) {
      throw new Error(`UNVERIFIED: bundle must be built from mega ${expectedRevision}; refusing to launch it against the real profile`);
    }
    const engineVersion = execFileSync(path.join(bundle, 'Contents/Resources/opencode_bin/opencode'), ['--version'], { encoding: 'utf8', timeout: 30_000, env: launchEnv }).trim();
    if (engineVersion !== `0.0.0-rhythm-${expectedRevision}`) throw new Error('UNVERIFIED: bundled engine does not match the mega revision');
  }
  // Never adopt an existing listener. Sandbox launches coexist only on their own reserved ports.
  const busy = runtime.launchPorts.filter((port) => listeningPid(port));
  if (busy.length) throw new Error(`Packaged runtime ports ${busy.join(', ')} are in use; refusing to launch.`);

  mkdirSync(userData, { recursive: true, mode: 0o700 });
  rmSync(path.join(userData, 'DevToolsActivePort'), { force: true });

  // Log to a file, not a pipe: the app must never write into a pipe this runner has closed.
  const logPath = PACKAGED_LOG_PATH;
  mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const log = openSync(logPath, 'w');
  const child = spawn(path.join(bundle, 'Contents/MacOS/Rhythm'), ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'], {
    env: launchEnv,
    stdio: ['ignore', log, log],
  });
  closeSync(log);
  const running = () => child.exitCode === null && child.signalCode === null;
  const stop = async () => {
    // Snapshot this app's runtime listeners while the parent chain still proves ownership.
    let owned: OwnedRuntimeProcess[] = [];
    let custodyError: unknown;
    try { if (child.pid !== undefined && running()) owned = captureOwnedListeners(RUNTIME_PORTS, child.pid); }
    catch (error) { custodyError = error; } // Still stop the exact child we spawned if inspection fails.
    if (running()) {
      child.kill('SIGTERM');
      for (let i = 0; i < 150 && running(); i++) await delay(100);
      if (running()) child.kill('SIGKILL');
      for (let i = 0; i < 50 && running(); i++) await delay(100);
    }
    await releasePorts(RUNTIME_PORTS, owned);
    if (custodyError) throw custodyError;
    return { code: child.exitCode, signal: child.signalCode };
  };
  const output = () => { try { return readFileSync(logPath, 'utf8').slice(-65_536); } catch { return ''; } };
  try {
    return await attach(child, userData, output, stop, bundle);
  } catch (error) {
    await stop();
    throw error;
  }
}

async function attach(
  child: ChildProcess, userData: string, output: () => string,
  stop: () => Promise<{ code: number | null; signal: string | null }>,
  appPath: string,
): Promise<{ app: PackagedApp; browser: Browser }> {
  let endpoint = '';
  for (let i = 0; i < 300 && !endpoint; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Rhythm exited before CDP was ready\n${output()}`);
    endpoint = output().match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)/)?.[1] ?? '';
    const activePort = path.join(userData, 'DevToolsActivePort');
    if (!endpoint && existsSync(activePort)) {
      const [port, wsPath] = readFileSync(activePort, 'utf8').trim().split('\n');
      if (port && wsPath) endpoint = `ws://127.0.0.1:${port}${wsPath}`;
    }
    if (!endpoint) await delay(100);
  }
  if (!endpoint) throw new Error(`Packaged Chromium never exposed CDP\n${output()}`);

  let browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
  const page = await shellWindow(browser, output);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const quit = async () => { await browser.close().catch(() => {}); return stop(); };
  const restart = async (): Promise<Page> => { throw new Error('restart is provided by the packaged worker fixture'); };
  // One client at a time, attached only after the replacement window committed: connectOverCDP waits for every page's
  // first non-initial commit, and a client attached while logout's replacement window was still on its initial empty
  // document never saw that commit (the worker's own client missed the window; a second client hung in connect).
  const reconnect = async (): Promise<Page> => {
    await browser.close().catch(() => {});
    // ponytail: bounded retry; a connect that still misses names every target so the blocking one is visible.
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await waitForCommittedShell(endpoint);
      try {
        browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
        return await shellWindow(browser, output);
      } catch (error) {
        lastError = error;
        console.warn(`[packaged-app] reconnect attempt ${attempt} failed; targets: ${JSON.stringify(await devToolsTargets(endpoint))}; `
          + `renderer probes: ${JSON.stringify(await probeRenderers(endpoint))}`);
      }
    }
    // The worker's restart truncates the app log, so keep main's output from the window that never attached.
    console.warn(`[packaged-app] app log at reconnect failure:\n${output().slice(-6_000)}`);
    throw lastError;
  };
  return { app: { page, child, appPath, pageErrors, output, quit, restart, reconnect }, browser };
}

async function shellWindow(browser: Browser, output: () => string): Promise<Page> {
  const context = browser.contexts()[0];
  let page = context.pages().find((candidate) => candidate.url().startsWith('rhythm://app'));
  // The window opens after the runtime is ready (45s budget, longer on a quarantined first launch).
  for (let i = 0; !page && i < 900; i++) {
    await delay(100);
    page = context.pages().find((candidate) => candidate.url().startsWith('rhythm://app'));
  }
  if (!page) {
    await browser.close().catch(() => {});
    throw new Error(`No rhythm://app window after 90s. Pages: ${context.pages().map((p) => p.url()).join(', ')}\n${output().slice(-3000)}`);
  }
  return page;
}

/** Poll DevTools' HTTP target list (no CDP client, no auto-attach) until a rhythm://app window committed and no page is still on its initial empty document. */
function devToolsTargets(endpoint: string): Promise<{ type: string; url: string }[]> {
  return fetch(`http://127.0.0.1:${new URL(endpoint).port}/json/list`, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.json() as Promise<{ type: string; url: string }[]>)
    .then((targets) => targets.map(({ type, url }) => ({ type, url })))
    .catch(() => []);
}

/** Ask each page target's own renderer to evaluate `1` over raw CDP: 'blocked' means it committed but never answers. */
async function probeRenderers(endpoint: string): Promise<{ url: string; renderer: string }[]> {
  const targets = await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json/list`, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.json() as Promise<{ type: string; url: string; webSocketDebuggerUrl?: string }[]>).catch(() => []);
  return Promise.all(targets.filter((target) => target.type === 'page').map(async ({ url, webSocketDebuggerUrl }) => {
    if (!webSocketDebuggerUrl) return { url, renderer: 'no debugger url (another client attached)' };
    const renderer = await new Promise<string>((resolve) => {
      const socket = new WebSocket(webSocketDebuggerUrl);
      const done = (result: string) => { clearTimeout(timer); socket.close(); resolve(result); };
      const timer = setTimeout(() => done('blocked: no Runtime.evaluate reply in 3s'), 3_000);
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } }));
      socket.onmessage = (event) => { if (JSON.parse(String(event.data)).id === 1) done('answers'); };
      socket.onerror = () => done('socket error');
    });
    return { url, renderer };
  }));
}

async function waitForCommittedShell(endpoint: string, timeoutMs = 60_000) {
  let urls: string[] = [];
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    const targets = await devToolsTargets(endpoint);
    urls = targets.filter((target) => target.type === 'page').map((target) => target.url);
    if (urls.some((url) => url.startsWith('rhythm://app')) && urls.every(Boolean)) return;
    await delay(100);
  }
  throw new Error(`DevTools lists no committed rhythm://app window after ${timeoutMs / 1000}s. Pages: ${JSON.stringify(urls)}`);
}

/** Wait for the main UI; in login mode, give the human time to finish Google sign-in once. */
export async function waitForSignedIn(page: Page) {
  const signIn = page.getByRole('heading', { name: 'Sign in to Rhythm' });
  const main = page.locator('#main-content');
  const fatal = page.getByRole('heading', { name: 'Live gateway could not start', exact: true });
  await main.or(signIn).or(fatal).first().waitFor({ timeout: 90_000 });
  if (await main.isVisible()) return;
  if (await fatal.isVisible()) throw new Error(`Packaged startup failed: ${await page.getByRole('alert').innerText()}`);
  if (!loginMode) {
    throw new Error('UNVERIFIED: the smoke profile is not signed in. Run `npm run test:packaged:login` once and complete Google sign-in.');
  }
  console.log('\n>>> Click "Continue with Google" in the Rhythm window and finish sign-in (5 minutes)...\n');
  await main.waitFor({ timeout: 300_000 });
}

export const test = base.extend<{ page: Page }, { packaged: PackagedApp }>({
  packaged: [async ({}, use) => {
    const { app } = await launch();
    app.restart = async (options) => {
      await app.quit();
      const { app: next } = await launch(options?.appPath);
      // Keep one error ledger and one object so the worker teardown quits the live process.
      next.page.on('pageerror', (error) => app.pageErrors.push(error.message));
      Object.assign(app, { page: next.page, child: next.child, appPath: next.appPath, output: next.output, quit: next.quit, reconnect: next.reconnect });
      return app.page;
    };
    try { await use(app); } finally { await app.quit(); }
  }, { scope: 'worker', timeout: 120_000 }],
  page: async ({ packaged }, use) => { await use(packaged.page); },
});
export { expect } from '@playwright/test';
