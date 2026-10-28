import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ObservedApi, responseFor, assertResponse, reloadJsonFor, localRows } from './feature-test';
import { W2Profiles, w2AssertOwner, w2EngineJson, w2EnsureRhythmMcp, w2Fixture, w2SettingsGroup, w2SettingsList,
  type W2Json } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const readbackTitle = '[AI GAP:agent-settings-runtime-mcp-controls] MCP inspector agrees with the authoritative GET after auth-restore ensure, across a reload @tier:no-model';
const lifecycleTitle = '[AI GAP:agent-settings-runtime-mcp-controls] a disposable bundled-server MCP entry disconnects, reconnects, joins a two-server profile scope and is removed through Settings @tier:no-model';
const failedTitle = '[AI GAP:agent-settings-runtime-mcp-controls] a failing UI-added MCP entry stays visibly failed after Reconnect and is removed @tier:no-model';
const retryTitle = '[AI GAP:agent-settings-runtime-mcp-controls] an MCP list load failure stays section-local and Retry recovers from the real API @tier:no-model';
const credentialTitle = '[AI GAP:agent-settings-runtime-mcp-controls] credential/OAuth MCP controls and owned-runtime restart @tier:no-model';

const labels: Record<string, string> = { connected: 'Connected', needs_auth: 'Needs authorization', failed: 'Failed', disabled: 'Disabled',
  disconnected: 'Disconnected', needs_client_registration: 'Needs client registration' };
type Server = { name: string; status: string; tools: string[]; error?: string };

// Credentialed/OAuth servers need a real third-party account; restart/lifecycle would act on
// the adopted packaged runtime the brief forbids terminating.
unverified(credentialTitle, () => {
  throw new Error('UNVERIFIED: credential and OAuth MCP controls need a real third-party account, and runtime restart would '
    + 'terminate the adopted packaged runtime; neither is safe or available in the disposable fixture');
});

/**
 * Most likely cause of the earlier 120 s timeout (packaged-ai-settings.spec.ts:8, never reproduced
 * here): it awaited the CDP body of the first renderer-issued GET /opencode/mcp, which AgentSettings
 * aborts through mcpController on unmount/remount; a body cancelled after headers can leave
 * response.json() pending over connectOverCDP. It also compared before auth-restore ensure. Here the
 * renderer request only proves origin/auth/status after ensure; the comparison body is the API's.
 */
async function openMcpSettings(page: Page, api: ObservedApi, token: string, select?: string) {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
  const pending = responseFor(page, 'GET', '/opencode/mcp');
  await page.goto(`rhythm://app/index.html#/tools/agent-settings?settingsSection=mcp${select ? `&settingsItem=${encodeURIComponent(`mcp:${select}`)}` : ''}`);
  const observed = await pending;
  expect(observed.status()).toBe(200);
  expect(new URL(observed.url()).origin).toBe(API);
  expect(observed.request().headers().authorization).toBe(`Bearer ${token}`);
  const servers = await api.json<Server[]>('/opencode/mcp');
  await expect(page.getByTestId('settings-column-items')).toBeVisible();
  return servers;
}

async function expectInspector(page: Page, server: Server) {
  await page.getByTestId(`agent-settings-mcp-row-${server.name}`).click();
  const card = page.getByTestId(`agent-settings-mcp-${server.name}`);
  await expect(card).toBeVisible();
  await expect(page.getByTestId(`agent-settings-mcp-status-${server.name}`)).toHaveText(labels[server.status] ?? server.status);
  await expect(card).toContainText(`${server.tools.length} tools`);
  if (server.tools.length) await expect(page.getByTestId(`agent-settings-mcp-tools-${server.name}`).locator('li')).toHaveCount(server.tools.length);
}

/**
 * Durable membership: the engine config file the fixture points the API at
 * (agent-server.mjs: RHYTHM_OPENCODE_CONFIG_PATH = <fixture>/opencode-config/opencode.json).
 */
