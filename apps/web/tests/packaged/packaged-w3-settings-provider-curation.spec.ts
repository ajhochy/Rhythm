import { ENGINE_PORT } from './packaged-app';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ENGINE, OwnedRecords, responseFor, assertResponse, localRows, waitForApiEngineReadiness,
  expectOwnedEngineRestart, type Row } from './feature-test';
import { listeningPid } from './packaged-app';
import { credentialWatcherArmed, providerState, waitForAuthBounce } from './helpers/session-transport-provider';
import { openFixtureDb } from './helpers/w2-sessions-fixture';
import { w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:agent-settings-provider-model-curation] a loopback provider connected through the Agent Settings custom-provider form: unreachable URL and rejected key fail visibly, a good Test enables Save, Save lands in the fixture engine config and auth, the model appears in curation and the session picker, and its visibility toggle persists @tier:no-model';

type GlobalConfig = { provider?: Record<string, { npm?: string; name?: string; options?: { baseURL?: string }; models?: Record<string, unknown> }>;
  disabled_providers?: string[] };

/** Loopback OpenAI-compatible model list: only `goodKey` may list models; every rejected bearer is recorded. */
async function loopbackModels(goodKey: string, modelId: string) {
  const rejected: string[] = [];
  const other: string[] = [];
  const server: Server = createServer((request, response) => {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') { response.writeHead(403).end(); return; }
    if (request.method !== 'GET' || request.url !== '/v1/models') { other.push(`${request.method} ${request.url}`); response.writeHead(404).end(); return; }
    const bearer = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
    if (bearer !== goodKey) { rejected.push(bearer); response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalid_api_key"}'); return; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', owned_by: 'smoke' }] }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  return { server, port: (server.address() as AddressInfo).port, rejected, other };
}

/** A loopback port that was just bound and released: nothing listens there. */
async function closedPort() {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

async function globalConfig(): Promise<GlobalConfig> {
  const response = await fetch(`${ENGINE}/global/config`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, 'engine global config readback').toBe(200);
  return await response.json() as GlobalConfig;
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: the custom-provider form may only register a loopback provider inside an explicit disposable qualification fixture'); });
} else {
  test(title, async ({ page }) => {
    // Bug caught: the form saves a provider whose Test never succeeded, hides a failed Test (unreachable URL,
    // rejected key) or shows it as success, a saved provider that never reaches the engine config/auth or is
    // written outside the fixture, the API key leaking into config/catalog/UI, a saved model missing from
    // curation or the session picker, or a curation toggle that does not persist.
    test.setTimeout(480_000);
    expect(process.env.RHYTHM_FEATURE_MODEL, 'the loopback provider case must not opt into a real model').not.toBe('1');
    const { manifest, api, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 8);
    const providerId = `smoke-w3cur-${nonce}`;
    const modelId = 'w3-curation-scripted';
    const key = `${providerId}/${modelId}`;
    const goodKey = `smoke-w3cur-good-${randomUUID()}`;
    const badKey = `smoke-w3cur-bad-${randomUUID()}`;
    const sessions = new OwnedRecords(page, 'sessions', 'w3-provider-curation');
    const loopback = await loopbackModels(goodKey, modelId);
    let saveAttempted = false;
    const errors: unknown[] = [];

    const panel = page.getByTestId('model-curation-panel');
    const field = (label: string) => panel.getByLabel(label, { exact: true });
    const status = panel.getByTestId('custom-provider-status');
    const openModels = async () => {
      await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=models');
      await expect(panel).toBeVisible({ timeout: 30_000 });
    };
    const fillForm = async (baseURL: string, apiKey: string) => {
      await field('Provider name').fill(`[smoke] w3 curation ${nonce}`);
      await field('Provider ID').fill(providerId);
      await field('Base URL').fill(baseURL);
      await field('API key (optional)').fill(apiKey);
    };
    const runTest = async (expected: number) => {
      const pending = responseFor(page, 'POST', '/opencode/providers/test');
      await panel.getByTestId('custom-provider-test').click();
      const response = await pending;
      await assertResponse(response, 'POST', '/opencode/providers/test', expected);
      return response;
    };
    const picker = async (row: Row, check: (option: ReturnType<Page['locator']>) => Promise<void>) => {
      await page.goto('rhythm://app/index.html#/agents');
      await page.getByTestId(`session-${row.id}`).click();
      await page.getByTestId('session-actions').click();
      await expect(page.getByTestId('chat-configuration-dialog')).toBeVisible();
      await check(page.getByTestId('composer-model').locator(`option[value="${key}"]`));
      await page.getByTestId('chat-configuration-dialog-close').click();
    };
    const stored = () => localRows('SELECT visible FROM agent_model_visibility WHERE provider=? AND model_id=?', providerId, modelId);
    const served = async () => (await api.json<Array<{ provider: string; modelId: string }>>('/agents/models/catalog'))
      .some(entry => entry.provider === providerId && entry.modelId === modelId);

    try {
      await sessions.open();
      // An ordinary no-turn session whose picker must offer the newly connected model.
      const row = await sessions.create(' picker');
      expect((await globalConfig()).provider?.[providerId], 'the nonce provider must not pre-exist').toBeUndefined();

      await openModels();
      await panel.getByTestId('custom-provider-disclosure').click();
      const save = panel.getByTestId('custom-provider-save');

      // 1. Unreachable loopback URL: a real API discovery failure, shown in the form; Save stays disabled.
      const deadPort = await closedPort();
      await fillForm(`http://127.0.0.1:${deadPort}/v1`, goodKey);
      const unreachable = await runTest(502);
      expect(await unreachable.json()).toMatchObject({ error: 'provider_unreachable' });
      await expect(status).toHaveText('Could not reach the provider. Check the Base URL and network connection.');
      await expect(status).toHaveAttribute('role', 'alert');
      await expect(save).toBeDisabled();

      // 2. Reachable endpoint, rejected key: the loopback really refuses this exact bearer.
      await fillForm(`http://127.0.0.1:${loopback.port}/v1`, badKey);
      const refused = await runTest(502);
      expect(refused.request().postDataJSON()).toEqual({ providerId, name: `[smoke] w3 curation ${nonce}`,
        baseURL: `http://127.0.0.1:${loopback.port}/v1`, apiKey: badKey });
      expect(await refused.json()).toMatchObject({ error: 'provider_auth_failed' });
      await expect(status).toHaveText('The provider rejected the API key. Check the key and try again.');
      await expect(save).toBeDisabled();
      expect(loopback.rejected, 'the rejected Test must have reached the loopback with the bad key').toEqual([badKey]);

      // 3. Good key: discovery succeeds and only now may Save be pressed.
      await field('API key (optional)').fill(goodKey);
      const good = await runTest(200);
      expect(await good.json()).toEqual({ ok: true, providerId, modelCount: 1, models: [{ id: modelId, name: modelId }] });
      await expect(status).toHaveText('Connected · 1 model found');
      await expect(save).toBeEnabled();
      expect((await globalConfig()).provider?.[providerId], 'Test must never write engine config').toBeUndefined();

      // 4. Save: the key write bounces the owned engine through the API's auth watcher.
      await credentialWatcherArmed();
      const enginePid = listeningPid(ENGINE_PORT);
      expect(enginePid).not.toBe('');
      expectOwnedEngineRestart();
      const saving = responseFor(page, 'PUT', '/opencode/providers');
      saveAttempted = true;
      await save.click();
      const saved = await saving;
      expect([200, 202], `PUT /opencode/providers -> ${saved.status()}`).toContain(saved.status());
      expect(saved.request().postDataJSON()).toEqual({ providerId, name: `[smoke] w3 curation ${nonce}`,
        baseURL: `http://127.0.0.1:${loopback.port}/v1`, apiKey: goodKey });
      expect(await saved.json()).toMatchObject({ ok: true, providerId, modelCount: 1 });
      await waitForAuthBounce(enginePid, 'custom provider save');
      await expect.poll(() => providerState(providerId, modelId), { timeout: 150_000, intervals: [500, 1_000],
        message: 'the restarted engine must load the form-saved provider' }).toBe(true);

      // The form reaches its final truthful state; a pending/refresh-error save is retried through its own control.
      await expect(async () => {
        const text = await status.textContent();
        if (text === 'Provider saved · 1 model available') return;
        const refresh = panel.getByTestId('custom-provider-refresh');
        if (await refresh.isEnabled().catch(() => false)) await refresh.click();
        throw new Error(`custom provider status is still "${text}"`);
      }).toPass({ timeout: 120_000, intervals: [2_000, 5_000] });
      for (const label of ['Provider name', 'Provider ID', 'Base URL', 'API key (optional)'])
        await expect(field(label), `${label} is cleared after save`).toHaveValue('');

      // 5. Fixture engine config and auth: the provider lands in the disposable fixture, the key only in auth.json.
      const config = await globalConfig();
      expect(config.provider?.[providerId]).toEqual({ npm: '@ai-sdk/openai-compatible', name: `[smoke] w3 curation ${nonce}`,
        options: { baseURL: `http://127.0.0.1:${loopback.port}/v1` }, models: { [modelId]: { name: modelId } } });
      expect(config.disabled_providers ?? []).not.toContain(providerId);
      expect(JSON.stringify(config), 'the API key must never be written into engine config').not.toContain(goodKey);
      const configFiles = [path.join(root, 'opencode-config', 'opencode.json'), path.join(root, 'xdg-config', 'opencode', 'opencode.json'),
        path.join(root, 'xdg-config', 'opencode', 'opencode.jsonc'), path.join(root, 'xdg-config', 'opencode', 'config.json')]
        .filter(file => existsSync(file) && readFileSync(file, 'utf8').includes(providerId));
      expect(configFiles, 'the provider save must persist in the fixture engine config').not.toEqual([]);
      for (const file of configFiles) expect(readFileSync(file, 'utf8'), `${file} must not hold the key`).not.toContain(goodKey);
      const auth = JSON.parse(readFileSync(path.join(root, 'xdg-data', 'opencode', 'auth.json'), 'utf8')) as Record<string, unknown>;
      expect(auth[providerId], 'the key must be stored in the fixture engine auth file').toMatchObject({ type: 'api', key: goodKey });

      // 6. Curation shows the provider connected with its visible model, across a reload, and never the key.
      const fullCatalog = await api.fetch('/agents/models/catalog/full');
      expect(fullCatalog.status).toBe(200);
      const fullText = await fullCatalog.text();
      expect(fullText, 'the catalog must not echo the API key').not.toContain(goodKey);
      expect((JSON.parse(fullText) as Array<Record<string, unknown>>).filter(entry => entry.provider === providerId && entry.modelId === modelId))
        .toEqual([expect.objectContaining({ authorized: true, visible: true })]);
      await openModels();
      await page.reload();
      const group = panel.getByTestId(`model-curation-group-${providerId}`);
      await expect(group).toContainText('Connected');
      const sw = group.getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch');
      await expect(sw).toHaveJSProperty('checked', true);
      await expect(sw).toBeEnabled();
      expect(await page.locator('body').innerText(), 'the API key must never be rendered').not.toContain(goodKey);

      // 7. The session picker offers the new model in the same app run.
      expect(await served()).toBe(true);
      await picker(row, async option => {
        await expect(option).toHaveCount(1);
        await expect(option).toContainText(`· ${providerId}`);
        await expect(option).toBeEnabled();
      });

      // 8. Hide and re-show through the per-model switch: persisted in SQLite, across reload, and in the picker.
      await openModels();
      const hideSwitch = panel.getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch');
      const hiding = responseFor(page, 'PATCH', '/agent-models/visibility');
      await hideSwitch.click();
      const hidden = await hiding;
      await assertResponse(hidden, 'PATCH', '/agent-models/visibility', 200);
      expect(hidden.request().postDataJSON()).toEqual({ updates: [{ provider: providerId, modelId, visible: false }] });
      expect(stored()).toEqual([{ visible: 0 }]);
      expect(await served(), 'a hidden model must leave the picker catalog').toBe(false);
      await page.reload();
      await expect(panel.getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch')).toHaveJSProperty('checked', false);
      await picker(row, async option => { await expect(option, 'a hidden, unselected model is not offered').toHaveCount(0); });

      await openModels();
      const showSwitch = panel.getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch');
      const showing = responseFor(page, 'PATCH', '/agent-models/visibility');
      await showSwitch.click();
      await assertResponse(await showing, 'PATCH', '/agent-models/visibility', 200);
      expect(stored()).toEqual([{ visible: 1 }]);
      await picker(row, async option => { await expect(option).toHaveCount(1); });
      expect(loopback.other, 'no chat request may reach the loopback in a no-turn case').toEqual([]);
    } catch (error) { errors.push(error); } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      try {
        expect(providerId).toMatch(/^smoke-w3cur-[a-f0-9]{8}$/);
        const db = openFixtureDb(manifest.dbPath);
        try { db.prepare('DELETE FROM agent_model_visibility WHERE provider=? AND model_id=?').run(providerId, modelId); } finally { db.close(); }
        expect(localRows('SELECT provider FROM agent_model_visibility WHERE provider=?', providerId)).toEqual([]);
      } catch (error) { errors.push(error); }
      // Same ownership-checked teardown as ScriptedSessionTransport.cleanup: the deep-merge config PATCH cannot
      // delete the entry, so disable exactly this nonce id, then remove its key (one more auth-watcher bounce).
      if (saveAttempted) try {
        expectOwnedEngineRestart();
        await waitForApiEngineReadiness(API, { timeoutMs: 120_000, requireBridge: true });
        const current = await globalConfig();
        if (current.provider?.[providerId]) {
          expect(current.provider[providerId].name, 'refuse to disable a provider without this nonce').toBe(`[smoke] w3 curation ${nonce}`);
          const patched = await fetch(`${ENGINE}/global/config`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
            signal: AbortSignal.timeout(20_000), body: JSON.stringify({ disabled_providers: [...new Set([...(current.disabled_providers ?? []), providerId])] }) });
          expect(patched.status, 'the loopback provider must be disabled').toBe(200);
          await expect.poll(() => providerState(providerId), { timeout: 60_000 }).toBe(false);
        }
        const auth = JSON.parse(readFileSync(path.join(root, 'xdg-data', 'opencode', 'auth.json'), 'utf8')) as Record<string, { key?: string }>;
        if (auth[providerId]) {
          expect(auth[providerId].key, 'refuse to remove a key this test did not write').toBe(goodKey);
          const pid = listeningPid(ENGINE_PORT);
          const removed = await fetch(`${ENGINE}/auth/${encodeURIComponent(providerId)}`, { method: 'DELETE', signal: AbortSignal.timeout(10_000) });
          expect(removed.status, 'the loopback provider key must be removed').toBe(200);
          await waitForAuthBounce(pid, 'custom provider key removal');
        }
        await expect.poll(() => providerState(providerId), { timeout: 150_000, intervals: [500, 1_000] }).toBe(false);
        await waitForApiEngineReadiness(API, { timeoutMs: 120_000, requireBridge: true });
      } catch (error) { errors.push(error); }
      loopback.server.closeAllConnections();
      await new Promise<void>(resolve => loopback.server.close(() => resolve()));
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'custom provider curation qualification failed');
  });
}
