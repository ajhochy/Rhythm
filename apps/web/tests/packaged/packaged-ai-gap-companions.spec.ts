import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, expectedRevision, test as base, type OwnedRecords } from './feature-test';
import { hermesFailureDiagnostics } from './helpers/hermes-failure-diagnostics';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const test = base.extend<{ hermesFailureDiagnostics: void }>({ hermesFailureDiagnostics });

type HermesIntentResult = { ok?: boolean; reason?: string };
type ColonyInventoryPage = { generation: string; records: Array<{ id?: unknown }> };
type ColonyStorage = { sceneUnavailable: string | null; selection: string | null };

function requireDisposableFixture(feature: string) {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (!manifestPath) throw new Error(`UNVERIFIED: ${feature} requires a fresh disposable qualification fixture.`);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  if (!manifest.syntheticActor || !/^\/private\/tmp\/rhythm-ai-fixture-[A-Za-z0-9]+$/.test(manifest.fixtureRoot)) {
    throw new Error(`UNVERIFIED: ${feature} is not bound to a private temporary qualification fixture.`);
  }
}

async function companionPage(page: Page, kind: 'hermes' | 'colony'): Promise<Page> {
  await page.goto(`rhythm://app/index.html#/${kind}`);
  const find = () => page.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    const url = new URL(candidate.url());
    return kind === 'hermes'
      ? url.protocol === 'file:' && url.pathname.endsWith('/hermes-desktop/renderer/index.html') && url.searchParams.get('embedded') === '1'
      : url.protocol === 'rhythm-colony:' && url.pathname === '/index.html';
  });
  await expect.poll(() => find().length, { timeout: 60_000, message: `${kind}: actual pinned child renderer did not attach` }).toBe(1);
  return find()[0];
}

async function waitForHermesUsable(desktop: Page) {
  await expect(desktop.getByRole('textbox', { name: 'Search sessions', exact: true })).toBeVisible({ timeout: 60_000 });
  const onboarding = desktop.getByRole('heading', { name: "Let's get you setup with Hermes Agent" });
  if (await onboarding.isVisible()) {
    await desktop.getByRole('button', { name: "I'll choose a provider later" }).click();
    await expect(onboarding).toBeHidden();
  }
}

async function hermesHistoryIds(desktop: Page): Promise<string[]> {
  const ids = await desktop.evaluate(async () => {
    const api = (window as any).hermesDesktop?.api;
    if (typeof api !== 'function') return null;
    const body = await api({ path: '/api/sessions?limit=100&archived=exclude' });
    return Array.isArray(body?.sessions) ? body.sessions.map((row: any) => row?.id).filter((id: unknown): id is string => typeof id === 'string').sort() : null;
  }) as string[] | null;
  if (!ids) throw new Error('UNVERIFIED: actual Hermes child did not expose authenticated history readback.');
  return ids;
}

async function sendNewChat(page: Page, context: string): Promise<HermesIntentResult> {
  return page.evaluate(async value => {
    const send = (window as any).rhythmShell?.hermesView?.sendIntent;
    if (typeof send !== 'function') return { ok: false, reason: 'bridge-unavailable' };
    try { return await send({ v: 1, type: 'new-chat', context: value }) ?? { ok: false, reason: 'empty-result' }; }
    catch { return { ok: false, reason: 'bridge-rejected' }; }
  }, context) as Promise<HermesIntentResult>;
}

async function waitForOwnedColonyThread(page: Page, recordId: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  let lastFailure = 'the owned record was not returned';
  while (Date.now() < deadline) {
    let inventory: ColonyInventoryPage | undefined;
    try {
      inventory = await page.evaluate(async () => {
        const bridge = (window as any).rhythmShell?.colonyView;
        if (!bridge || typeof bridge.inventoryPage !== 'function') throw new Error('Bot Crossing preload bridge is unavailable');
        return bridge.inventoryPage({ collection: 'threads', limit: 250 });
      }) as ColonyInventoryPage;
      if (inventory.records.some(record => record.id === recordId)) return;
      lastFailure = `the active inventory omitted ${recordId}`;
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    } finally {
      if (inventory?.generation) {
        await page.evaluate(async generation => (window as any).rhythmShell?.colonyView?.inventoryCancel(generation).catch(() => undefined), inventory.generation).catch(() => undefined);
      }
    }
    await page.waitForTimeout(Math.min(500, Math.max(1, deadline - Date.now())));
  }
  throw new Error(`UNVERIFIED: Bot Crossing did not expose the exact owned session in a real inventory page (${lastFailure}).`);
}

async function seedOwnedColonySession(sessions: OwnedRecords) {
  await sessions.open();
  const suffix = ' colony scene fallback';
  const session = await sessions.create(suffix);
  const title = `${sessions.prefix}${suffix}`;
  expect(session).toMatchObject({ id: expect.any(String), name: title });
  return { recordId: `rhythm:${session.id}`, title };
}

