import { API_PORT, ENGINE_PORT } from './packaged-app';
// Grid routing policy: malformed input and a real owned-runtime restart against the fixture's router-grid.json.
// The file is fixture-owned; each case restores its exact original bytes (or absence).
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { API, ENGINE, expect, expectOwnedEngineRestart, ObservedApi, reloadJsonFor, responseFor, test, waitForApiEngineReadiness } from './feature-test';
import { listeningPid } from './packaged-app';
import { requireDisposableFixture } from './helpers/w2-sessions-fixture';

type GridView = { source: 'file' | 'defaults' | 'defaults_after_invalid_file'; invalidReason: string | null;
  reserve_pct: number; coding_t1_prefer_astra: boolean; routing: Record<string, unknown>; classifier: Record<string, unknown> };

function ownedGridFile() {
  const manifest = requireDisposableFixture();
  // A model loan pins router-grid.json by SHA-256 (qualification-model-loan.mjs); never edit a loaned fixture.
  expect(manifest.syntheticActor?.modelLoan, 'UNVERIFIED: Grid policy edits need a no-model fixture without a model loan').toBeUndefined();
  const file = path.join(manifest.fixtureRoot, 'router-grid.json');
  const original = existsSync(file) ? readFileSync(file) : null;
  const bytes = () => existsSync(file) ? readFileSync(file) : null;
  const restore = () => {
    if (original === null) { if (existsSync(file)) unlinkSync(file); } else writeFileSync(file, original, { mode: 0o600 });
    expect(bytes()?.toString('utf8') ?? null, 'router-grid.json must return to its exact original bytes').toBe(original?.toString('utf8') ?? null);
  };
  return { file, original, bytes, restore };
}

async function openRouting(page: Page, group: 'router-group-grid-accounts' | 'router-group-grid-engine'): Promise<{ api: ObservedApi; view: GridView }> {
  await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=model-routing');
  // Bind to the reloaded document's own request: a goto-time GET's body is gone after the reload.
  const { response, body: view } = await reloadJsonFor<GridView>(page, '/agent-decisions/grid');
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).origin).toBe(API);
  await page.getByTestId(group).click();
  return { api: ObservedApi.from(response), view };
}

async function put(api: ObservedApi, body: string) {
  const response = await api.fetch('/agent-decisions/grid', { method: 'PUT', headers: { 'content-type': 'application/json' }, body });
  return { status: response.status, body: await response.json() as { error?: string; message?: string } };
}

test('[AI GAP:router-grid-policy] malformed Grid saves are rejected without touching router-grid.json; missing and unreadable files read as defaults @tier:no-model', async ({ page }) => {
  // Regression caught: a malformed UI/API save that is persisted (or half-written) silently changes what every routed
  // turn loads, and an unreadable file clobbered by a settings save destroys the user's only copy of their policy.
  test.setTimeout(150_000);
  const grid = ownedGridFile();
  try {
    const { api, view } = await openRouting(page, 'router-group-grid-accounts');
    const before = grid.bytes();
    expect(view.invalidReason).toBeNull();

    // UI: an out-of-range reserve is sent, rejected with a visible reason, and nothing is written.
    const panel = page.getByTestId('grid-accounts-panel');
    const rejected = responseFor(page, 'PUT', '/agent-decisions/grid');
    await page.getByTestId('grid-reserve').fill('150');
    await page.getByTestId('grid-reserve').blur();
    const rejectedResponse = await rejected;
    expect(rejectedResponse.request().postDataJSON()).toEqual({ reserve_pct: 150 });
    expect(rejectedResponse.status()).toBe(400);
    expect(await rejectedResponse.json()).toMatchObject({ error: 'invalid_router_grid_config' });
    await expect(panel.getByRole('alert')).toContainText('Rejected: every tier needs valid candidates');
    expect(grid.bytes(), 'a rejected UI save must not write router-grid.json').toEqual(before);

    // API: each malformed shape is a 400 with a fixed code, and the policy file stays byte-identical.
    // Candidate cases change exactly one field of the current, otherwise valid coding policy.
    const coding = view.routing.coding as Record<string, Array<{ model: string; effort: string; cost_per_task: number }>>;
    const routine = coding['4'];
    expect(routine.length, 'the current coding policy must have a routine candidate to mutate').toBeGreaterThan(0);
    const withRoutine = (patch: Record<string, unknown>) => JSON.stringify({ routing: { coding: { ...coding, 4: [{ ...routine[0], ...patch }, ...routine.slice(1)] } } });
    const malformed: Array<[string, string, string]> = [
      ['non-editable key', JSON.stringify({ free_mode: {} }), 'invalid_body'],
      ['array body', '[]', 'invalid_body'],
      ['routing not an object', JSON.stringify({ routing: 'SAME_AS:coding' }), 'invalid_body'],
      ['unknown candidate model', withRoutine({ model: 'openai/not-a-model' }), 'invalid_router_grid_config'],
      ['unsupported effort', withRoutine({ effort: 'turbo' }), 'invalid_router_grid_config'],
      ['negative cost', withRoutine({ cost_per_task: -1 }), 'invalid_router_grid_config'],
      ['unordered thresholds', JSON.stringify({ classifier: { tier_thresholds: [2, 1, 0] } }), 'invalid_router_grid_config'],
      ['alias cycle', JSON.stringify({ routing: { coding: 'SAME_AS:design', design: 'SAME_AS:coding' } }), 'invalid_router_grid_config'],
      ['prototype key', '{"routing":{"__proto__":{"polluted":true}}}', 'invalid_router_grid_config'],
    ];
    for (const [label, body, code] of malformed) {
      const result = await put(api, body);
      expect(result.status, label).toBe(400);
      expect(result.body.error, label).toBe(code);
      expect(grid.bytes(), `${label} must not write router-grid.json`).toEqual(before);
    }
    const policy = (value: GridView) => ({ source: value.source, invalidReason: value.invalidReason, reserve_pct: value.reserve_pct,
      coding_t1_prefer_astra: value.coding_t1_prefer_astra, routing: value.routing, classifier: value.classifier });
    expect(policy(await api.json<GridView>('/agent-decisions/grid')), 'rejected saves must leave the served policy unchanged').toEqual(policy(view));
    // A valid control save of the same shape proves the cases above failed on their one malformed field.
    expect((await put(api, withRoutine({}))).status).toBe(200);
    grid.restore();

    // Missing file: the router reads built-in defaults and says so, with no invalid notice.
    if (existsSync(grid.file)) unlinkSync(grid.file);
    const missing = await openRouting(page, 'router-group-grid-engine');
    expect(missing.view).toMatchObject({ source: 'defaults', invalidReason: null });
    await expect(page.getByTestId('grid-policy-invalid')).toHaveCount(0);

    // Unreadable file: defaults are used and shown as such; a UI save is refused and the bytes survive.
    const unreadable = '{ "routing": not json\n';
    writeFileSync(grid.file, unreadable, { mode: 0o600 });
    const invalid = await openRouting(page, 'router-group-grid-accounts');
    expect(invalid.view).toMatchObject({ source: 'defaults_after_invalid_file', invalidReason: 'router_grid_config_unavailable_or_invalid' });
    await expect(page.getByTestId('grid-policy-invalid')).toContainText('router-grid.json is invalid (router_grid_config_unavailable_or_invalid)');
    const refused = responseFor(page, 'PUT', '/agent-decisions/grid');
    await page.getByTestId('grid-prefer-astra').click();
    const refusedResponse = await refused;
    expect(refusedResponse.status()).toBe(400);
    expect(await refusedResponse.json()).toMatchObject({ error: 'router_grid_config_unreadable' });
    await expect(page.getByTestId('grid-accounts-panel').getByRole('alert')).toContainText('router-grid.json is not valid JSON');
    expect(readFileSync(grid.file, 'utf8'), 'an unreadable policy file must never be clobbered by a settings save').toBe(unreadable);
  } finally {
    grid.restore();
  }
});

