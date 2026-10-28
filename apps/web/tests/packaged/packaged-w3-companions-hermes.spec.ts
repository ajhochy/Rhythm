import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, expectedRevision, test as base } from './feature-test';
import { hermesFailureDiagnostics } from './helpers/hermes-failure-diagnostics';
import {
  colonyProfileDir, companionFixture, hermesDesktop, hermesHistoryIds, hostInventory, observeGuestErrors, railRecord,
  sendHermesIntent, waitForHermesUsable, withColonyMode,
} from './helpers/w2-companions-fixture';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

// Declared last so it tears down first, while the app is still running.
const test = base.extend<{ hermesFailureDiagnostics: void }>({ hermesFailureDiagnostics });
const HERMES_GUEST = /^file:.*hermes-desktop/;

/** The fixture's seeded Hermes history: one owned session, one deleted (stale) and one in a sibling owner's home. */
function seededHermes() {
  const fixture = companionFixture('Hermes seeded history');
  const { manifest } = readQualificationFixture(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!, expectedRevision);
  const ids = (manifest.syntheticActor as { hermesIntentSessions?: { ownedSessionId: string; staleSessionId: string; foreignSessionId: string } }).hermesIntentSessions;
  if (!ids) throw new Error('UNVERIFIED: the fixture seeded no Hermes history — requires a qualification fixture built with the bundled Hermes backend (hermesIntentSessions).');
  const nonce = ids.ownedSessionId.replace(/^smoke-/, '');
  return { fixture, ids, ownedTitle: `[smoke] Private Hermes history ${nonce.slice(0, 8)}`, staleTitle: `[smoke] Private Hermes stale ${nonce.slice(0, 8)}`, foreignTitle: `[smoke] Private Hermes foreign ${nonce.slice(0, 8)}` };
}

/** Every id the actual child can list, archived included (never titles or transcripts). */
async function allHermesIds(desktop: Page): Promise<string[]> {
  return desktop.evaluate(async () => {
    const body = await (window as any).hermesDesktop.api({ path: '/api/sessions?limit=100&offset=0&archived=include' });
    return (body?.sessions ?? []).map((row: any) => row?.id).filter((id: unknown) => typeof id === 'string');
  });
}

test('[AI GAP:HERMES-02][CROSS-01] a foreign frame cannot reach the Hermes intent bridge: an opaque subframe of the Hermes route and the Hermes guest itself have no path to steer the child @tier:no-model', async ({ page }) => {
  // Bug: the Rhythm preload runs in subframes (nodeIntegrationInSubFrames) or leaks across origins, so an embedded
  // frame can call hermesView.sendIntent; or the Hermes guest renderer is given the host bridge and can steer itself.
  companionFixture('Hermes foreign-frame intents');
  const guests = observeGuestErrors(page, HERMES_GUEST);
  try {
    const desktop = await hermesDesktop(page);
    await waitForHermesUsable(desktop);
    const history = await hermesHistoryIds(desktop);
    await desktop.getByRole('button', { name: /^New session/ }).first().click();
    const composer = desktop.getByRole('textbox', { name: 'Message', exact: true });
    await expect(composer).toBeVisible();
    expect((await composer.innerText()).trim(), 'refuse to overwrite an existing Hermes draft').toBe('');
    const nonce = randomUUID().slice(0, 8);
    const intent = { v: 1, type: 'new-chat', context: `[smoke] foreign frame ${nonce}` };

    // An opaque-origin subframe inside the very document that owns the Hermes route (frame-src allows data:).
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.id = 'w3-foreign-frame';
      frame.src = 'data:text/html,<p>foreign</p>';
      document.body.appendChild(frame);
    });
    try {
      await expect.poll(() => page.frames().some(frame => frame.url().startsWith('data:text/html')), { message: 'the foreign subframe did not load' }).toBe(true);
      const foreign = page.frames().find(frame => frame.url().startsWith('data:text/html'))!;
      const probe = await foreign.evaluate(async value => {
        const own = typeof (window as any).rhythmShell;
        let parent = '';
        try {
          const shell = (window.parent as any).rhythmShell;
          parent = typeof shell;
          if (shell?.hermesView?.sendIntent) parent = `sent:${JSON.stringify(await shell.hermesView.sendIntent(value))}`;
        } catch (error) { parent = `blocked:${(error as Error).name}`; }
        return { own, parent };
      }, intent);
      expect(probe, 'a foreign subframe must have no Rhythm bridge of its own and no cross-origin path to the host bridge')
        .toEqual({ own: 'undefined', parent: 'blocked:SecurityError' });
    } finally {
      await page.evaluate(() => document.getElementById('w3-foreign-frame')?.remove());
    }

    // The Hermes guest is a separate renderer: it gets its own bridge, never the host's intent channel.
    expect(await desktop.evaluate(() => typeof (window as any).rhythmShell), 'the Hermes guest must not receive the Rhythm host bridge').toBe('undefined');
    expect(await desktop.evaluate(() => Object.keys((window as any).hermesDesktop ?? {}).filter(name => /intent/i.test(name))),
      'the Hermes guest bridge must expose no intent sender').toEqual([]);

    await expect(composer, 'a foreign frame must not inject a draft').toHaveText('');
    expect(await hermesHistoryIds(desktop), 'a foreign frame must not create Hermes history').toEqual(history);
    // The owning main frame is still authoritative after the refused probes.
    expect(await sendHermesIntent(page, { v: 1, type: 'new-chat', context: `[smoke] owner ${nonce}`, extra: true }), 'the owner path still validates closed DTOs')
      .toEqual({ ok: false, reason: 'invalid-intent' });
    expect(guests.errors, 'uncaught error in an actual Hermes renderer').toEqual([]);
  } finally { guests.stop(); }
});

