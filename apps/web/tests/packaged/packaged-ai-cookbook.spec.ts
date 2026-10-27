import { randomUUID } from 'node:crypto';
import type { Request, Route } from '@playwright/test';
import { test as base, expect, ObservedApi, localRows, responseFor, expectedRevision, type Row } from './feature-test';
import { aiSurfaces, openAiSurface } from './ai-surfaces';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const cookbookSurface = aiSurfaces.find(s => s.slug === 'cookbook')!;
const isRunRequest = (request: Request, recipeId?: string) => request.method() === 'POST'
  && new RegExp(`^/agent-cookbook/${recipeId ?? '[^/]+'}/run$`).test(new URL(request.url()).pathname);

/** Delete only recipes with this exact nonce title, re-reading each through the API and the fixture DB first. */
async function removeOwnedRecipes(api: ObservedApi, title: string) {
  for (const row of (await api.json<Row[]>('/agent-cookbook')).filter(row => row.title === title)) {
    const detail = await api.json<Row>(`/agent-cookbook/${row.id}`);
    expect(detail.title, 'refuse to delete a foreign recipe').toBe(title);
    expect(localRows('SELECT title FROM agent_cookbook WHERE id=?', row.id)).toEqual([{ title }]);
    expect((await api.fetch(`/agent-cookbook/${row.id}`, { method: 'DELETE' })).status).toBe(204);
    expect(localRows('SELECT id FROM agent_cookbook WHERE id=?', row.id)).toEqual([]);
  }
  expect((await api.json<Row[]>('/agent-cookbook')).filter(row => row.title === title)).toEqual([]);
}

async function createRecipe(api: ObservedApi, input: Record<string, unknown>) {
  const response = await api.fetch('/agent-cookbook', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  expect(response.status).toBe(201);
  return await response.json() as Row & { stepsJson: string; boundConfigId: string | null; ownerUserId: number | null };
}

// Only this nonce's recipe may be created/deleted; no-model cases never let a Run reach the server.
const test = base.extend<{ cookbookFixture: { title: string; api: ObservedApi } }>({
  cookbookFixture: async ({ page }, use) => {
    const title = `[smoke] cookbook ${randomUUID().slice(0, 8)}`;
    const response = await openAiSurface(page, cookbookSurface);
    expect(response.status()).toBe(200);
    const api = ObservedApi.from(response);
    try { await use({ title, api }); }
    finally {
      await page.goto('rhythm://app/index.html#/tools/agent-tools');
      await removeOwnedRecipes(api, title);
    }
  },
});

test('[AI cookbook] creates real inert recipe with ordered steps and persists after reload @tier:no-model', async ({ page, cookbookFixture: { title, api } }) => {
  // Catches a local-only recipe and double serialization/loss of step order.
  await page.getByTestId('cookbook-new').click();
  const dialog = page.getByTestId('cookbook-editor');
  await dialog.getByLabel('Title', { exact: true }).fill(title);
  await dialog.getByLabel('Description', { exact: true }).fill('Harmless synthetic recipe');
  await dialog.getByLabel('Steps (one per line)', { exact: true }).fill('First synthetic step.\nSecond synthetic step.');
  const pending = responseFor(page, 'POST', '/agent-cookbook');
  await page.getByTestId('cookbook-save').click();
  const response = await pending;
  expect(response.status()).toBe(201);
  const row = await response.json();
  expect(row).toMatchObject({ title, description: 'Harmless synthetic recipe' });
  expect(JSON.parse(row.stepsJson)).toEqual(['First synthetic step.', 'Second synthetic step.']);
  expect(await api.json(`/agent-cookbook/${row.id}`)).toMatchObject({ id: row.id, title, stepsJson: row.stepsJson });
  await page.getByTestId(`recipe-${row.id}`).click();
  await expect(page.getByTestId('list-inspector-detail')).toContainText('Second synthetic step.');
  const reload = responseFor(page, 'GET', '/agent-cookbook');
  await page.reload();
  expect((await (await reload).json()).some((item: Row) => item.id === row.id && item.title === title)).toBe(true);
  await page.getByTestId(`recipe-${row.id}`).click();
  await expect(page.locator('.recipe-steps li')).toHaveText(['First synthetic step.', 'Second synthetic step.']);
});

test('[AI cookbook] failed save retains the owned draft and retry persists exactly one inert recipe @tier:no-model', async ({ page, cookbookFixture: { title, api } }) => {
  const steps = ['First inert step.', 'Second inert step.'];
  const before = (await api.json<Row[]>('/agent-cookbook')).map(row => row.id).sort();
  const runRequests: string[] = [];
  const onRequest = (request: Request) => {
    if (isRunRequest(request)) runRequests.push(request.url());
  };
  page.on('request', onRequest);
  try {
    await page.getByTestId('cookbook-new').click();
    const editor = page.getByTestId('cookbook-editor');
    await editor.getByLabel('Title', { exact: true }).fill(title);
    await editor.getByLabel('Description', { exact: true }).fill('Harmless private recipe');
    await editor.getByLabel('Steps (one per line)', { exact: true }).fill(steps.join('\n'));

    const fail = async (route: import('@playwright/test').Route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 503, json: { error: { message: '[smoke] controlled cookbook save failure' } } })
      : route.fallback();
    await page.route('**/agent-cookbook', fail);
    try {
      const failed = responseFor(page, 'POST', '/agent-cookbook');
      await page.getByTestId('cookbook-save').click();
      const response = await failed;
      expect(response.status()).toBe(503);
      expect(response.request().postDataJSON()).toMatchObject({ title, stepsJson: JSON.stringify(steps) });
      await expect(editor).toBeVisible();
      await expect(editor.getByLabel('Title', { exact: true })).toHaveValue(title);
      await expect(editor.getByLabel('Description', { exact: true })).toHaveValue('Harmless private recipe');
      await expect(editor.getByLabel('Steps (one per line)', { exact: true })).toHaveValue(steps.join('\n'));
      expect(localRows('SELECT id FROM agent_cookbook WHERE title=?', title)).toEqual([]);
      expect((await api.json<Row[]>('/agent-cookbook')).map(row => row.id).sort()).toEqual(before);
    } finally { await page.unroute('**/agent-cookbook', fail); }

    const saved = responseFor(page, 'POST', '/agent-cookbook');
    await page.getByTestId('cookbook-save').click();
    const response = await saved;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).toMatchObject({ title, stepsJson: JSON.stringify(steps) });
    const row = await response.json() as Row & { stepsJson: string };
    expect(row).toMatchObject({ id: expect.any(String), title, stepsJson: JSON.stringify(steps) });
    await expect(editor).toHaveCount(0);
    await expect(page.getByTestId(`recipe-${row.id}`)).toBeVisible();
    expect(await api.json<Row>(`/agent-cookbook/${encodeURIComponent(row.id)}`))
      .toMatchObject({ id: row.id, title, stepsJson: row.stepsJson });
    expect(localRows('SELECT id,title,steps_json FROM agent_cookbook WHERE id=?', row.id))
      .toEqual([{ id: row.id, title, steps_json: row.stepsJson }]);
    const reloaded = responseFor(page, 'GET', '/agent-cookbook');
    await page.reload();
    expect((await (await reloaded).json() as Row[]).filter(item => item.title === title))
      .toMatchObject([{ id: row.id, title }]);
    await expect(page.getByTestId(`recipe-${row.id}`)).toBeVisible();
    expect(runRequests, 'saving an inert recipe must not dispatch Run').toEqual([]);
  } finally { page.off('request', onRequest); }
});

