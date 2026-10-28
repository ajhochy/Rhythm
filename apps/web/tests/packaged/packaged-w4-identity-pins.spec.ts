// Companion pins follow the signed-in identity across an in-app account switch.
import { test as unverified, type Page } from '@playwright/test';
import { test, expect } from './feature-test';
import { identities, restoreIdentityA, switchIdentity } from './helpers/w4-identity-switch';

const title = '[AI GAP:agent-tools-catalog-and-pins] pins follow the signed-in identity across an in-app account switch @tier:no-model';
// Tool id → nav key (Shell.tsx: bot-crossing renders as `colony`); see packaged-w2-providers-tools.spec.ts.
const NAV: Record<string, string> = { hermes: 'hermes', 'bot-crossing': 'colony', 'open-design': 'open-design', dayflow: 'dayflow' };
const DEFAULTS = ['hermes', 'bot-crossing', 'open-design'];

const key = (userId: number) => `rhythm.agent-tools.pins.${userId}`;
const tabs = async (page: Page, id: string) => await page.getByTestId(`nav-${NAV[id]}`).count() + await page.getByTestId(`nav-${NAV[id]}-overflow`).count();
const available = async (page: Page, id: string) => await page.getByTestId(`agent-tool-${id}`).getByText('Not available in this version of Rhythm.').count() === 0;
const readKey = (page: Page, name: string) => page.evaluate(item => window.localStorage.getItem(item), name);
const writeKey = (page: Page, name: string, value: string | null) => page.evaluate(({ item, value }) => {
  if (value === null) window.localStorage.removeItem(item); else window.localStorage.setItem(item, value);
  window.dispatchEvent(new CustomEvent('rhythm:agent-tool-pins-changed', { detail: { key: item } }));
}, { item: name, value });

async function catalog(page: Page) {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
}

async function expectTabs(page: Page, pinned: string[], hosts: string[]) {
  for (const id of Object.keys(NAV))
    await expect.poll(() => tabs(page, id), { message: `tab ${id}` }).toBe(hosts.includes(id) && pinned.includes(id) ? 1 : 0);
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: after signing out and in as someone else the Shell keeps the previous identity's pin set (a pin
  // cache keyed to the first identity, or a key read once at mount), B's pin edits overwrite A's saved pins, or
  // switching back does not restore A's own tabs.
  test.setTimeout(420_000);
  const { A, B } = identities();
  let originalA: string | null | undefined;
  let originalB: string | null | undefined;
  try {
    await catalog(page);
    originalA = await readKey(page, key(A.userId));
    originalB = await readKey(page, key(B.userId));
    const hosts: string[] = [];
    for (const id of Object.keys(NAV)) if (await available(page, id)) hosts.push(id);
    expect(hosts, 'UNVERIFIED: the Dayflow host must be wired').toContain('dayflow');
    const removable = DEFAULTS.find(id => hosts.includes(id));
    if (!removable) throw new Error('UNVERIFIED: no default companion host is wired');

    // A: defaults plus Dayflow.
    await page.getByTestId('agent-tools-reset-pins').click();
    await page.getByTestId('agent-tool-pin-dayflow').click();
    await expect(page.getByTestId('agent-tool-pin-dayflow')).toBeChecked();
    const pinsA = [...DEFAULTS, 'dayflow'];
    expect(JSON.parse((await readKey(page, key(A.userId)))!)).toEqual(pinsA);
    await expectTabs(page, pinsA, hosts);
    // B starts from the defaults, never from A's choice.
    await writeKey(page, key(B.userId), null);

    let live = await switchIdentity(packaged, 'B');
    await catalog(live);
    await expect(live.getByTestId('agent-tool-pin-dayflow'), 'A\'s Dayflow pin must not follow the account switch').not.toBeChecked();
    await expectTabs(live, DEFAULTS, hosts);
    await live.getByTestId(`agent-tool-pin-${removable}`).click();
    await expect(live.getByTestId(`agent-tool-pin-${removable}`)).not.toBeChecked();
    const pinsB = DEFAULTS.filter(id => id !== removable);
    expect(JSON.parse((await readKey(live, key(B.userId)))!)).toEqual(pinsB);
    expect(JSON.parse((await readKey(live, key(A.userId)))!), 'B\'s edit must not rewrite A\'s saved pins').toEqual(pinsA);
    await expectTabs(live, pinsB, hosts);

    live = await switchIdentity(packaged, 'A');
    await catalog(live);
    await expect(live.getByTestId('agent-tool-pin-dayflow')).toBeChecked();
    await expect(live.getByTestId(`agent-tool-pin-${removable}`)).toBeChecked();
    await expectTabs(live, pinsA, hosts);
    expect(JSON.parse((await readKey(live, key(B.userId)))!), 'B\'s pins persist for B').toEqual(pinsB);
  } finally {
    const live = await restoreIdentityA(packaged);
    if (originalA !== undefined && live.url().startsWith('rhythm://app/')) {
      await writeKey(live, key(A.userId), originalA);
      await writeKey(live, key(B.userId), originalB ?? null);
      expect(await readKey(live, key(A.userId))).toBe(originalA);
    }
  }
});