test('[AI GAP:CROSS-01] owner A\'s Hermes history is visible in both Hermes and Bot Crossing, a deleted or sibling-owner Hermes session reaches neither, and revoking Bot Crossing\'s Hermes source removes it there only @tier:no-model', async ({ page, sessions }) => {
  // Bug: Bot Crossing reads a Hermes home other than the owner's (the sibling owner's sessions appear), a deleted
  // Hermes session resurfaces in either surface, or disabling the Hermes source in one surface leaves its rows in
  // Bot Crossing or breaks the embedded Hermes child's own history.
  const { fixture, ids, ownedTitle, staleTitle, foreignTitle } = seededHermes();
  // Positive control from the still-enabled Rhythm source: after the revoke its row proves the list re-attached and
  // read a fresh inventory, so the Hermes row's absence is not just an unloaded rail, and the host inventory read
  // below never races the attach (the preload then sends no attachment: "Invalid Bot Crossing inventory page").
  sessions.directory = await mkdtemp(path.join(fixture.fixtureRoot, 'hermes-colony-control-'));
  await chmod(sessions.directory, 0o700);
  await sessions.open();
  const controlTitle = String((await sessions.create(' colony control')).name);
  const desktop = await hermesDesktop(page);
  await waitForHermesUsable(desktop);
  const hermesIds = await allHermesIds(desktop);
  expect(hermesIds, 'the owned session must be in the embedded Hermes history').toContain(ids.ownedSessionId);
  expect(hermesIds, 'a deleted Hermes session must not resurface in Hermes').not.toContain(ids.staleSessionId);
  expect(hermesIds, 'a sibling owner\'s Hermes session must never reach this child').not.toContain(ids.foreignSessionId);

  const hermesStatus = async () => page.evaluate(async () => (await (window as any).rhythmShell.colonyView.getStatus()) as { enabled: boolean; sources: Array<{ id: string; enabled: boolean }> });
  await withColonyMode(page, 'list', async () => {
    const status = await hermesStatus();
    if (!status.enabled || !status.sources.some(source => source.id === 'hermes' && source.enabled)) {
      throw new Error('UNVERIFIED: the fixture profile does not enable Bot Crossing\'s Hermes source — requires a qualification fixture built with the bundled Hermes backend.');
    }
    const owned = await railRecord(page, ownedTitle);
    expect(owned.id, 'Bot Crossing must read the owner\'s own Hermes home').toBe(`hermes:main:${ids.ownedSessionId}`);
    const inventory = await hostInventory(page);
    const leaked = inventory.threads.filter(thread => [ids.staleSessionId, ids.foreignSessionId].some(id => String(thread.id).endsWith(`:${id}`))
      || [staleTitle, foreignTitle].includes(String(thread.title)));
    expect(leaked, 'a deleted or sibling-owner Hermes session must not reach Bot Crossing').toEqual([]);
    expect(inventory.warnings.filter(warning => warning.startsWith('hermes:'))).toEqual([]);
  });

  // Revoke Bot Crossing's read of the Hermes store in Settings; restore the exact preference bytes afterwards.
  const preferencesPath = path.join(colonyProfileDir(fixture), 'preferences.json');
  const original = await readFile(preferencesPath);
  let changed = false;
  try {
    await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    changed = true;
    const after = await page.evaluate(() => (window as any).rhythmShell.colonyView.setSource('hermes', false));
    expect(after).toMatchObject({ enabled: true, sources: expect.arrayContaining([{ id: 'hermes', enabled: false }]) });
    await withColonyMode(page, 'list', async () => {
      await railRecord(page, controlTitle);
      await expect(page.locator('[role="option"]').filter({ hasText: ownedTitle }), 'a revoked source must leave Bot Crossing on the next inventory').toHaveCount(0);
      const inventory = await hostInventory(page);
      expect(inventory.threads.filter(thread => String(thread.id).startsWith('hermes:'))).toEqual([]);
    });
    const returned = await hermesDesktop(page);
    await waitForHermesUsable(returned);
    expect(await allHermesIds(returned), 'revoking Bot Crossing\'s Hermes source must not change the Hermes child\'s own history').toEqual(hermesIds);
  } finally {
    if (changed) {
      // The host accepts settings IPC only from #/settings or #/colony (colony-host.mjs ownsRoute).
      await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
      await page.evaluate(() => (window as any).rhythmShell.colonyView.setEnabled(false));
      await writeFile(preferencesPath, original, { mode: 0o600 });
      await page.evaluate(() => (window as any).rhythmShell.colonyView.setEnabled(true));
      await page.goto('rhythm://app/index.html#/tools/agent-tools');
    }
  }
});

