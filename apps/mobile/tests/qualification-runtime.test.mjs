import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

// Public compiler from this package; runtime imports remain closed VM seams.
const require = createRequire(import.meta.url);
const ts = require('typescript');
const runtimeSource = readFileSync(new URL('../lib/runtime/mobile-runtime.e2e.ts', import.meta.url), 'utf8');
const metroSource = readFileSync(new URL('../metro.config.js', import.meta.url), 'utf8');
const compiled = ts.transpileModule(runtimeSource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const ORIGIN = 'http://127.0.0.1:43817';
const REV = 'a'.repeat(40);
const DEVICE_KEY = 'rhythm.paired.device';
const ACCOUNT_KEY = 'rhythm.session';
const descriptor = () => ({ schemaVersion: 1, sourceRevision: REV,
  fixtureId: 'b'.repeat(32), userId: 41, hostId: 'synthetic-host-one',
  deviceToken: 'c'.repeat(43), gatewayBaseUrl: `${ORIGIN}/relay` });

function loadQualificationRuntime({ bridge = descriptor(), environment = {}, serverUrl = ORIGIN,
  browser = true, browserOrigin = ORIGIN, liveBridge } = {}) {
  const forbidden = [];
  const storeOptions = [];
  // These are inert constructor seams. This packet tests runtime wiring, not
  // PairedHostStore/SDK behavior, network responses, rendering or credentials.
  class PairedHostStore { constructor(options) { this.options = options; storeOptions.push(options); } }
  class RhythmToolsService { constructor(options) { this.options = options; } }
  const imports = {
    'expo-constants': { __esModule: true, default: { expoConfig: { extra: { e2eServerUrl: serverUrl } } } },
    '@/lib/auth/rhythm-session-store': { RHYTHM_SESSION_SECURE_KEY: ACCOUNT_KEY },
    '@/lib/pairing/paired-host-store': { PairedHostStore, PAIRED_DEVICE_SECURE_KEY: DEVICE_KEY },
    '@/providers/services/rhythm-tools-service': { RhythmToolsService },
  };
  const exports = {};
  const context = vm.createContext({ exports, module: { exports }, URL, Map,
    process: { env: Object.freeze({ EXPO_APP_VARIANT: 'development', EXPO_PUBLIC_E2E_MODE: '1',
      EXPO_PUBLIC_E2E_QUALIFICATION: '1', EXPO_PUBLIC_QUALIFICATION_REVISION: REV, ...environment }) },
    ...(browser ? { window: { location: { origin: browserOrigin } } } : {}),
    __RHYTHM_QUALIFICATION_BRIDGE__: bridge, __RHYTHM_LIVE_M1_BRIDGE__: liveBridge,
    require(name) {
      if (!Object.hasOwn(imports, name)) { forbidden.push('import'); throw Error('Forbidden import'); }
      return imports[name];
    },
    fetch: async () => { forbidden.push('fetch'); throw Error('Forbidden fetch'); },
    console: Object.fromEntries(['log', 'error', 'warn', 'info', 'debug'].map(key => [key, () => {
      forbidden.push('console'); throw Error('Forbidden console');
    }])),
  });
  let error;
  try { new vm.Script(compiled, { filename: 'qualification-runtime-source' }).runInContext(context, { timeout: 1000 }); }
  catch (caught) { error = caught; }
  return { runtime: exports.mobileRuntimeVariant, error, forbidden, storeOptions };
}

function ready(options) {
  const loaded = loadQualificationRuntime(options);
  assert.equal(loaded.forbidden.length, 0, 'No host boundary is entered while loading');
  assert.equal(Boolean(loaded.error), false, 'The source module loads at its existing entry point');
  assert.equal(Boolean(loaded.runtime), true, 'Existing runtime export is present');
  return loaded;
}

function rejectBridge(bridge, options = {}) {
  const loaded = loadQualificationRuntime({ bridge, ...options });
  assert.equal(loaded.forbidden.length, 0, 'Malformed admission refuses before any host boundary');
  assert.equal(Boolean(loaded.error), true, 'Qualification admission must reject this descriptor');
  assert.equal(loaded.storeOptions.length, 0, 'Refusal precedes constructing a paired store');
}

function loadMetro(environment) {
  const forbidden = [];
  const module = { exports: {} };
  let error;
  try {
    new vm.Script(metroSource, { filename: 'qualification-metro-source' }).runInNewContext({
      module, __dirname: '/synthetic-mobile-source', process: { env: Object.freeze(environment) },
      require(name) {
        if (name === 'node:path') return path;
        if (name === 'expo/metro-config') return { getDefaultConfig: () => ({ resolver: {} }) };
        forbidden.push('import'); throw Error('Forbidden import');
      },
    }, { timeout: 1000 });
  } catch (caught) { error = caught; }
  assert.equal(forbidden.length, 0, 'Metro uses only inert reviewed dependencies');
  return { value: module.exports, error };
}

test('M01 qualification uses the freshly admitted owner instead of a fake account', () => {
  const { runtime } = ready();
  assert.equal(runtime.accountUser?.id, 41);
});
test('M02 qualification paired requests resolve only to the owned same-origin relay', () => {
  const { runtime } = ready();
  const store = runtime.createPairedHostStore();
  assert.equal(store.options.resolveGatewayUrl('https://synthetic-host.ts.net'), `${ORIGIN}/relay`);
});
test('M03 the disposable device credential comes only from the admitted descriptor', async () => {
  const { runtime } = ready();
  const store = runtime.createPairedHostStore();
  assert.equal((await store.options.getCredential(DEVICE_KEY)) === descriptor().deviceToken, true, 'Exact synthetic credential, never rendered');
});
test('M04 qualification credential updates stay in memory without fake controls or native stores', async () => {
  const loaded = ready();
  const store = loaded.runtime.createPairedHostStore();
  let error;
  try {
    await store.options.setCredential(DEVICE_KEY, 'd'.repeat(43));
    assert.equal((await store.options.getCredential(DEVICE_KEY)) === 'd'.repeat(43), true);
    await store.options.deleteCredential(DEVICE_KEY);
    assert.equal(await store.options.getCredential(DEVICE_KEY), null);
  } catch (caught) { error = caught; }
  assert.equal(loaded.forbidden.length, 0, 'No fake control fetch or native credential operation');
  assert.equal(Boolean(error), false, 'In-memory write and clear complete');
});
test('M05 qualification supplies no fabricated cloud session credential', async () => {
  const { runtime } = ready();
  assert.equal(await runtime.createPairedHostStore().options.getCredential(ACCOUNT_KEY), null);
});
test('M06 activity retains the actual paired client rather than fake connected transport', () => {
  const { runtime } = ready();
  // AppActivityProvider picks pairedHost.client first; null means no fake
  // e2eTransport can force availability=connected before real pairing.
  assert.equal(runtime.createActivityTransport(), null);
});
test('M07 out-of-scope tools refuse without contacting fake or cloud support services', async () => {
  const loaded = ready();
  const service = loaded.runtime.createRhythmToolsService();
  assert.equal(Boolean(service?.options), true, 'An explicit unavailable tool transport prevents cloud fallback');
  let refused = 0;
  for (const transport of [service.options.cloud, service.options.paired]) {
    try { await transport.request('/tasks', { method: 'GET' }); }
    catch { refused++; }
  }
  assert.equal(loaded.forbidden.length, 0, 'Refusal happens before fetch');
  assert.equal(refused, 2);
});
test('M08 qualification cache scopes do not mix separate owned fixtures', () => {
  const first = ready().runtime;
  const second = ready({ bridge: { ...descriptor(), fixtureId: 'e'.repeat(32) } }).runtime;
  assert.equal(typeof first.cacheScope === 'string' && first.cacheScope.length > 0, true);
  assert.notEqual(first.cacheScope, second.cacheScope);
});
test('M09 qualification cannot simulate fake pairing QR payloads', () => {
  const { runtime } = ready();
  assert.equal(runtime.simulatedPairingPayload(false), null);
  assert.equal(runtime.simulatedPairingPayload(true), null);
  assert.equal(runtime.simulatedPairingTestId, null);
});
test('M10 qualification refuses an absent browser descriptor', () => rejectBridge(null));
test('M11 qualification refuses a mismatched build revision', () => rejectBridge({ ...descriptor(), sourceRevision: 'f'.repeat(40) }));
test('M12 qualification refuses another origin even when it is loopback', () => {
  for (const gatewayBaseUrl of ['http://127.0.0.1:4096/relay', 'http://localhost:43817/relay',
    'https://example.invalid/relay', `${ORIGIN}/relay?target=x`, `${ORIGIN}/relay#x`, `${ORIGIN}/other`]) {
    rejectBridge({ ...descriptor(), gatewayBaseUrl });
  }
});
test('M13 qualification refuses a malformed device credential', () => {
  for (const deviceToken of ['short', 'x'.repeat(129), 'x'.repeat(42) + '\n', null]) rejectBridge({ ...descriptor(), deviceToken });
});
test('M14 qualification refuses unknown descriptor fields', () => {
  rejectBridge({ ...descriptor(), alternateEndpoint: 'http://127.0.0.1:4096' });
  rejectBridge({ ...descriptor(), schemaVersion: 2 });
  rejectBridge({ ...descriptor(), fixtureId: '' });
  rejectBridge({ ...descriptor(), hostId: '' });
});
test('M15 qualification refuses an invalid owner identity', () => {
  for (const userId of [0, -1, 1.5, '41', Number.MAX_SAFE_INTEGER + 1]) rejectBridge({ ...descriptor(), userId });
});
test('M16 qualification refuses an absent compiled revision pin', () => rejectBridge(descriptor(), { environment: { EXPO_PUBLIC_QUALIFICATION_REVISION: '' } }));
test('M17 ordinary fake E2E behavior remains separate and unchanged', () => {
  const { runtime } = ready({ environment: { EXPO_PUBLIC_E2E_QUALIFICATION: '0' } });
  assert.equal(runtime.accountUser.id, 7);
  assert.equal(runtime.simulatedPairingTestId, 'pair-simulate-qr');
  assert.equal(runtime.cacheScope, 'e2e-user');
});
test('M18 the historical explicit M1 gateway remains fixed at 4099', () => {
  const { runtime } = ready({ environment: { EXPO_PUBLIC_E2E_QUALIFICATION: '0', EXPO_PUBLIC_E2E_LIVE_M1: '1' },
    liveBridge: { userId: 43, deviceToken: 'g'.repeat(43), gatewayBaseUrl: 'http://127.0.0.1:4099' } });
  assert.equal(runtime.accountUser.id, 43);
  assert.equal(runtime.createPairedHostStore().options.resolveGatewayUrl('https://synthetic-host.ts.net'), 'http://127.0.0.1:4099');
});
test('M19 production Metro still refuses the E2E alias', () => {
  assert.equal(Boolean(loadMetro({ EXPO_APP_VARIANT: 'production', EXPO_PUBLIC_E2E_MODE: '1' }).error), true);
});
test('M20 ordinary development Metro still resolves its existing runtime', () => {
  const loaded = loadMetro({ EXPO_APP_VARIANT: 'development' });
  assert.equal(Boolean(loaded.error), false);
  const result = loaded.value.resolver.resolveRequest({ resolveRequest: (_context, name) => name }, '@rhythm/mobile-runtime', 'web');
  assert.equal(result, '/synthetic-mobile-source/lib/runtime/mobile-runtime.development.ts');
});
test('M21 qualification Metro refuses production even without the E2E flag', () => {
  assert.equal(Boolean(loadMetro({ EXPO_APP_VARIANT: 'production', EXPO_PUBLIC_E2E_QUALIFICATION: '1' }).error), true);
});
test('M22 qualification Metro requires the explicit E2E alias in development', () => {
  assert.equal(Boolean(loadMetro({ EXPO_APP_VARIANT: 'development', EXPO_PUBLIC_E2E_QUALIFICATION: '1' }).error), true);
});
test('M23 server rendering carries no fake owner or injected credential', async () => {
  const { runtime } = ready({ browser: false });
  assert.equal(runtime.accountUser, null);
  const store = runtime.createPairedHostStore();
  assert.equal(await store.options.getCredential(DEVICE_KEY), null);
  assert.equal(runtime.simulatedPairingPayload(false), null);
});
test('M24 refused admission never renders credential or descriptor content in its error', () => {
  const privateCanary = 'SYNTHETIC_PRIVATE_CANARY';
  const loaded = loadQualificationRuntime({ bridge: { ...descriptor(), deviceToken: privateCanary } });
  assert.equal(loaded.forbidden.length, 0);
  assert.equal(Boolean(loaded.error), true, 'Invalid descriptor is refused');
  assert.equal(String(loaded.error?.message ?? '').includes(privateCanary), false, 'Only static safe failure text');
});
test('M25 qualification refuses a cloud base different from its owned browser origin', () => {
  for (const serverUrl of ['https://example.invalid', 'http://127.0.0.1:4096',
    `${ORIGIN}/other`, `${ORIGIN}?target=x`, `${ORIGIN}#x`]) {
    rejectBridge(descriptor(), { serverUrl });
  }
});
test('M26 same-origin equality alone cannot admit a foreign or default live origin', () => {
  for (const browserOrigin of ['https://example.invalid', 'http://localhost:43817',
    'http://127.0.0.1:4001', 'http://127.0.0.1:4002', 'http://127.0.0.1:4096']) {
    rejectBridge({ ...descriptor(), gatewayBaseUrl: `${browserOrigin}/relay` },
      { browserOrigin, serverUrl: browserOrigin });
  }
});
test('M27 qualification refuses simultaneous historical live-M1 selection', () => {
  rejectBridge(descriptor(), { environment: { EXPO_PUBLIC_E2E_LIVE_M1: '1' },
    liveBridge: { userId: 43, deviceToken: 'g'.repeat(43), gatewayBaseUrl: 'http://127.0.0.1:4099' } });
});

test('M28 static and initial browser account renders agree in web qualification', () => {
  const { createElement } = require('react');
  const { renderToString } = require('react-dom/server');
  const provider = readFileSync(new URL('../providers/rhythm-account-provider.tsx', import.meta.url), 'utf8');
  const compiledProvider = ts.transpileModule(provider, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } }).outputText;

  const firstRender = (runtime, platform = 'web') => {
    const exports = {};
    const imports = {
      react: require('react'),
      'react/jsx-runtime': require('react/jsx-runtime'),
      'react-native': { Platform: { OS: platform } },
      '@rhythm/mobile-runtime': { mobileRuntimeVariant: runtime },
      '@/lib/auth/hosted-mobile-oauth': {},
      '@/lib/auth/rhythm-session-store': { RhythmSessionStore: class {} },
      '@/lib/transport/rhythm-cloud-client': { RhythmCloudClient: class {} },
      'expo-secure-store': { getItemAsync() { throw Error('First render must not read secure storage'); } },
    };
    const context = vm.createContext({ exports, module: { exports },
      process: { env: { EXPO_PUBLIC_RHYTHM_CLOUD_URL: ORIGIN } },
      require(name) {
        assert.ok(Object.hasOwn(imports, name), 'Only reviewed first-render dependencies');
        return imports[name];
      },
    });
    new vm.Script(compiledProvider, { filename: 'rhythm-account-provider.tsx' }).runInContext(context, { timeout: 1000 });
    const { RhythmAccountProvider, useRhythmAccount } = exports;
    function AccountState() {
      const { state, isRestoring, user } = useRhythmAccount();
      return createElement('output', null, isRestoring ? 'restoring' : state + ' ' + (user?.id ?? 'anonymous'));
    }
    return renderToString(createElement(RhythmAccountProvider, null, createElement(AccountState)));
  };

  const server = firstRender(ready({ browser: false }).runtime);
  const browser = ready().runtime;
  // Regression: the browser had an admitted owner while static rendering
  // had none, so the index initially rendered a different account branch.
  assert.equal(firstRender(browser), server);
  assert.equal(server, '<output>restoring</output>');
  assert.equal(firstRender(browser, 'ios'), '<output>signedIn 41</output>');
  assert.equal(firstRender({ enabled: false, accountUser: null }), '<output>restoring</output>');
});