test('[AI GAP:router-grid-policy] a saved Grid edit survives a real owned-runtime restart and reloads from router-grid.json @tier:no-model', async ({ page }) => {
  // Regression caught: an edit that only lived in the running API's cache (not the file every routed turn loads)
  // reverts silently on the next app or runtime restart.
  test.setTimeout(330_000);
  const grid = ownedGridFile();
  try {
    const { view } = await openRouting(page, 'router-group-grid-accounts');
    expect(view.source).not.toBe('defaults_after_invalid_file');
    const target = !view.coding_t1_prefer_astra;
    const saved = responseFor(page, 'PUT', '/agent-decisions/grid');
    await page.getByTestId('grid-prefer-astra').click();
    const savedResponse = await saved;
    expect(savedResponse.request().postDataJSON()).toEqual({ coding_t1_prefer_astra: target });
    expect(savedResponse.status()).toBe(200);
    expect(await savedResponse.json()).toMatchObject({ source: 'file', coding_t1_prefer_astra: target });
    expect(JSON.parse(readFileSync(grid.file, 'utf8')).coding_t1_prefer_astra, 'the edit must be in the file the Grid engine loads').toBe(target);

    // Deliberate owned-runtime restart: permits only the API's transient bridge-reattach lines.
    expectOwnedEngineRestart();
    const apiPid = listeningPid(API_PORT);
    const enginePid = listeningPid(ENGINE_PORT);
    expect(apiPid, 'the owned API must be listening before restart').not.toBe('');
    await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=runtime');
    await page.getByRole('button', { name: 'Restart local runtime', exact: true }).click();
    await expect(page.getByText('Local runtime restarted.', { exact: true })).toBeVisible({ timeout: 180_000 });
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    expect(listeningPid(API_PORT), 'the API process must actually have been replaced').not.toBe(apiPid);
    expect(listeningPid(API_PORT)).not.toBe('');
    expect(listeningPid(ENGINE_PORT), 'the engine process must actually have been replaced').not.toBe(enginePid);
    const health = await fetch(`${ENGINE}/global/health`, { signal: AbortSignal.timeout(20_000) });
    expect(health.status).toBe(200);

    const after = await openRouting(page, 'router-group-grid-accounts');
    expect(after.view).toMatchObject({ source: 'file', invalidReason: null, coding_t1_prefer_astra: target });
    await expect(page.getByTestId('grid-prefer-astra')).toBeChecked({ checked: target });
    await page.reload();
    await page.getByTestId('router-group-grid-accounts').click();
    await expect(page.getByTestId('grid-prefer-astra')).toBeChecked({ checked: target });
  } finally {
    grid.restore();
  }
});