test('[AI GAP:HERMES-04] a synthetic provider key saved in the embedded Hermes never appears in the host DOM, guest DOM, API readback or app log, and the qualification identity cannot share credentials or grant memory @tier:no-model', async ({ page }) => {
  // Bug: the Hermes Keys readback or page returns the plaintext key, the key reaches the Rhythm renderer or the
  // packaged app log, or the synthetic identity can enable credential sharing / memory consent into Hermes.
  companionFixture('Hermes credential redaction');
  const log = path.join(tmpdir(), 'rhythm-packaged-smoke.log');
  const offset = statSync(log).size;
  const guests = observeGuestErrors(page, HERMES_GUEST);
  const KEY = 'AZURE_FOUNDRY_API_KEY';
  const sentinel = `qualification-not-a-secret-${randomUUID()}`;
  const api = (desktop: Page, request: Record<string, unknown>) => desktop.evaluate(value => (window as any).hermesDesktop.api(value), request);
  const desktop = await hermesDesktop(page);
  await waitForHermesUsable(desktop);
  const envBefore = await api(desktop, { path: '/api/env' }) as Record<string, { is_set?: boolean }>;
  // No brokered provider credential may be present: the qualification identity never shares the operator's keys.
  for (const name of ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', KEY]) {
    expect(envBefore[name]?.is_set ?? false, `${name} must not be set in the qualification Hermes home`).toBe(false);
  }
  const guestHash = await desktop.evaluate(() => window.location.hash);
  let saved = false;
  try {
    await api(desktop, { path: '/api/env', method: 'PUT', body: { key: KEY, value: sentinel } });
    saved = true;
    const env = await api(desktop, { path: '/api/env' }) as Record<string, { is_set?: boolean; redacted_value?: string | null }>;
    expect(env[KEY]?.is_set, 'the saved key must read back as set').toBe(true);
    expect(JSON.stringify(env), 'the Keys readback must never return the plaintext').not.toContain(sentinel);

    await desktop.evaluate(() => { window.location.hash = '#/settings?tab=providers&pview=keys'; });
    await expect(desktop.getByText('Azure Foundry', { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await desktop.evaluate(() => document.documentElement.outerHTML), 'the guest Keys page must not render the plaintext').not.toContain(sentinel);
    expect(await page.content(), 'the Rhythm host renderer must never hold the Hermes key').not.toContain(sentinel);

    const accounts = await page.evaluate(async () => {
      const shell = (window as any).rhythmShell.aiAccounts;
      return {
        status: await shell.getStatus(),
        grant: await shell.setGrant({ action: 'enable', provider: 'openai', source: 'opencode-auth-json' }),
        memory: await shell.setMemorySearchConsent({ action: 'enable', capability: 'memory.search' }),
      };
    });
    expect(JSON.stringify(accounts)).not.toContain(sentinel);
    expect(accounts.status, 'the qualification identity has no Hermes account sharing surface').toMatchObject({ availability: 'unavailable', childMayRetainCredential: false });
    expect(accounts.grant, 'a credential grant must be refused for the qualification identity').toEqual({ accepted: false });
    expect(accounts.memory, 'memory consent must be refused for the qualification identity').toEqual({ accepted: false });
  } finally {
    if (saved) await api(desktop, { path: '/api/env', method: 'DELETE', body: { key: KEY } });
    await desktop.evaluate(hash => { window.location.hash = hash || '#/'; }, guestHash);
    guests.stop();
  }
  const cleared = await api(desktop, { path: '/api/env' }) as Record<string, { is_set?: boolean }>;
  expect(cleared[KEY]?.is_set ?? false, 'the synthetic key must be removed').toBe(false);
  const bytes = readFileSync(log);
  expect(bytes.subarray(bytes.length < offset ? 0 : offset).toString('utf8'), 'the packaged app log must never contain the key').not.toContain(sentinel);
  expect(guests.errors, 'uncaught error in an actual Hermes renderer').toEqual([]);
});
