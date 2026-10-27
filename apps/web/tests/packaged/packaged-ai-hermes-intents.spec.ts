import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, expectedRevision, test as base } from './feature-test';
import { hermesFailureDiagnostics } from './helpers/hermes-failure-diagnostics';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const test = base.extend<{ hermesFailureDiagnostics: void }>({ hermesFailureDiagnostics });

type HermesSession = { id: string; title: string };
type HermesIntentResult = { ok?: boolean; reason?: string };
type HermesIntentFixture = { ownedSessionId?: string; foreignSessionId?: string; staleSessionId?: string };

function privateFixture() {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (!manifestPath) {
    throw new Error('UNVERIFIED: Hermes intent coverage has no disposable qualification fixture — requires `node tools/testing/run_packaged_ai.mjs --project=no-model --synthetic packaged-ai-hermes-intents.spec.ts`');
  }
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  if (!manifest.syntheticActor || !/^\/private\/tmp\/rhythm-ai-fixture-[A-Za-z0-9]+$/.test(manifest.fixtureRoot)) {
    throw new Error('UNVERIFIED: Hermes intent coverage is not bound to a private temporary fixture — requires a fresh synthetic qualification fixture per spec invocation');
  }
  return manifest as { fixtureRoot: string; syntheticActor: { hermesIntentSessions?: HermesIntentFixture } };
}

async function hermesDesktop(page: Page): Promise<Page> {
  await page.goto('rhythm://app/index.html#/hermes');
  const find = () => page.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    const url = new URL(candidate.url());
    return url.protocol === 'file:' && url.pathname.endsWith('/hermes-desktop/renderer/index.html') && url.searchParams.get('embedded') === '1';
  });
  await expect.poll(() => find().length, { timeout: 60_000, message: 'Hermes: actual pinned child renderer did not attach' }).toBe(1);
  return find()[0];
}

async function readHistory(desktop: Page): Promise<HermesSession[]> {
  const result = await desktop.evaluate(async () => {
    const api = (window as any).hermesDesktop?.api;
    if (typeof api !== 'function') return null;
    const body = await api({ path: '/api/sessions?limit=20&min_messages=2&archived=exclude' });
    if (!Array.isArray(body?.sessions)) return null;
    return body.sessions
      .filter((row: any) => typeof row?.id === 'string' && typeof row?.title === 'string')
      .map((row: any) => ({ id: row.id, title: row.title }));
  }) as HermesSession[] | null;
  if (!result) {
    throw new Error('UNVERIFIED: Hermes child API readback is unavailable — requires the pinned Desktop artifact to expose its authenticated session history API');
  }
  return result;
}

function historyDigest(rows: HermesSession[]) {
  return JSON.stringify([...rows].sort((left, right) => left.id.localeCompare(right.id)));
}

async function sendIntent(page: Page, intent: { v: 1; type: 'navigate-session'; sessionId: string }): Promise<HermesIntentResult> {
  return page.evaluate(async value => {
    const send = (window as any).rhythmShell?.hermesView?.sendIntent;
    if (typeof send !== 'function') return { ok: false, reason: 'bridge-unavailable' };
    try { return await send(value) ?? { ok: false, reason: 'empty-result' }; }
    catch { return { ok: false, reason: 'bridge-rejected' }; }
  }, intent) as Promise<HermesIntentResult>;
}

async function seededTranscriptIsVisible(desktop: Page) {
  const user = desktop.locator('[data-role="user"]', { hasText: '[smoke] Private history request' }).first();
  const assistant = desktop.locator('[data-role="assistant"]', { hasText: '[smoke] Private history response' }).first();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await user.isVisible().catch(() => false) && await assistant.isVisible().catch(() => false)) return true;
    await desktop.waitForTimeout(100);
  }
  return false;
}

test('[AI Hermes][HERMES-02] navigate-session opens only the exact owned fixture session and leaves refused IDs usable @tier:no-model', async ({ page }) => {
  // Catches a typed IPC bridge that accepts a foreign/stale target or opens an arbitrary session instead of the owned one.
  const fixture = privateFixture();
  const desktop = await hermesDesktop(page);
  await expect(desktop.getByRole('textbox', { name: 'Search sessions', exact: true })).toBeVisible({ timeout: 60_000 });
  const allProjects = desktop.getByRole('button', { name: 'All projects', exact: true });
  if (await allProjects.isVisible()) await allProjects.click();

  const before = await readHistory(desktop);
  const owned = before.find(row => row.title.startsWith('[smoke] Private Hermes history '));
  if (!owned) {
    throw new Error('UNVERIFIED: disposable Hermes fixture has no seeded owned session — requires the synthetic fixture to seed a read-only owned Hermes transcript');
  }

  const fixtureIds = fixture.syntheticActor.hermesIntentSessions;
  if (!fixtureIds?.ownedSessionId || !fixtureIds.foreignSessionId || !fixtureIds.staleSessionId) {
    throw new Error('UNVERIFIED: fixture manifest has no Hermes intent session provenance — requires a Hermes-seeded qualification fixture (qualification_hermes_history) that publishes syntheticActor.hermesIntentSessions');
  }
  // Bug (fixed in hermes-view.mjs): main forwarded any well-formed id; the pinned renderer then
  // loaded /api/sessions/<id>, 404'd inside the hermes:api handler, and the audit logged app errors.
  // Foreign = a real session in a sibling Hermes owner home; stale = a real owned session that was deleted.
  expect(fixtureIds.ownedSessionId, 'fixture owned id must be the rendered seeded row').toBe(owned.id);
  const foreignId = fixtureIds.foreignSessionId;
  const staleId = fixtureIds.staleSessionId;
  const unknownId = `unknown-${randomUUID().replaceAll('-', '')}`;
  expect(before.map(row => row.id), 'foreign and stale ids must be absent from the owned history').not.toContain(foreignId);
  expect(before.map(row => row.id)).not.toContain(staleId);

  expect(await sendIntent(page, { v: 1, type: 'navigate-session', sessionId: owned.id })).toEqual({ ok: true });
  expect(await seededTranscriptIsVisible(desktop), 'the exact owned session must render its seeded transcript').toBe(true);

  for (const [label, sessionId] of [['foreign', foreignId], ['stale', staleId], ['unknown', unknownId]] as const) {
    expect(await sendIntent(page, { v: 1, type: 'navigate-session', sessionId }), `${label} session id must be refused in main before it reaches Hermes`)
      .toEqual({ ok: false, reason: 'unknown-session' });
  }

  expect(historyDigest(await readHistory(desktop)), 'navigate-session must not change the fixture history readback').toBe(historyDigest(before));
  await expect(desktop.getByRole('textbox', { name: 'Search sessions', exact: true }), 'Hermes must remain usable after refused ids').toBeVisible();
  expect(await seededTranscriptIsVisible(desktop), 'a refused id must leave the owned transcript selected').toBe(true);
});
