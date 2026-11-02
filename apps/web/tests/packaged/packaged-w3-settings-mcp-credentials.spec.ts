import { API_PORT, ENGINE_PORT } from './packaged-app';
// Credentialed (OAuth bearer) external MCP servers and the owned-runtime lifecycle, against a fixture-owned
// loopback MCP server that refuses every request without a bearer it issued (helpers/w3-settings-mcp-oauth.ts).
// The packaged API, engine and Settings UI run their real credential paths; no third-party account is used.
import { lstatSync, readFileSync, realpathSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ENGINE, ObservedApi, responseFor, assertResponse, expectOwnedEngineRestart,
  waitForApiEngineReadiness } from './feature-test';
import { listeningPid } from './packaged-app';
import { w2AssertOwner, w2EngineJson, w2EnsureRhythmMcp, w2Fixture } from './helpers/w2-memory-shared';
import { OAuthMcpStub } from './helpers/w3-settings-mcp-oauth';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const oauthTitle = '[AI GAP:mcp-inspector-and-packaging] a credentialed remote MCP server added in Settings needs authorization, '
  + 'connects with its tools after OAuth (DCR + PKCE) consent, never echoes its secret, and Remove clears config and credential @tier:no-model';
const restartTitle = '[AI GAP:agent-settings-runtime-mcp-controls] an authenticated remote MCP entry survives a real owned-runtime restart: '
  + 'restored from opencode.json and mcp-auth.json, connected with its tools without new consent, and the inspector agrees @tier:no-model';

type Server = { name: string; status: string; tools: string[]; needsCredentials?: boolean; requiredEnv?: string[];
  transport?: unknown; environment?: Record<string, string> };
type AuthEntry = { serverUrl?: string; tokens?: { accessToken?: string; refreshToken?: string; expiresAt?: number } };
const labels: Record<string, string> = { connected: 'Connected', configured: 'Configured', needs_auth: 'Needs authorization', failed: 'Failed', disabled: 'Disabled',
  disconnected: 'Disconnected', needs_client_registration: 'Needs client registration' };

