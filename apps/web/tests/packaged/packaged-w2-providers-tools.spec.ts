import { randomUUID } from 'node:crypto';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, expectedRevision, expectOwnedEngineRestart, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const tabsTitle = '[AI GAP:agent-tools-catalog-and-pins] pinning and unpinning companions only adds or removes their own tabs, an unpinned companion stays reachable, unknown or foreign-scope saved pins never leak in, and reload keeps the choice @tier:no-model';
const hostTitle = '[AI GAP:agent-tools-catalog-and-pins] a companion host missing at launch is unpinnable and tab-less without losing its saved pin, and returns with its tab on the next normal launch @tier:no-model';
const switchTitle = '[AI GAP:agent-tools-catalog-and-pins] pins follow the signed-in identity across an in-app account switch @tier:no-model';

// Tool id → nav key (Shell.tsx: bot-crossing renders as `colony`).
const NAV: Record<string, string> = { hermes: 'hermes', 'bot-crossing': 'colony', 'open-design': 'open-design', dayflow: 'dayflow' };
const DEFAULTS = ['hermes', 'bot-crossing', 'open-design'];

function owner() {
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'pin writes require the private synthetic actor').toBeDefined();
  return { manifest };
}

const tabs = async (page: Page, id: string) => await page.getByTestId(`nav-${NAV[id]}`).count() + await page.getByTestId(`nav-${NAV[id]}-overflow`).count();
const available = async (page: Page, id: string) => await page.getByTestId(`agent-tool-${id}`).getByText('Not available in this version of Rhythm.').count() === 0;
const readKey = (page: Page, key: string) => page.evaluate(name => window.localStorage.getItem(name), key);
const writeKey = (page: Page, key: string, value: string | null) => page.evaluate(({ name, value }) => {
  if (value === null) window.localStorage.removeItem(name); else window.localStorage.setItem(name, value);
  window.dispatchEvent(new CustomEvent('rhythm:agent-tool-pins-changed', { detail: { key: name } }));
}, { name: key, value });

async function catalog(page: Page) {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
}

/** Every listed tool shows a tab exactly when it is available and pinned. */
async function expectTabs(page: Page, pinned: string[], hosts: string[]) {
  for (const id of Object.keys(NAV)) {
    await expect.poll(() => tabs(page, id), { message: `tab ${id}` }).toBe(hosts.includes(id) && pinned.includes(id) ? 1 : 0);
  }
}