test('[AI cookbook] blank validation and cancelling a draft leave the backend unchanged @tier:no-model', async ({ page, cookbookFixture: { title, api } }) => {
  // Catches accidental creation on cancel/blank submit, without touching an existing recipe.
  const before = (await api.json<Row[]>('/agent-cookbook')).map(row => row.id).sort();
  const writes: string[] = [];
  const listener = (request: import('@playwright/test').Request) => {
    if (new URL(request.url()).pathname === '/agent-cookbook' && request.method() === 'POST') writes.push(request.method());
  };
  page.on('request', listener);
  try {
    await page.getByTestId('cookbook-new').click();
    await page.getByTestId('cookbook-save').click();
    await expect(page.getByTestId('cookbook-editor')).toBeVisible();
    await page.getByTestId('cookbook-editor').getByLabel('Title', { exact: true }).fill(title);
    await page.getByTestId('cookbook-editor').getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByTestId('cookbook-editor')).toHaveCount(0);
    expect(writes).toEqual([]);
    expect((await api.json<Row[]>('/agent-cookbook')).map(row => row.id).sort()).toEqual(before);
  } finally { page.off('request', listener); }
});

test('[AI cookbook] rapid double Run submits one dispatch and a failed dispatch opens no session @tier:no-model', async ({ page, cookbookFixture: { title, api } }) => {
  // Bug: the Run button has no in-flight guard, so a double click dispatches the recipe (and pays for a model
  // turn) twice. Dispatch is held and failed inside the renderer, so no request reaches the server or a model.
  const recipe = await createRecipe(api, { title, description: 'Harmless inert recipe', stepsJson: JSON.stringify(['Inert step.']) });
  const pattern = `**/agent-cookbook/${recipe.id}/run`;
  const held: Route[] = [];
  const hold = async (route: Route) => {
    if (isRunRequest(route.request(), String(recipe.id))) held.push(route);
    else await route.fallback();
  };
  await page.route(pattern, hold);
  try {
    const listed = responseFor(page, 'GET', '/agent-cookbook');
    await page.getByTestId('cookbook-refresh').click();
    expect((await (await listed).json() as Row[]).some(row => row.id === recipe.id)).toBe(true);
    await page.getByTestId(`recipe-${recipe.id}`).click();
    const run = page.getByTestId(`cookbook-run-${recipe.id}`);
    await expect(run).toBeVisible();
    await run.dblclick();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    // The first dispatch is still pending here, exactly as a real Run blocks for a whole model turn.
    await page.waitForTimeout(1_000);
    expect(held.length, 'a rapid double Run must submit exactly one dispatch').toBe(1);
  } finally {
    for (const route of held.splice(0)) await route.fulfill({ status: 503, json: { error: { message: '[smoke] controlled run failure' } } });
    await page.unroute(pattern, hold);
  }
  // Regression caught: a failed dispatch navigating away as if a session opened, or a session row appearing anyway.
  await expect(page.getByTestId('toast-status')).toContainText('Run recipe failed (503)');
  await expect(page).toHaveURL(/#\/tools\/cookbook(\?.*)?$/);
  expect(localRows('SELECT id FROM agent_sessions WHERE name=?', title)).toEqual([]);
});

test('[AI cookbook] Run dispatches one bound owned session whose output answers the recipe @tier:paid-model', async ({ page, sessions }) => {
  // Regression caught: a Run that returns 202 without a real engine turn, a session that ignores the recipe's
  // bound profile or is not owned by the signed-in actor, or a UI that opens a session it did not dispatch.
  test.setTimeout(300_000);
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: recipe Run dispatch requires RHYTHM_FEATURE_MODEL=1').toBe('1');
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'UNVERIFIED: owned-session proof requires a disposable synthetic actor').toBeTruthy();
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  const surface = await openAiSurface(page, cookbookSurface);
  expect(surface.status()).toBe(200);
  const api = ObservedApi.from(surface);
  sessions.api = api;
  // The run's session is named after the recipe, so the sessions ledger owns (and hard-deletes) it.
  const title = `${sessions.prefix} cookbook run`;
  const runRequests: string[] = [];
  const onRequest = (request: Request) => { if (isRunRequest(request)) runRequests.push(new URL(request.url()).pathname); };
  page.on('request', onRequest);
  try {
    const recipe = await createRecipe(api, {
      title,
      description: '[smoke] bound recipe run',
      stepsJson: JSON.stringify(['Compute 37 + 54. Reply with only the result as digits. Do not use tools.']),
      boundConfigId: 'coding-agent',
    });
    expect(recipe).toMatchObject({ title, boundConfigId: 'coding-agent', ownerUserId: manifest.ownerUserId });
    const listed = responseFor(page, 'GET', '/agent-cookbook');
    await page.getByTestId('cookbook-refresh').click();
    expect((await listed).status()).toBe(200);
    await expect(page.getByTestId(`recipe-${recipe.id}`)).toContainText('Bound to coding-agent');
    await page.getByTestId(`recipe-${recipe.id}`).click();

    // POST /run blocks until AgentRunner finishes the turn, then the UI reads that session before navigating.
    const dispatched = page.waitForResponse(response => isRunRequest(response.request(), String(recipe.id)), { timeout: 240_000 });
    const opened = page.waitForResponse(response => response.request().method() === 'GET'
      && /^\/agent-sessions\/[^/]+$/.test(new URL(response.url()).pathname), { timeout: 260_000 });
    void dispatched.catch(() => {});
    void opened.catch(() => {});
    await page.getByTestId(`cookbook-run-${recipe.id}`).click();
    const response = await dispatched;
    expect(response.status()).toBe(202);
    const body = await response.json() as { sessionId: string; status: string };
    expect(body).toMatchObject({ sessionId: expect.any(String), status: 'done' });
    sessions.remember({ id: body.sessionId, name: title });
    const open = await opened;
    expect(new URL(open.url()).pathname).toBe(`/agent-sessions/${body.sessionId}`);
    expect(open.status()).toBe(200);
    await expect(page).toHaveURL(/#\/agents(\?.*)?$/);

    expect(localRows('SELECT id,name,profile_id,owner_user_id FROM agent_sessions WHERE name=?', title))
      .toEqual([{ id: body.sessionId, name: title, profile_id: 'coding-agent', owner_user_id: manifest.ownerUserId }]);
    await expect.poll(async () => (await api.json<{ messages: Array<{ role: string; rawText: string }> }>(`/agent-sessions/${body.sessionId}`))
      .messages.some(message => message.role === 'output' && message.rawText.trim() === '91'), { timeout: 30_000 }).toBe(true);
    expect(runRequests, 'one click must dispatch exactly once').toEqual([`/agent-cookbook/${recipe.id}/run`]);
  } finally {
    page.off('request', onRequest);
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await removeOwnedRecipes(api, title);
  }
});