/** The engine's credential store the API writes (XDG_DATA_HOME = <fixture>/xdg-data in agent-server.mjs). */
function authFile(root: string) {
  const file = path.join(root, 'xdg-data', 'opencode', 'mcp-auth.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat) expect(stat.isFile() && !stat.isSymbolicLink() && realpathSync(file) === file, 'mcp-auth.json must be the fixture-owned file').toBe(true);
  return file;
}
function authEntries(root: string): Record<string, AuthEntry> {
  const file = authFile(root);
  try { return JSON.parse(readFileSync(file, 'utf8')) as Record<string, AuthEntry>; } catch { return {}; }
}

/** Durable server membership: <fixture>/opencode-config/opencode.json (RHYTHM_OPENCODE_CONFIG_PATH). */
function configEntry(root: string, name: string): unknown {
  const file = path.join(root, 'opencode-config', 'opencode.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  expect(stat.isFile() && !stat.isSymbolicLink() && realpathSync(file) === file, 'engine config must be the fixture-owned file').toBe(true);
  return (JSON.parse(readFileSync(file, 'utf8')) as { mcp?: Record<string, unknown> }).mcp?.[name];
}
function configText(root: string) {
  return readFileSync(path.join(root, 'opencode-config', 'opencode.json'), 'utf8');
}

async function engineStatus(name: string) {
  try { return (await w2EngineJson<Record<string, { status?: string }>>('/mcp'))[name]?.status ?? 'absent'; } catch { return 'unreachable'; }
}
async function engineTools(name: string) {
  return (await w2EngineJson<string[]>('/mcp/tools')).filter(id => id.startsWith(`${name}_`)).sort();
}

async function openMcpSettings(page: Page, api: ObservedApi, token: string, select?: string) {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
  const pending = responseFor(page, 'GET', '/opencode/mcp');
  await page.goto(`rhythm://app/index.html#/tools/agent-settings?settingsSection=mcp${select ? `&settingsItem=${encodeURIComponent(`mcp:${select}`)}` : ''}`);
  const observed = await pending;
  expect(observed.status()).toBe(200);
  expect(observed.request().headers().authorization).toBe(`Bearer ${token}`);
  await expect(page.getByTestId('settings-column-items')).toBeVisible();
  return api.json<Server[]>('/opencode/mcp');
}

async function expectInspector(page: Page, server: Server) {
  await page.getByTestId(`agent-settings-mcp-row-${server.name}`).click();
  const card = page.getByTestId(`agent-settings-mcp-${server.name}`);
  await expect(card).toBeVisible();
  await expect(page.getByTestId(`agent-settings-mcp-status-${server.name}`)).toHaveText(labels[server.status] ?? server.status);
  await expect(card).toContainText(`${server.tools.length} tools`);
  if (server.tools.length) await expect(page.getByTestId(`agent-settings-mcp-tools-${server.name}`).locator('li')).toHaveCount(server.tools.length);
}

/** The user's browser: open the consent URL, follow its redirect to the API's loopback callback. */
async function consent(stub: OAuthMcpStub, authorizationUrl: string) {
  const authorize = new URL(authorizationUrl);
  expect(`${authorize.origin}${authorize.pathname}`, 'consent must go to the server-advertised authorization endpoint').toBe(`${stub.origin}/authorize`);
  expect(stub.clients.has(authorize.searchParams.get('client_id') ?? ''), 'the client must come from dynamic registration with this server').toBe(true);
  expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/oauth\/callback$/);
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorize.searchParams.get('resource')).toBe(stub.url);
  const redirect = await fetch(authorizationUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  expect(redirect.status, stub.diagnostics()).toBe(302);
  const callback = redirect.headers.get('location')!;
  expect(callback.startsWith(authorize.searchParams.get('redirect_uri')!)).toBe(true);
  const landed = await fetch(callback, { signal: AbortSignal.timeout(30_000) });
  const html = await landed.text();
  expect(landed.status, `callback page: ${html.slice(0, 300)}`).toBe(200);
  expect(html).toContain('Authorization Succeeded');
}

/** Remove an owned leftover: config through the API, then only this nonce's credential entry. */
async function cleanupServer(api: ObservedApi, root: string, stub: OAuthMcpStub, name: string, errors: string[]) {
  try {
    expect(name).toMatch(/^w3oauth[a-f0-9]{8}$/);
    if (configEntry(root, name) !== undefined) {
      expect(configEntry(root, name), 'refuse to remove a foreign MCP entry').toEqual({ type: 'remote', url: stub.url });
      expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
    }
    const entries = authEntries(root);
    if (entries[name]) {
      expect(entries[name].serverUrl, 'refuse to drop a foreign credential entry').toBe(stub.url);
      delete entries[name];
      const file = authFile(root);
      const tmp = `${file}.w3-${stub.nonce}`;
      writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, file);
    }
  } catch (error) { errors.push(`mcp ${name}: ${String(error)}`); }
}