if (!manifestPath) {
  for (const title of [tabsTitle, hostTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else {
  test(tabsTitle, async ({ page }) => {
    // Bug caught: pinning a companion replaces or reorders the other companion tabs, unpinning closes the
    // open route, an unknown saved id or another identity's key changes this owner's tabs, or reload loses pins.
    const { manifest } = owner();
    const key = `rhythm.agent-tools.pins.${manifest.ownerUserId}`;
    const foreignKey = `rhythm.agent-tools.pins.${-1 - Number.parseInt(randomUUID().slice(0, 7), 16)}`;
    let original: string | null | undefined;
    try {
      await catalog(page);
      original = await readKey(page, key);
      const hosts: string[] = [];
      for (const id of Object.keys(NAV)) if (await available(page, id)) hosts.push(id);
      expect(hosts, 'UNVERIFIED: the Dayflow host and at least one default companion must be wired').toContain('dayflow');
      expect(DEFAULTS.some(id => hosts.includes(id)), 'UNVERIFIED: no default companion host is wired').toBe(true);

      await page.getByTestId('agent-tools-reset-pins').click();
      expect(await readKey(page, key)).toBeNull();
      await expectTabs(page, DEFAULTS, hosts);

      // Pinning adds only its own tab beside the existing companion tabs.
      await page.getByTestId('agent-tool-pin-dayflow').click();
      await expect(page.getByTestId('agent-tool-pin-dayflow')).toBeChecked();
      expect(JSON.parse((await readKey(page, key))!)).toEqual([...DEFAULTS, 'dayflow']);
      await expectTabs(page, [...DEFAULTS, 'dayflow'], hosts);

      // Open the Dayflow companion through its tab, then unpin it: only its tab goes; its route stays reachable.
      // Below 1320px the pinned tab stays in the DOM but CSS-hidden (.nav-optional/.nav-compact); it is then reached via More.
      if (await page.getByTestId('nav-dayflow').isVisible()) await page.getByTestId('nav-dayflow').click();
      else {
        await page.getByTestId('nav-more').click();
        await page.getByTestId('nav-dayflow-overflow').click();
      }
      await expect(page).toHaveURL(/#\/tools\/dayflow/);
      await catalog(page);
      await page.getByTestId('agent-tool-pin-dayflow').click();
      await expect(page.getByTestId('agent-tool-pin-dayflow')).not.toBeChecked();
      expect(JSON.parse((await readKey(page, key))!)).toEqual(DEFAULTS);
      await expectTabs(page, DEFAULTS, hosts);
      await page.goto('rhythm://app/index.html#/tools/dayflow');
      await expect(page, 'an unpinned companion must remain reachable').toHaveURL(/#\/tools\/dayflow/);
      await expect(page.locator('#main-content')).toBeVisible();
      await expectTabs(page, DEFAULTS, hosts);
      await catalog(page);
      await page.getByTestId('agent-tool-pin-dayflow').click();
      const pinned = [...DEFAULTS, 'dayflow'];
      expect(JSON.parse((await readKey(page, key))!)).toEqual(pinned);

      // Another identity's key and an unknown saved id never become this owner's tabs.
      await expectTabs(page, pinned, hosts);
      await writeKey(page, foreignKey, JSON.stringify([]));
      await page.waitForTimeout(500); // negative check: give a wrongly-subscribed Shell time to re-render
      await expectTabs(page, pinned, hosts);
      const stored = await readKey(page, key);
      await writeKey(page, key, JSON.stringify(['dayflow', `smoke-unknown-${randomUUID().slice(0, 8)}`]));
      await expectTabs(page, DEFAULTS, hosts);
      await writeKey(page, key, stored);
      await expectTabs(page, pinned, hosts);

      await page.reload();
      await waitForSignedIn(page);
      expect(await readKey(page, key)).toBe(stored);
      await expectTabs(page, pinned, hosts);
      await catalog(page);
      await expect(page.getByTestId('agent-tool-pin-dayflow')).toBeChecked();
    } finally {
      if (original !== undefined && page.url().startsWith('rhythm://app/')) {
        await writeKey(page, foreignKey, null);
        await writeKey(page, key, original);
        expect(await readKey(page, key)).toBe(original);
      }
    }
  });

  test(hostTitle, async ({ page, packaged }) => {
    // Bug caught: a missing host still offers a pin or a dead tab, or its absence rewrites the saved
    // preference so the companion's tab never comes back once the host is present again.
    test.setTimeout(600_000);
    const { manifest } = owner();
    const key = `rhythm.agent-tools.pins.${manifest.ownerUserId}`;
    const previous = process.env.RHYTHM_HERMES_ENABLED;
    let live = page;
    let original: string | null | undefined;
    let disabledLaunch = false;
    expectOwnedEngineRestart(); // two deliberate packaged.restart() relaunches
    const relaunch = async () => {
      live = await packaged.restart();
      await waitForSignedIn(live);
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    };
    try {
      await catalog(live);
      original = await readKey(live, key);
      expect(await available(live, 'hermes'), 'UNVERIFIED: the Hermes host must be wired on a normal launch').toBe(true);
      await live.getByTestId('agent-tools-reset-pins').click();
      await live.getByTestId('agent-tool-pin-dayflow').click();
      const saved = JSON.stringify([...DEFAULTS, 'dayflow']);
      expect(await readKey(live, key)).toBe(saved);
      await expect.poll(() => tabs(live, 'hermes')).toBe(1);

      // The only product-supported way a host goes missing: launch with Hermes disabled.
      process.env.RHYTHM_HERMES_ENABLED = '0';
      disabledLaunch = true;
      await relaunch();
      await catalog(live);
      await expect(live.getByTestId('agent-tool-hermes')).toContainText('Not available in this version of Rhythm.');
      await expect(live.getByTestId('agent-tool-pin-hermes')).toBeDisabled();
      await expect.poll(() => tabs(live, 'hermes'), { message: 'a missing host has no tab even while pinned' }).toBe(0);
      await expect.poll(() => tabs(live, 'dayflow')).toBe(1);
      expect(await readKey(live, key), 'a missing host must not rewrite the saved pins').toBe(saved);

      if (previous === undefined) delete process.env.RHYTHM_HERMES_ENABLED; else process.env.RHYTHM_HERMES_ENABLED = previous;
      disabledLaunch = false;
      await relaunch();
      await catalog(live);
      await expect(live.getByTestId('agent-tool-pin-hermes')).toBeEnabled();
      await expect(live.getByTestId('agent-tool-pin-hermes')).toBeChecked();
      await expect.poll(() => tabs(live, 'hermes'), { message: 'the host returned, so its saved pin shows a tab again' }).toBe(1);
      expect(await readKey(live, key)).toBe(saved);
    } finally {
      if (disabledLaunch) {
        if (previous === undefined) delete process.env.RHYTHM_HERMES_ENABLED; else process.env.RHYTHM_HERMES_ENABLED = previous;
        await relaunch();
      }
      if (original !== undefined && live.url().startsWith('rhythm://app/')) {
        await writeKey(live, key, original);
        expect(await readKey(live, key)).toBe(original);
      }
    }
  });
}

unverified(switchTitle, () => {
  throw new Error('UNVERIFIED: the fixture issues one synthetic actor and logout cannot sign a different identity back in (Google OAuth is refused for the actor), so an in-app account switch cannot be driven; storage scoping per identity key is covered by the foreign-key case above');
});
