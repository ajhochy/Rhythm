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
  const ownedId = fixtureIds?.ownedSessionId ?? owned.id;
  const foreignId = fixtureIds?.foreignSessionId ?? `foreign-${randomUUID().replaceAll('-', '')}`;
  const staleId = fixtureIds?.staleSessionId ?? `stale-${randomUUID().replaceAll('-', '')}`;
  const unknownId = `unknown-${randomUUID().replaceAll('-', '')}`;
  const problems: string[] = [];
  if (ownedId !== owned.id || before.some(row => row.id === unknownId)) {
    problems.push('fixture does not bind the owned/unknown IDs to the rendered history');
  }

  const ownedResult = await sendIntent(page, { v: 1, type: 'navigate-session', sessionId: ownedId });
  const openedOwnedTranscript = ownedResult.ok === true && await seededTranscriptIsVisible(desktop);
  if (ownedResult.ok !== true || !openedOwnedTranscript) {
    problems.push(`owned session did not render its seeded transcript (result=${ownedResult.ok === true ? 'ok' : ownedResult.reason ?? 'rejected'})`);
  }

  const foreignResult = await sendIntent(page, { v: 1, type: 'navigate-session', sessionId: foreignId });
  const staleResult = await sendIntent(page, { v: 1, type: 'navigate-session', sessionId: staleId });
  const unknownResult = await sendIntent(page, { v: 1, type: 'navigate-session', sessionId: unknownId });
  if (foreignResult.ok !== false) problems.push('foreign-looking session ID was not refused');
  if (staleResult.ok !== false) problems.push('stale session ID was not refused');
  if (unknownResult.ok !== false) problems.push('unknown session ID was not refused');

  const after = await readHistory(desktop);
  const searchRemainsVisible = await desktop.getByRole('textbox', { name: 'Search sessions', exact: true }).isVisible().catch(() => false);
  const transcriptRemainsVisible = await seededTranscriptIsVisible(desktop);
  if (historyDigest(after) !== historyDigest(before)) problems.push('navigate-session changed the fixture history readback');
  if (!searchRemainsVisible || !transcriptRemainsVisible) problems.push('Hermes did not remain usable after refused IDs');
  // The current fixture intentionally seeds only one actor's session. Do not relabel
  // synthetic unknown IDs as a cross-owner proof: require explicit provenance instead.
  if (!fixtureIds?.foreignSessionId || !fixtureIds?.staleSessionId) {
    problems.push('fixture has no owner-scoped foreign session or tombstoned stale session');
  }

  if (problems.length) {
    throw new Error(`UNVERIFIED: ${problems.join('; ')} — requires a pinned Hermes Desktop artifact with owner-checked navigate-session routing plus a synthetic fixture manifest that supplies owned, foreign, and stale session IDs`);
  }
});