if (!manifestPath) {
  for (const title of [oauthTitle, restartTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(oauthTitle, async ({ page }) => {
    test.setTimeout(240_000);
    // Bug caught: a credentialed remote server added in Settings showing Connected (or Failed with no way forward)
    // before any credential exists; the OAuth flow registering no client, skipping PKCE, or writing tokens the engine
    // never reads (stays needs_auth); the bearer or refresh token echoed by GET /opencode/mcp, the UI or opencode.json;
    // or Remove leaving the credential on disk so a re-added server silently reconnects with the old grant.
    const { manifest, api, token, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const stub = new OAuthMcpStub();
    await stub.start();
    const name = `w3oauth${stub.nonce}`;
    const errors: string[] = [];
    try {
      await openMcpSettings(page, api, token);
      await page.getByTestId('agent-settings-mcp-add-item').click();
      await page.getByTestId('agent-settings-mcp-add-name').fill(name);
      await page.getByTestId('agent-settings-mcp-add-kind').selectOption('remote');
      await page.getByTestId('agent-settings-mcp-add-value').fill(stub.url);
      const add = responseFor(page, 'POST', '/opencode/mcp');
      await page.getByTestId('agent-settings-mcp-add').click();
      const added = await add;
      await assertResponse(added, 'POST', '/opencode/mcp', 200);
      expect(added.request().postDataJSON()).toEqual({ name, url: stub.url });
      expect(configEntry(root, name), 'add must persist exactly the remote URL').toEqual({ type: 'remote', url: stub.url });

      // Without a credential the server refuses every MCP request: the honest state is "needs authorization".
      await expect.poll(() => engineStatus(name), { timeout: 30_000, message: stub.diagnostics() }).toBe('needs_auth');
      expect(stub.unauthorized, 'the engine must actually have been refused').toBeGreaterThan(0);
      expect(stub.authorized, 'no MCP request may succeed before consent').toEqual([]);
      let servers = await openMcpSettings(page, api, token, name);
      let entry = servers.find(item => item.name === name)!;
      expect(entry).toMatchObject({ status: 'needs_auth', needsCredentials: true, requiredEnv: [], tools: [],
        transport: { kind: 'remote', host: new URL(stub.url).host } });
      await expectInspector(page, entry);
      await expect(page.getByTestId(`agent-settings-mcp-connect-${name}`)).toHaveCount(0);

      // Authenticate through the inspector: the API registers a client (DCR) and returns the PKCE consent URL.
      const start = responseFor(page, 'POST', `/opencode/mcp/${name}/oauth/start`);
      await page.getByTestId(`agent-settings-mcp-oauth-${name}`).click();
      const started = await start;
      await assertResponse(started, 'POST', `/opencode/mcp/${name}/oauth/start`, 200);
      const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      const link = page.getByTestId('agent-settings-mcp-authorization-link');
      await expect(link).toHaveAttribute('href', authorizationUrl);
      expect(stub.accessTokens.size, 'no token may exist before consent').toBe(0);
      await consent(stub, authorizationUrl);
      expect(stub.tokenRequests, 'exactly one PKCE code exchange').toEqual([{ grantType: 'authorization_code', ok: true }]);

      const status = responseFor(page, 'GET', `/opencode/mcp/${name}/oauth/status`);
      await page.getByTestId('agent-settings-mcp-oauth-status').click();
      const checked = await status;
      await assertResponse(checked, 'GET', `/opencode/mcp/${name}/oauth/status`, 200);
      expect(await checked.json()).toEqual({ status: 'connected' });
      await expect(page.getByRole('status').filter({ hasText: `${name} authorization status: connected.` })).toBeVisible();
      // Regression caught: the engine's own first connect parked a 5-minute pending OAuth transport, so the API's
      // post-consent reconnect answered "Authorization already pending" without contacting the server and the entry
      // stayed `failed` with valid tokens on disk (McpOAuthService now retires the engine flow first).
      await expect.poll(() => engineStatus(name), { timeout: 30_000, message: stub.diagnostics() }).toBe('connected');
      expect(await engineTools(name)).toEqual([`${name}_w3_echo`, `${name}_w3_probe`]);
      const used = stub.authorized.filter(item => item.method === 'tools/list');
      expect(used.length, 'the engine must list tools with the issued bearer').toBeGreaterThan(0);
      expect(used.every(item => stub.accessTokens.has(item.token))).toBe(true);

      servers = await openMcpSettings(page, api, token, name);
      entry = servers.find(item => item.name === name)!;
      expect(entry).toMatchObject({ status: 'connected', needsCredentials: false, tools: ['w3_echo', 'w3_probe'] });
      await expectInspector(page, entry);
      await page.reload();
      await expectInspector(page, (await api.json<Server[]>('/opencode/mcp')).find(item => item.name === name)!);

      // The secret lives only in the engine's credential store, never in the list, the UI or the server config.
      const listed = JSON.stringify(await api.json<Server[]>('/opencode/mcp'));
      const rendered = await page.content();
      const config = configText(root);
      for (const secret of stub.secrets()) {
        expect(listed.includes(secret), 'GET /opencode/mcp must never echo an MCP credential').toBe(false);
        expect(rendered.includes(secret), 'Settings must never render an MCP credential').toBe(false);
        expect(config.includes(secret), 'opencode.json must never hold an MCP credential').toBe(false);
      }
      const stored = authEntries(root)[name];
      expect(stored?.serverUrl).toBe(stub.url);
      expect(stub.accessTokens.has(stored?.tokens?.accessToken ?? ''), 'the credential store holds the issued bearer').toBe(true);

      // Remove through Settings clears the entry, the served tools and the stored credential.
      await page.getByTestId(`agent-settings-mcp-remove-${name}`).click();
      const removed = responseFor(page, 'DELETE', `/opencode/mcp/${name}`);
      await page.getByTestId('agent-settings-mcp-remove-confirm').click();
      await assertResponse(await removed, 'DELETE', `/opencode/mcp/${name}`, 204);
      await expect(page.getByTestId(`agent-settings-mcp-row-${name}`)).toHaveCount(0);
      expect((await api.json<Server[]>('/opencode/mcp')).some(item => item.name === name)).toBe(false);
      expect(configEntry(root, name), 'Remove must delete the durable config entry').toBeUndefined();
      expect(await engineStatus(name)).not.toBe('connected');
      expect(await engineTools(name), 'no removed tool stays served').toEqual([]);
      // Regression caught: Remove left the OAuth grant in mcp-auth.json, so re-adding the same URL reconnected
      // with the old credential without asking the user again.
      expect(authEntries(root)[name], 'Remove must clear the stored MCP credential').toBeUndefined();
    } finally {
      await cleanupServer(api, root, stub, name, errors);
      await stub.stop();
      expect(errors).toEqual([]);
    }
  });

  test(restartTitle, async ({ page }) => {
    test.setTimeout(420_000);
    // Bug caught: an MCP entry or its credential that lived only in the running engine's memory (lost on the next
    // restart), a restart that asks for consent again, an engine that comes back with the server but no tools, or an
    // inspector that disagrees with the API right after the runtime is replaced.
    const { manifest, api, token, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const stub = new OAuthMcpStub();
    await stub.start();
    const name = `w3oauth${stub.nonce}`;
    const errors: string[] = [];
    try {
      const add = await api.fetch('/opencode/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, url: stub.url }) });
      expect(add.status).toBe(200);
      await expect.poll(() => engineStatus(name), { timeout: 30_000, message: stub.diagnostics() }).toBe('needs_auth');
      const start = await api.fetch(`/opencode/mcp/${name}/oauth/start`, { method: 'POST' });
      expect(start.status).toBe(200);
      await consent(stub, (await start.json() as { authorizationUrl: string }).authorizationUrl);
      await expect.poll(() => engineStatus(name), { timeout: 30_000, message: stub.diagnostics() }).toBe('connected');
      const consents = stub.authorizeRequests.length;
      const exchanges = stub.tokenRequests.length;
      const tokensBefore = new Set(stub.accessTokens);
      const seen = stub.authorized.length;

      // A real owned-runtime restart through Settings → Runtime (API and engine processes replaced).
      expectOwnedEngineRestart();
      const apiPid = listeningPid(API_PORT);
      const enginePid = listeningPid(ENGINE_PORT);
      expect(apiPid, 'the owned API must be listening before restart').not.toBe('');
      await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=runtime');
      await page.getByRole('button', { name: 'Restart local runtime', exact: true }).click();
      await expect(page.getByText('Local runtime restarted.', { exact: true })).toBeVisible({ timeout: 180_000 });
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
      expect(listeningPid(API_PORT), 'the API process must actually have been replaced').not.toBe(apiPid);
      expect(listeningPid(ENGINE_PORT), 'the engine process must actually have been replaced').not.toBe(enginePid);
      expect(listeningPid(ENGINE_PORT)).not.toBe('');
      expect((await fetch(`${ENGINE}/global/health`, { signal: AbortSignal.timeout(20_000) })).status).toBe(200);

      // Restored from durable state, not from the previous process's memory.
      expect(configEntry(root, name)).toEqual({ type: 'remote', url: stub.url });
      expect(authEntries(root)[name]?.serverUrl).toBe(stub.url);
      // Contract: the engine acquires configured MCP transports lazily (building a directory's state never spawns
      // them; only a use or an explicit connect does), so the restored entry is `configured` — holding its grant,
      // not `needs_auth` — until first use. (The 41f36c9d1c run waited 90s for `connected`; the stub saw no request.)
      expect(await engineStatus(name)).toBe('configured');

      // The renderer re-registers the bundled server after the API restart.
      await w2EnsureRhythmMcp(page, token);
      let servers = await openMcpSettings(page, api, token, name);
      let entry = servers.find(item => item.name === name)!;
      expect(entry).toMatchObject({ status: 'configured', needsCredentials: false, tools: [] });
      await expectInspector(page, entry);
      // A restored grant offers Connect, not Authenticate; Connect reconnects on the stored grant.
      // Regression caught: connect asked the engine to START an OAuth flow first; with a stored grant that connected a
      // throwaway client and parked the engine's pending OAuth transport, so the real connect answered "Authorization
      // already pending" and the server stayed failed until the user consented again (connectMcp now skips it).
      await expect(page.getByTestId(`agent-settings-mcp-oauth-${name}`)).toHaveCount(0);
      const connect = responseFor(page, 'POST', `/opencode/mcp/${name}/connect`);
      await page.getByTestId(`agent-settings-mcp-connect-${name}`).click();
      const connected = await connect;
      await assertResponse(connected, 'POST', `/opencode/mcp/${name}/connect`, 200);
      expect(await connected.json(), stub.diagnostics()).toEqual({ ok: true, authorizationUrl: null });
      await expect.poll(() => engineStatus(name), { timeout: 30_000, message: stub.diagnostics() }).toBe('connected');
      await expect.poll(() => engineTools(name), { timeout: 30_000 }).toEqual([`${name}_w3_echo`, `${name}_w3_probe`]);
      const after = stub.authorized.slice(seen);
      expect(after.some(item => item.method === 'initialize'), 'the new engine must open its own MCP session').toBe(true);
      expect(after.every(item => tokensBefore.has(item.token)), 'the restored engine reuses the stored grant').toBe(true);
      expect(stub.authorizeRequests.length, 'a restart must not require new consent').toBe(consents);
      expect(stub.tokenRequests.length, 'a restart must not need a new code exchange').toBe(exchanges);

      // The inspector must agree with the API.
      await expect.poll(async () => (await api.json<Server[]>('/opencode/mcp')).find(item => item.name === name)?.tools ?? [],
        { timeout: 30_000 }).toEqual(['w3_echo', 'w3_probe']);
      servers = await openMcpSettings(page, api, token, name);
      entry = servers.find(item => item.name === name)!;
      expect(entry).toMatchObject({ status: 'connected', needsCredentials: false, tools: ['w3_echo', 'w3_probe'] });
      await expectInspector(page, entry);
      const rhythm = servers.find(item => item.name === 'rhythm');
      expect(rhythm).toMatchObject({ status: 'connected' });
      await expectInspector(page, rhythm!);

      await page.getByTestId(`agent-settings-mcp-row-${name}`).click();
      await page.getByTestId(`agent-settings-mcp-remove-${name}`).click();
      const removed = responseFor(page, 'DELETE', `/opencode/mcp/${name}`);
      await page.getByTestId('agent-settings-mcp-remove-confirm').click();
      await assertResponse(await removed, 'DELETE', `/opencode/mcp/${name}`, 204);
      expect(configEntry(root, name)).toBeUndefined();
      expect(await engineTools(name)).toEqual([]);
    } finally {
      await cleanupServer(api, root, stub, name, errors);
      await stub.stop();
      expect(errors).toEqual([]);
    }
  });
}