test('[AI Hermes][HERMES-02] new-chat opens the exact unsent context in the actual child without creating history @tier:no-model', async ({ page }) => {
  // Catches HERMES-02: an accepted host intent that opens the wrong child view, loses its context, or silently creates a history record.
  requireDisposableFixture('Hermes new-chat coverage');
  const desktop = await companionPage(page, 'hermes');
  await waitForHermesUsable(desktop);
  const before = await hermesHistoryIds(desktop);
  const context = `[smoke] Hermes intent ${randomUUID().slice(0, 8)} keep this draft unsent`;
  const composer = desktop.getByRole('textbox', { name: 'Message', exact: true });
  try {
    expect(await sendNewChat(page, context), 'real Hermes host bridge must accept the bounded new-chat intent').toMatchObject({ ok: true });
    await expect(composer, 'the real embedded Hermes child must expose the exact editable context').toHaveText(context, { timeout: 10_000 });
    expect(await hermesHistoryIds(desktop), 'new-chat must not create a persisted Hermes session before the user sends').toEqual(before);
    await expect(desktop.getByRole('textbox', { name: 'Search sessions', exact: true })).toBeVisible();
  } finally {
    if (!desktop.isClosed()) {
      if ((await composer.innerText().catch(() => '')).trim() === context) {
        await composer.fill('');
        await expect(composer).toHaveText('');
      }
      // Clearing the DOM is not enough: the child persists composer drafts to its own localStorage 400 ms after the
      // last edit. The next test's host reload disposes the child inside that window, so the '' write was lost and
      // this draft resurfaced in every later Hermes spec. Wait until the persisted store no longer holds our nonce.
      await expect.poll(() => desktop.evaluate(() => window.localStorage.getItem('hermes:composer-drafts:v3') ?? ''),
        { timeout: 10_000, message: 'the cleared smoke draft must leave the Hermes persisted draft store' }).not.toContain(context);
    }
  }
});

test('[AI Bot Crossing][COLONY-05] actual scene selection survives native fallback with the same rail and inspector identity @tier:no-model', async ({ page, sessions }) => {
  // Catches COLONY-05: a real scene selection being dropped or redirected when WebGL falls back to the list inspector.
  requireDisposableFixture('Bot Crossing fallback coverage');
  const owned = await seedOwnedColonySession(sessions);
  const scene = await companionPage(page, 'colony');
  await expect(scene.getByRole('searchbox', { name: 'Search projects and sessions', exact: true })).toBeVisible({ timeout: 60_000 });
  const storage = await page.evaluate(() => ({
    sceneUnavailable: window.localStorage.getItem('colony.sceneUnavailable'),
    selection: window.localStorage.getItem('colony.selection'),
  })) as ColonyStorage;
  try {
    await waitForOwnedColonyThread(page, owned.recordId);
    expect(await scene.evaluate(async id => (window as any).colonyEmbedded.request('scene.select', { threadId: id }), owned.recordId)).toBeNull();
    await expect.poll(() => page.evaluate(() => window.localStorage.getItem('colony.selection')),
      { timeout: 10_000, message: 'the actual scene selection did not reach the owning Rhythm host' }).toBe(owned.recordId);

    expect(await scene.evaluate(async () => (window as any).colonyEmbedded.request('scene.status', { webgl: 'lost' }))).toBeNull();
    // role=status takes no accessible name from its content; match the fallback notice by text.
    await expect(page.getByRole('status').filter({ hasText: /3D scene unavailable/i })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: owned.title, exact: true }), 'the fallback inspector must inspect the exact selected record').toBeVisible();
    await expect(page.getByRole('complementary', { name: `Inspect ${owned.title}`, exact: true })).toContainText('Rhythm');
    // Back to list exists only in the narrow one-pane layout; the wide packaged window shows the rail beside the inspector.
    const back = page.getByRole('button', { name: 'Back to list', exact: true });
    if (await back.isVisible()) await back.click();
    const row = page.getByTestId(owned.recordId);
    await expect(row, 'the fallback rail must contain the selected owned Colony record').toBeVisible({ timeout: 60_000 });
    await expect(row, 'the fallback rail must keep the scene-selected opaque record identity').toHaveAttribute('aria-selected', 'true');
  } finally {
    await page.goto('rhythm://app/index.html#/tools/agent-tools').catch(() => undefined);
    await page.evaluate((saved) => {
      if (saved.sceneUnavailable === null) window.localStorage.removeItem('colony.sceneUnavailable');
      else window.localStorage.setItem('colony.sceneUnavailable', saved.sceneUnavailable);
      if (saved.selection === null) window.localStorage.removeItem('colony.selection');
      else window.localStorage.setItem('colony.selection', saved.selection);
    }, storage).catch(() => undefined);
  }
});
