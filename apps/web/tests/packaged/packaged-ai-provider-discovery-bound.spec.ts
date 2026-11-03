// Dedicated no-model regression through the real packaged API and engine.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ENGINE, API_PORT, ENGINE_PORT, expectOwnedEngineRestart } from './feature-test';
import { listeningPid } from './packaged-app';
import { w2Fixture, w2AssertOwner } from './helpers/w2-memory-shared';
import { providerDiscoveryGate } from './helpers/provider-discovery-gate';

const title = '[P0] provider discovery: a held real engine catalog returns authenticated static fallback within its deadline and recovers without a process restart @tier:no-model';
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
type Identity = { healthy: true; pid: number; bootId: string; version: string };
type Catalog = { providers: Array<{ id: string; models: Record<string, unknown> }> };

if (!manifestPath) unverified(title, () => { throw new Error('UNVERIFIED: exact disposable no-loan qualification fixture required'); });
else test(title, async function boundedProviderDiscovery({ page }) {
  // Regression caught: buildStatic retries a stalled real /config/providers read through
  // unbounded listAuthedProviders, so connected-provider and router-settings requests never settle.
  test.setTimeout(360_000);
  const { manifest, root, api } = w2Fixture(manifestPath);
  expect(manifest.syntheticActor.modelLoan, 'real model loans are forbidden in this case').toBeUndefined();
  expect(process.env.RHYTHM_FEATURE_MODEL).not.toBe('1');
  expect(manifest.sandboxPorts).toEqual({ api: 4098, engine: 4097, gateway: 4099, relay: 4100 });
  await w2AssertOwner(api, manifest);
  await page.goto('rhythm://app/index.html#/tasks'); // no model picker polling or prompt actions
  for (const name of ['anthropic-accounts.json', 'openai-accounts.json'])
    expect(existsSync(path.join(root, name)), 'no account store may be present in this fresh no-model fixture').toBe(false);
  const baselineAuth = await api.json<{ ready: boolean; providers: string[] }>('/opencode/auth');
  expect(baselineAuth).toEqual({ ready: true, providers: [] });

  const engine = async <T>(route: string, init: RequestInit = {}, timeout = 10_000): Promise<T> => {
    const response = await fetch(`${ENGINE}${route}`, { ...init, headers: { 'content-type': 'application/json', ...init.headers }, signal: AbortSignal.timeout(timeout) });
    expect(response.status, `engine ${init.method ?? 'GET'} ${route}`).toBe(200);
    return await response.json() as T;
  };
  const apiCall = async <T>(route: string, init: RequestInit = {}): Promise<T> => {
    const response = await api.fetch(route, init);
    expect(response.status, `API ${init.method ?? 'GET'} ${route}`).toBe(200);
    return await response.json() as T;
  };
  const paths = await engine<{ config: string }>('/path');
  expect(paths.config).toBe(path.join(root, 'xdg-config', 'opencode'));
  const gate = providerDiscoveryGate(root);
  gate.requireExistingDependencies();
  const originalGlobal = await engine<Record<string, any>>('/global/config');
  const originalSettings = await api.json<Record<string, any>>('/agent-decisions/config');
  const errors: unknown[] = [];
  let authAttempted = false, configAttempted = false, settingsAttempted = false;
  let held: Promise<Catalog> | undefined;
  let heldSettled = false;
  let identity: Identity | undefined;
  const apiPid = listeningPid(API_PORT);
  const stableIdentity = async () => {
    let last = '', since = 0, result: Identity | undefined;
    await expect.poll(async () => {
      expect(listeningPid(API_PORT), 'credential reload must keep the API process').toBe(apiPid);
      try {
        result = await engine<Identity>('/global/health');
      } catch (error) {
        // The owned credential watcher closes the old engine before opening its
        // replacement. A refused socket is not a stable identity observation.
        if (!(error instanceof TypeError && error.message === 'fetch failed'
          && (error.cause as { code?: string } | undefined)?.code === 'ECONNREFUSED')) throw error;
        last = ''; since = 0;
        return false;
      }
      const key = `${result.pid}:${result.bootId}`;
      if (key !== last) { last = key; since = Date.now(); }
      const runtime = await api.json<{ engine: { pid: number; bootId: string; status: string; bridgeLive: boolean } }>('/opencode/runtime');
      return runtime.engine.status === 'ready' && runtime.engine.bridgeLive && runtime.engine.pid === result.pid
        && runtime.engine.bootId === result.bootId && Date.now() - since >= 15_000;
    }, { timeout: 150_000, intervals: [500], message: 'the synthetic auth write must settle before the fault is armed' }).toBe(true);
    return result!;
  };
  const unchangedRuntime = async () => {
    expect(await engine<Identity>('/global/health')).toEqual(identity);
    expect(listeningPid(ENGINE_PORT)).toBe(String(identity!.pid));
    expect(listeningPid(API_PORT)).toBe(apiPid);
    const runtime = await api.json<{ engine: { pid: number; bootId: string; status: string; bridgeLive: boolean }; api: { port: number }; remoteOverride: unknown }>('/opencode/runtime');
    expect(runtime).toMatchObject({ engine: { pid: identity!.pid, bootId: identity!.bootId, status: 'ready', bridgeLive: true }, api: { port: 4098 }, remoteOverride: null });
    expect((await api.fetch('/health')).status).toBe(200);
  };
  try {
    // No credential read/restore: the complete auth ID baseline was empty, and account stores absent.
    // This deliberately invalid invented key is never submitted to a provider or printed.
    expectOwnedEngineRestart(); // normal credential watcher may bounce during setup and final key removal
    authAttempted = true;
    expect(await apiCall('/opencode/auth/anthropic', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'synthetic-provider-bound-never-send' }) })).toMatchObject({ success: true });
    identity = await stableIdentity();
    expect((await api.json<{ providers: string[] }>('/opencode/auth')).providers).toEqual(['anthropic']);
    gate.assertUnchanged();
    // An ordinary settings no-op establishes canonical saved bytes. The second identical no-op
    // below invalidates the real catalog cache, so no cached live response can satisfy fallback.
    settingsAttempted = true;
    await apiCall('/agent-decisions/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
    gate.admitWrite('settings');
    const priorPlugins = Array.isArray(originalGlobal.plugin) ? originalGlobal.plugin : [];
    configAttempted = true;
    const expectedGlobal = { ...originalGlobal, plugin: [...priorPlugins, gate.pluginUrl] };
    const patched = await engine<Record<string, any>>('/global/config', { method: 'PATCH', body: JSON.stringify({ plugin: expectedGlobal.plugin }) });
    expect(patched.plugin).toEqual([...priorPlugins, gate.pluginUrl]);
    expect(isDeepStrictEqual(patched, expectedGlobal), 'only the owned plugin entry may change global configuration').toBe(true);
    gate.admitWrite('global', expectedGlobal);
    // PATCH forks disposal asynchronously; join normal instance teardown before the held read.
    expect(await engine('/global/dispose', { method: 'POST' }, 20_000)).toBe(true);
    // A local plugin auth loader (normal fork extension API) blocks actual Provider.state.
    // It neither blocks plugin initialization nor calls the supplied auth lookup function.
    held = engine<Catalog>('/config/providers', {}, 30_000).finally(() => { heldSettled = true; });
    void held.catch(() => {});
    await expect.poll(() => gate.receipt().filter(row => row.state === 'entered' && row.pid === identity!.pid).length,
      { timeout: 10_000, message: 'the real engine must positively enter the owned loader before timing fallback' }).toBeGreaterThan(0);
    expect(heldSettled, 'the real engine catalog read must still be blocked').toBe(false);
    await unchangedRuntime();

    let started = performance.now();
    const auth = await api.json<{ ready: boolean; providers: string[] }>('/opencode/auth');
    const authMs = performance.now() - started;
    expect(auth).toEqual({ ready: true, providers: ['anthropic'] });
    expect(authMs, 'existing 2500ms snapshot deadline plus bounded local HTTP scheduling').toBeLessThan(4_000);
    expect(heldSettled, 'fallback must arrive before the underlying engine loader is released').toBe(false);
    gate.assertUnchanged();
    started = performance.now();
    const fallback = await apiCall<Record<string, any>>('/agent-decisions/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
    const catalogMs = performance.now() - started;
    gate.admitWrite('settings');
    expect(catalogMs, 'two existing 2500ms reads plus bounded local HTTP scheduling').toBeLessThan(6_500);
    expect(fallback.catalog.source).toBe('static');
    expect(fallback.catalog.models.length).toBeGreaterThan(0);
    expect([...new Set(fallback.catalog.models.map((row: any) => row.providerID))]).toEqual(['anthropic']);
    expect(fallback.catalog.models.every((row: any) => typeof row.modelID === 'string' && row.modelID.length > 0 && row.enabled)).toBe(true);
    expect(heldSettled).toBe(false);
    expect(gate.receipt().every(row => row.state === 'entered' && row.pid === identity!.pid)).toBe(true);
    await unchangedRuntime();

    gate.release();
    const recoveredEngine = await held;
    expect(recoveredEngine.providers.map(row => row.id)).toContain('anthropic');
    expect(gate.receipt().some(row => row.state === 'released')).toBe(true);
    expect(gate.receipt().some(row => row.state === 'self-released')).toBe(false);
    const recovered = await apiCall<Record<string, any>>('/agent-decisions/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
    gate.admitWrite('settings');
    expect(recovered.catalog.source).toBe('live');
    expect(recovered.catalog.models.some((row: any) => row.providerID === 'anthropic' && row.enabled)).toBe(true);
    await unchangedRuntime();
  } catch (error) { errors.push(error); }
  finally {
    // First release the owned gate synchronously even after a request timeout. The plugin also
    // self-releases after20s; that safeguard cannot satisfy any success assertion above.
    try { gate.release(); } catch (error) { errors.push(error); }
    if (held) try { await held; } catch (error) { errors.push(error); }
    try {
      // API writes that failed after mutation have uncertain custody; do not bless their bytes.
      // restore() validates the complete admitted set before writing any original bytes.
      gate.restore();
      if (configAttempted) {
        await engine('/config/reload', { method: 'POST' }, 20_000);
        await engine('/global/dispose', { method: 'POST' }, 20_000);
        const restored = await engine<Record<string, any>>('/global/config');
        expect(isDeepStrictEqual(restored, originalGlobal), 'exact original global configuration must be restored').toBe(true);
      }
    } catch (error) { errors.push(error); }
    if (authAttempted) try {
      // Only the one credential absent at admission was authored by this case.
      await stableIdentity();
      expect(await engine('/auth/anthropic', { method: 'DELETE' })).toBe(true);
      await stableIdentity();
      expect(await api.json('/opencode/auth')).toEqual({ ready: true, providers: [] });
    } catch (error) { errors.push(error); }
    if (settingsAttempted) try {
      const restored = await api.json<Record<string, any>>('/agent-decisions/config');
      for (const key of ['backend', 'remoteDataConsent', 'features', 'routing', 'tierOverrides', 'excludedModels'])
        expect(isDeepStrictEqual(restored[key], originalSettings[key]), `original ${key} settings must survive the case`).toBe(true);
    } catch (error) { errors.push(error); }
    try {
      const finalHealth = await api.fetch('/opencode/health');
      expect(finalHealth.status).toBe(200);
      expect(await finalHealth.json()).toMatchObject({ status: 'ready', bridgeLive: true });
    } catch (error) { errors.push(error); }
    // Gate/plugin/receipt files stay in the whole retained fixture. No recursive removal.
  }
  if (errors.length) throw new AggregateError(errors, 'Provider discovery behavioral regression failed; fixture retained');
});