function persisted(root: string, name: string) {
  const file = path.join(root, 'opencode-config', 'opencode.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  expect(stat.isFile() && !stat.isSymbolicLink() && realpathSync(file) === file, 'engine config must be the fixture-owned file').toBe(true);
  return Object.hasOwn((JSON.parse(readFileSync(file, 'utf8')) as { mcp?: Record<string, unknown> }).mcp ?? {}, name);
}

/** The running engine keeps reporting a removed server from memory until restart (#723); it must not be connected. */
async function engineStatus(name: string) {
  return (await w2EngineJson<Record<string, { status?: string }>>('/mcp'))[name]?.status ?? 'absent';
}

if (!manifestPath) {
  for (const title of [readbackTitle, lifecycleTitle, failedTitle, retryTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(readbackTitle, async ({ page }) => {
    // Bug caught: a connected server rendered with 0/stale tools or a status that disagrees with
    // the real API right after auth restoration (the cold "0 tools" recon in packaged-ai-mcp-stdio).
    const { manifest, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const engineTools = await w2EngineJson<string[]>('/mcp/tools');
    for (let pass = 0; pass < 2; pass++) {
      const servers = await openMcpSettings(page, api, token);
      const rhythm = servers.find(item => item.name === 'rhythm');
      expect(rhythm).toMatchObject({ status: 'connected' });
      expect(rhythm!.tools.length).toBeGreaterThan(0);
      expect(engineTools.filter(id => id.startsWith('rhythm_')).length, 'API and engine catalogs agree').toBe(rhythm!.tools.length);
      for (const server of servers) await expect(page.getByTestId(`agent-settings-mcp-row-${server.name}`)).toHaveCount(1);
      await expectInspector(page, rhythm!);
      if (pass === 0) await page.reload();
    }
  });

  test(lifecycleTitle, async ({ page, packaged }) => {
    test.setTimeout(180_000);
    // Bug caught: Disconnect/Connect report success while the engine state disagrees, a second
    // server's tools cannot be scoped separately in a profile, or Remove leaves a live entry.
    const { manifest, api, token, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const node = path.join(packaged.appPath, 'Contents/Resources/node/bin/node');
    const mcp = path.join(packaged.appPath, 'Contents/Resources/mcp_server/dist/index.js');
    expect(statSync(node).isFile() && statSync(mcp).isFile()).toBe(true);
    expect(/\s/.test(node + mcp), 'the API splits local commands on whitespace').toBe(false);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 8);
    const name = `w2live${nonce}`;
    const profiles = new W2Profiles(api, `[smoke] w2 mcp matrix ${nonce} `);
    const errors: string[] = [];
    let added = false;
    try {
      const baseline = (await api.json<Server[]>('/opencode/mcp')).find(item => item.name === 'rhythm')!;
      expect(baseline.status).toBe('connected');
      const add = await api.fetch('/opencode/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, command: `${node} ${mcp}`,
          environment: { RHYTHM_API_TOKEN: token, RHYTHM_API_URL: API, RHYTHM_AGENT_URL: API } }) });
      added = add.status === 200;
      expect(add.status).toBe(200);
      expect(persisted(root, name), 'add must persist the entry').toBe(true);
      await expect.poll(() => engineStatus(name), { timeout: 30_000 }).toBe('connected');
      await expect.poll(async () => (await w2EngineJson<string[]>('/mcp/tools')).filter(id => id.startsWith(`${name}_`)).length,
        { timeout: 30_000 }).toBe(baseline.tools.length);

      let servers = await openMcpSettings(page, api, token, name);
      const live = servers.find(item => item.name === name)!;
      expect(live).toMatchObject({ status: 'connected' });
      expect(live.tools.length).toBe(baseline.tools.length);
      await expectInspector(page, live);

      const disconnect = responseFor(page, 'POST', `/opencode/mcp/${name}/disconnect`);
      await page.getByTestId(`agent-settings-mcp-disconnect-${name}`).click();
      await assertResponse(await disconnect, 'POST', `/opencode/mcp/${name}/disconnect`, 200);
      await expect(page.getByRole('status').filter({ hasText: `${name} disconnected.` })).toBeVisible();
      const offline = (await api.json<Server[]>('/opencode/mcp')).find(item => item.name === name)!;
      expect(offline.status).not.toBe('connected');
      expect(await engineStatus(name)).toBe(offline.status);
      await expect(page.getByTestId(`agent-settings-mcp-status-${name}`)).toHaveText(labels[offline.status] ?? offline.status);
      expect((await api.json<Server[]>('/opencode/mcp')).find(item => item.name === 'rhythm')?.status, 'no collateral disconnect').toBe('connected');

      const connect = responseFor(page, 'POST', `/opencode/mcp/${name}/connect`);
      await page.getByTestId(`agent-settings-mcp-connect-${name}`).click();
      const connected = await connect;
      await assertResponse(connected, 'POST', `/opencode/mcp/${name}/connect`, 200);
      expect(await connected.json()).toMatchObject({ ok: true, authorizationUrl: null });
      await expect(page.getByRole('status').filter({ hasText: `${name} connected.` })).toBeVisible();
      expect(await engineStatus(name)).toBe('connected');
      servers = await api.json<Server[]>('/opencode/mcp');
      await expect(page.getByTestId(`agent-settings-mcp-status-${name}`)).toHaveText('Connected');
      await expect(page.getByTestId(`agent-settings-mcp-${name}`)).toContainText(`${servers.find(item => item.name === name)!.tools.length} tools`);

      // Broader server matrix: one profile scopes a different tool on each of the two servers.
      const profile = await profiles.create('matrix', { allowedMcpsJson: JSON.stringify({ rhythm: ['rhythm_ping'] }), allowedSkillsJson: '[]' });
      await page.goto('rhythm://app/index.html#/profiles');
      await expect(page.getByTestId('profile-create')).toBeVisible();
      const { response } = await reloadJsonFor<W2Json[]>(page, '/agent-configs');
      await assertResponse(response, 'GET', '/agent-configs', 200);
      await page.getByTestId(`profile-${profile.id}`).click();
      await w2SettingsGroup(page, 'MCPs');
      await expect(page.getByTestId('profile-mcp-mode-selected')).toBeChecked();
      await w2SettingsList(page);
      await page.getByTestId('profile-mcp-filter').fill('rhythm_list_tasks');
      const catalog = page.getByTestId('profile-capability-catalog');
      await expect(catalog.getByTestId('mcp-rhythm-rhythm_list_tasks')).not.toBeChecked();
      await catalog.getByTestId(`mcp-${name}-rhythm_list_tasks`).check();
      const patch = responseFor(page, 'PATCH', `/agent-configs/${encodeURIComponent(profile.id)}`);
      await page.getByTestId('profile-save').click();
      await assertResponse(await patch, 'PATCH', `/agent-configs/${encodeURIComponent(profile.id)}`, 200);
      const expected = { rhythm: ['rhythm_ping'], [name]: ['rhythm_list_tasks'] };
      const saved = await api.json<W2Json>(`/agent-configs/${encodeURIComponent(profile.id)}`);
      expect(JSON.parse(String(saved.allowedMcpsJson))).toEqual(expected);
      expect(JSON.parse(String(localRows('SELECT allowed_mcps_json FROM agent_configs WHERE id=?', profile.id)[0].allowed_mcps_json))).toEqual(expected);

      await openMcpSettings(page, api, token, name);
      await page.getByTestId(`agent-settings-mcp-row-${name}`).click();
      await page.getByTestId(`agent-settings-mcp-remove-${name}`).click();
      const removed = responseFor(page, 'DELETE', `/opencode/mcp/${name}`);
      await page.getByTestId('agent-settings-mcp-remove-confirm').click();
      await assertResponse(await removed, 'DELETE', `/opencode/mcp/${name}`, 204);
      added = false;
      await expect(page.getByTestId(`agent-settings-mcp-row-${name}`)).toHaveCount(0);
      expect((await api.json<Server[]>('/opencode/mcp')).some(item => item.name === name)).toBe(false);
      expect(persisted(root, name), 'Remove must delete the durable config entry').toBe(false);
      expect(await engineStatus(name)).not.toBe('connected');
      expect((await w2EngineJson<string[]>('/mcp/tools')).some(id => id.startsWith(`${name}_`)), 'no removed tool stays served').toBe(false);
      const rhythm = (await api.json<Server[]>('/opencode/mcp')).find(item => item.name === 'rhythm');
      expect(rhythm).toMatchObject({ status: 'connected' });
      expect(rhythm!.tools.length).toBe(baseline.tools.length);
    } finally {
      if (added || persisted(root, name)) try {
        expect(name).toMatch(/^w2live[a-f0-9]{8}$/);
        expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(`mcp: ${String(error)}`); }
      await profiles.cleanup(errors);
      expect(errors).toEqual([]);
    }
  });

  test(failedTitle, async ({ page, packaged }) => {
    test.setTimeout(150_000);
    // Bug caught: Reconnect on a failed server announces "<name> connected." (runMcpAction ignores
    // ok:false) or hides the failure, and a failed entry cannot be removed.
    const { manifest, api, token, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const node = path.join(packaged.appPath, 'Contents/Resources/node/bin/node');
    const mcp = path.join(packaged.appPath, 'Contents/Resources/mcp_server/dist/index.js');
    expect(/\s/.test(node + mcp)).toBe(false);
    const name = `w2fail${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const errors: string[] = [];
    let added = false;
    try {
      await openMcpSettings(page, api, token);
      await page.getByTestId('agent-settings-mcp-add-item').click();
      await page.getByTestId('agent-settings-mcp-add-name').fill(name);
      await page.getByTestId('agent-settings-mcp-add-kind').selectOption('local');
      // The bundled server without RHYTHM_API_TOKEN exits at startup: a harmless, deterministic failure.
      await page.getByTestId('agent-settings-mcp-add-value').fill(`${node} ${mcp}`);
      const add = responseFor(page, 'POST', '/opencode/mcp');
      await page.getByTestId('agent-settings-mcp-add').click();
      const addResponse = await add;
      added = addResponse.status() === 200;
      await assertResponse(addResponse, 'POST', '/opencode/mcp', 200);
      expect(addResponse.request().postDataJSON()).toEqual({ name, command: `${node} ${mcp}` });
      await expect.poll(() => engineStatus(name), { timeout: 30_000 }).toBe('failed');

      await openMcpSettings(page, api, token, name);
      const failed = (await api.json<Server[]>('/opencode/mcp')).find(item => item.name === name)!;
      expect(failed.status).toBe('failed');
      await expectInspector(page, failed);
      const reconnect = page.getByTestId(`agent-settings-mcp-connect-${name}`);
      await expect(reconnect).toHaveText('Reconnect');
      const connect = responseFor(page, 'POST', `/opencode/mcp/${name}/connect`);
      await reconnect.click();
      const result = await connect;
      const acknowledgement = result.status() === 200 ? await result.json() as { ok: boolean } : null;
      // User-visible truth first: an ok:false reply reports the failure as is; an ok:true reply makes the UI re-read
      // status and report "(failed)". Either way the alert names the server and never claims success.
      await expect(page.getByRole('alert').filter({ hasText: `${name} did not connect` })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: `${name} connected.` }), 'a failed Reconnect must not announce success').toHaveCount(0);
      expect(await engineStatus(name)).toBe('failed');
      await expect(page.getByTestId(`agent-settings-mcp-status-${name}`)).toHaveText('Failed');
      expect((await api.json<Server[]>('/opencode/mcp')).find(item => item.name === 'rhythm')?.status).toBe('connected');

      await page.getByTestId(`agent-settings-mcp-remove-${name}`).click();
      const removed = responseFor(page, 'DELETE', `/opencode/mcp/${name}`);
      await page.getByTestId('agent-settings-mcp-remove-confirm').click();
      await assertResponse(await removed, 'DELETE', `/opencode/mcp/${name}`, 204);
      added = false;
      await expect(page.getByTestId(`agent-settings-mcp-row-${name}`)).toHaveCount(0);
      expect(persisted(root, name), 'Remove must delete the durable config entry').toBe(false);
      expect(await engineStatus(name)).not.toBe('connected');

      // API contract, asserted last so the UI evidence above is always collected. Defect seen in
      // packaged a0fe4c64b3: POST /connect answered {ok:true} for this server while GET still said
      // failed (opencode_client_service.connectMcp trusts the engine's boolean acknowledgement).
      if (acknowledgement) expect(acknowledgement.ok, 'POST /connect must not acknowledge a server that stays failed').toBe(false);
      else expect(result.status(), 'a failed reconnect is a reported error, never a success').toBe(502);
    } finally {
      if (added || persisted(root, name)) try {
        expect(name).toMatch(/^w2fail[a-f0-9]{8}$/);
        expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(`mcp: ${String(error)}`); }
      expect(errors).toEqual([]);
    }
  });

  test(retryTitle, async ({ page }) => {
    // Bug caught: one failed section read blanks the whole Settings view or Retry never re-reads.
    // The single failure is injected at the network layer; the recovery read is the real API.
    const { manifest, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
    const mcpList = (url: URL) => url.origin === API && url.pathname === '/opencode/mcp';
    await page.route(mcpList, async route => {
      if (route.request().method() === 'GET') await route.abort('failed');
      else await route.fallback();
    }, { times: 1 });
    const providers = responseFor(page, 'GET', '/opencode/auth');
    await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=mcp');
    expect((await providers).status(), 'a sibling section still loads from the real API').toBe(200);
    const retry = page.getByRole('button', { name: 'Retry MCP servers' });
    await expect(retry).toBeVisible();
    await expect(page.getByTestId('settings-column-items')).toBeVisible();
    await page.unroute(mcpList);
    const recovered = responseFor(page, 'GET', '/opencode/mcp');
    await retry.click();
    expect((await recovered).status()).toBe(200);
    await expect(page.getByTestId('agent-settings-mcp-status')).toHaveText('mcp loaded');
    await expect(retry).toHaveCount(0);
    const servers = await api.json<Server[]>('/opencode/mcp');
    for (const server of servers) await expect(page.getByTestId(`agent-settings-mcp-row-${server.name}`)).toHaveCount(1);
    await expectInspector(page, servers.find(item => item.name === 'rhythm')!);
  });
}
