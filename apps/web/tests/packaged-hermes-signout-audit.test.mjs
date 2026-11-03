import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

// Only these three source files and the TypeScript compiler are read from disk. All runtime
// filesystem, HTTP, process, browser and credential boundaries below are sealed in-memory mocks.
const source = new URL('./packaged/feature-test.ts', import.meta.url);
const ts = createRequire(source)('typescript');
const compile = url => ts.transpileModule(readFileSync(url, 'utf8').replaceAll('import.meta.url', JSON.stringify(url.href)), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const auditCode = compile(source);
const switchCode = compile(new URL('./packaged/helpers/w4-identity-switch.ts', import.meta.url));
const privacyCode = compile(new URL('./packaged/helpers/cross-01-privacy.ts', import.meta.url));
const appPath = '/sealed/candidate/Rhythm.app';
const logPath = '/sealed/fixture/logs/app.log';
const hostUrl = pathToFileURL(`${appPath}/Contents/Resources/hermes-desktop/electron/embedded-host.mjs`).href;
const disposed = `Error occurred in handler for 'hermes:api': Error: Embedded Hermes host is disposed.`;
const prepareStack = `${disposed}\n    at prepareNativeOwnedAttempt (${hostUrl}:29145:11)\n    at Object.prepare (${hostUrl}:29651:27)\n    at ${hostUrl}:25637:86\n`;
const plain = value => JSON.parse(JSON.stringify(value));
const forbidden = () => { throw new Error('Unmocked runtime operation'); };

function loadAudit(options = {}) {
  let bytes = Buffer.from('initial log\n');
  let ino = 1;
  let closed = false;
  let guestClosed = false;
  let signedIn = false;
  let dialog;
  const events = [];
  const append = value => { bytes = Buffer.concat([bytes, Buffer.from(value)]); };
  const stat = () => ({ dev: 1, ino, size: bytes.length, isFile: () => true });
  const state = { append, rotate() { ino += 1; }, rewrite(value) { bytes = Buffer.from(value); },
    close() { closed = true; guestClosed = true; }, events };
  const expect = (value, message) => ({
    toBe(want) { assert.equal(value, want, message); },
    toEqual(want) { assert.deepEqual(plain(value), plain(want), message); },
    toMatchObject(want) { for (const [key, expected] of Object.entries(want)) assert.deepEqual(value[key], expected, message); },
    toBeNull() { assert.equal(value, null, message); },
    toBeVisible: async () => {}, toHaveCount: async () => {},
    not: { toBe(want) { assert.notEqual(value, want, message); } },
  });
  expect.poll = (fn, opts = {}) => ({ async toBe(want) {
    let observed = await fn();
    if (observed !== want && options.closeGuestDuringPoll && opts.message?.includes('Hermes guest')) {
      events.push('guest-close'); guestClosed = true; append(prepareStack);
      observed = await fn();
    }
    assert.equal(observed, want, opts.message);
  } });
  const guest = { isClosed: () => guestClosed,
    url: () => pathToFileURL(`${appPath}/Contents/Resources/hermes-desktop/renderer/index.html`).href + '?embedded=1' };
  const extraGuest = { isClosed: () => false,
    url: () => 'file:///foreign/hermes-desktop/renderer/index.html?embedded=1' };
  const browser = { contexts: () => [{ pages: () => [old, fresh, ...(options.noGuests ? [] : [guest]), extraGuest] }] };
  const old = {
    isClosed: () => closed, url: () => 'rhythm://app/index.html', context: () => ({ browser: () => browser }),
    goto: async () => {}, once: (_name, fn) => { dialog = fn; }, unrouteAll: async () => {},
    getByRole: () => ({ click: async () => {
      events.push('sign-out');
      dialog({ message: () => 'Sign out of Rhythm on this device?', accept: async () => {} });
      append(options.signOutLog ?? prepareStack);
      closed = options.shellOpen !== true;
      guestClosed = options.guestOpen !== true;
      options.duringSignOut?.(state);
    } }),
  };
  const fresh = {
    isClosed: () => false, url: () => 'rhythm://app/index.html', context: () => ({ browser: () => browser }),
    on: () => {}, unrouteAll: async () => {}, locator: () => ({}),
    evaluate: async () => signedIn ? { sessionToken: 'sealed-B', user: { id: 2, email: 'b@example.invalid' } } : null,
    getByRole: (_role, selection) => ({ click: async () => {
      assert.equal(selection.name, 'Continue with Google');
      events.push('sign-in'); signedIn = true; options.afterSignIn?.(state);
    } }),
  };
  const packaged = { appPath, page: old, pageErrors: [], child: { pid: 123, exitCode: null },
    reconnect: async () => { events.push('reconnect'); options.onReconnect?.(state); return fresh; } };
  const manifest = { fixtureRoot: '/sealed/fixture', ownerUserId: 1,
    publicUserSeed: { email: 'a@example.invalid' }, syntheticActor: { tokenPath: '/sealed/token-A' },
    secondaryActor: { tokenPath: '/sealed/token-B', publicUserSeed: { id: 2, email: 'b@example.invalid' } } };
  let fdOpen = false;
  let fdIno;
  let logReads = 0;
  const fs = {
    readFileSync(file, encoding) {
      if (file === path.join(appPath, 'Contents/Resources/api_server/build-identity.json'))
        return JSON.stringify({ schemaVersion: 1, sourceRevision: 'sealed-revision' });
      if (file === '/sealed/token-A') return 'sealed-A';
      if (file === '/sealed/token-B') return 'sealed-B';
      assert.ok(file === logPath || (file === 17 && fdOpen), 'only the owned mock log may be read');
      events.push('log-read');
      if (options.rotateDuringFinalRead && ++logReads === 3) state.rotate();
      return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
    },
    statSync(file) { assert.equal(file, logPath); return stat(); },
    openSync(file, flags) { assert.equal(file, logPath); assert.equal(flags, 'r'); assert.equal(fdOpen, false); fdOpen = true; fdIno = ino; return 17; },
    fstatSync(fd) { assert.equal(fd, 17); assert.equal(fdOpen, true); return { ...stat(), ino: fdIno }; },
    closeSync(fd) { assert.equal(fd, 17); assert.equal(fdOpen, true); fdOpen = false; },
    writeFileSync(file, value) { assert.equal(file, '/sealed/fixture/sign-in-actor'); assert.equal(value, 'B'); },
    chmodSync(file, mode) { assert.equal(file, '/sealed/fixture/sign-in-actor'); assert.equal(mode, 0o600); },
  };
  const packagedModule = { test: { extend: config => config }, expect, waitForSignedIn: async () => {},
    API: 'http://127.0.0.1:4098', ENGINE: 'http://127.0.0.1:4097', PACKAGED_LOG_PATH: logPath };
  const modules = {
    'node:crypto': { createHash, randomUUID: forbidden }, 'node:child_process': { execFileSync: forbidden },
    'node:fs': fs, 'node:fs/promises': { mkdtemp: forbidden, rm: forbidden },
    'node:module': { createRequire: () => forbidden }, 'node:os': { homedir: forbidden },
    'node:path': { default: path }, 'node:url': { pathToFileURL },
    'node:timers/promises': { setTimeout: forbidden }, '@playwright/test': { expect },
    './packaged-app': packagedModule, '../packaged-app': packagedModule,
    '../../../../tools/testing/qualification_fixture.mjs': { readQualificationFixture: () => ({ manifest }) },
    '../../../../../tools/testing/qualification_fixture.mjs': { readQualificationFixture: () => ({ manifest }) },
  };
  const run = (code, filename, allowedModules = modules) => {
    const module = { exports: {} };
    const context = vm.createContext({ module, exports: module.exports, Buffer, URL, AbortSignal, console,
      process: { env: { RHYTHM_FEATURE_EXPECTED_REVISION: 'sealed-revision', RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '/sealed/manifest' } },
      fetch: async endpoint => {
        assert.ok(endpoint === 'http://127.0.0.1:4097/global/health' || endpoint === 'http://127.0.0.1:4098/opencode/health');
        return { ok: true, status: 200, json: async () => endpoint.endsWith('/global/health')
          ? { healthy: true, version: '0.0.0-rhythm-sealed-revision' } : { status: 'ready', bridgeLive: true } };
      },
      require(name) { assert.ok(Object.hasOwn(allowedModules, name), `Unexpected import ${name}`); return allowedModules[name]; },
    });
    vm.runInContext(code, context, { filename, timeout: 1000 });
    return module.exports;
  };
  // Keep the new real audit dependency sealed; no generic or filesystem-backed importer.
  modules['./helpers/cross-01-privacy'] = run(privacyCode, 'cross-01-privacy.ts', {
    'node:crypto': { createHash }, 'node:path': { default: path },
  });
  const feature = run(auditCode, 'feature-test.ts');
  modules['../feature-test'] = feature;
  const identity = run(switchCode, 'w4-identity-switch.ts');
  const audit = fn => feature.test.audit[0]({ page: old, packaged }, fn, { attach: async () => {} });
  return { ...state, feature, identity, packaged, old, guest, audit, fdClosed: () => !fdOpen };
}

test('actual identity switch admits only the pinned cancellation after old shell and guests close', async () => {
  // Regression caught: intentional pre-spawn cancellation made #209 fail after its isolation assertions passed.
  const harness = loadAudit({ signOutLog: 'unicode π before\n' + prepareStack + prepareStack });
  await harness.audit(() => harness.identity.switchIdentity(harness.packaged, 'B'));
  assert.equal(harness.fdClosed(), true);
  assert.ok(harness.events.indexOf('sign-out') < harness.events.indexOf('reconnect'));
});

test('disposed error without intentional sign-out still fails', async () => {
  const harness = loadAudit();
  await assert.rejects(harness.audit(async () => harness.append(prepareStack)), /unexpected app errors/);
});

test('the end checkpoint waits for delayed old-guest closure before reconnect', async () => {
  const harness = loadAudit({ guestOpen: true, closeGuestDuringPoll: true, signOutLog: '' });
  await harness.audit(() => harness.identity.switchIdentity(harness.packaged, 'B'));
  const closure = harness.events.indexOf('guest-close');
  const reconnect = harness.events.indexOf('reconnect');
  assert.ok(closure > harness.events.indexOf('sign-out'));
  assert.ok(harness.events.slice(closure + 1, reconnect).includes('log-read'));
  assert.ok(reconnect < harness.events.indexOf('sign-in'));
});

for (const [name, options, reason] of [
  ['old shell remains open', { shellOpen: true, signOutLog: '' }, /logout must destroy/],
  ['captured old guest remains open', { guestOpen: true, signOutLog: '' }, /Hermes guest/],
  ['no old guest was captured', { noGuests: true }, /unexpected app errors/],
  ['log inode changes during sign-out', { duringSignOut: state => state.rotate() }, /log|unexpected app errors/],
  ['log prefix is rewritten during sign-out', { duringSignOut: state => state.rewrite('changed\n' + prepareStack) }, /log|unexpected app errors/],
  ['log rotates after closure proof', { afterSignIn: state => state.rotate() }, /log|unexpected app errors/],
  ['log path rotates while final descriptor remains open', { rotateDuringFinalRead: true }, /log|unexpected app errors/],
  ['log prefix is rewritten after closure proof', { afterSignIn: state => state.rewrite('changed\n' + prepareStack) }, /log|unexpected app errors/],
  ['log truncates after closure proof', { afterSignIn: state => state.rewrite('short\n') }, /log|unexpected app errors/],
  ['new identity emits identical disposed error', { afterSignIn: state => state.append(prepareStack) }, /unexpected app errors/],
  ['reconnect emits identical disposed error', { onReconnect: state => state.append(prepareStack) }, /unexpected app errors/],
  ['connect throws the same message', { signOutLog: `${disposed}\n    at connect2 (${hostUrl}:29865:13)\n` }, /unexpected app errors/],
  ['different artifact has the same prepare frame', { signOutLog: prepareStack.replaceAll(hostUrl, 'file:///foreign/embedded-host.mjs') }, /unexpected app errors/],
  ['connection IPC has the same disposed message', { signOutLog: prepareStack.replace("'hermes:api'", "'hermes:connection'") }, /unexpected app errors/],
  ['stack crosses the end checkpoint', { signOutLog: prepareStack.split('\n').slice(0, 2).join('\n') + '\n', onReconnect: state => state.append(prepareStack.split('\n').slice(2).join('\n')) }, /unexpected app errors/],
  ['unrelated IPC error accompanies cancellation', { signOutLog: prepareStack + "Error occurred in handler for 'colony:action:run': Error: unexpected\n" }, /unexpected app errors/],
]) {
  test(name + ' cannot acquire a sign-out allowance', async () => {
    const harness = loadAudit(options);
    await assert.rejects(harness.audit(() => harness.identity.switchIdentity(harness.packaged, 'B')), reason);
    assert.equal(harness.fdClosed(), true);
    if (options.guestOpen || options.shellOpen) assert.ok(!harness.events.includes('sign-in'));
  });
}

test('identical error before the sign-out byte checkpoint remains visible', async () => {
  const harness = loadAudit();
  await assert.rejects(harness.audit(async () => {
    harness.append(prepareStack);
    await harness.identity.switchIdentity(harness.packaged, 'B');
  }), /unexpected app errors/);
});

test('sign-out allowance is reset between audit cases', async () => {
  const harness = loadAudit();
  await harness.audit(() => harness.identity.switchIdentity(harness.packaged, 'B'));
  await assert.rejects(harness.audit(async () => harness.append(prepareStack)), /unexpected app errors/);
});
