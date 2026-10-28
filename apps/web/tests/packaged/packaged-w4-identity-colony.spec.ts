// COLONY-04: an in-app account switch clears the scoped Bot Crossing (Colony) preferences and state.
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API } from './feature-test';
import { identities, restoreIdentityA, switchIdentity } from './helpers/w4-identity-switch';
import { profileKeyFor } from '../../../electron/src/colony-preferences.mjs';

const title = '[AI GAP:COLONY-04] an account switch clears scoped Bot Crossing preferences and state: identity B starts disabled with no sources, B\'s choice persists only in B\'s profile, and A gets its own back @tier:no-model';
type ColonyStatus = { enabled: boolean; sources: Array<{ id: string; enabled: boolean }> };

const status = (page: Page) => page.evaluate(async () => {
  const bridge = (window as any).rhythmShell?.colonyView;
  if (!bridge) throw new Error('UNVERIFIED: Colony bridge is absent — requires a packaged Rhythm build with colonyView.');
  return await bridge.getStatus();
}) as Promise<ColonyStatus>;

/** Open Bot Crossing in list-only mode (no WebGL scene needed). */
async function openColony(page: Page) {
  await page.evaluate(() => window.localStorage.setItem('colony.sceneUnavailable', '1'));
  await page.goto('rhythm://app/index.html#/colony');
  await expect(page.getByTestId('page-colony')).toBeVisible();
  await expect(page.getByText('Loading Bot Crossing settings…')).toHaveCount(0, { timeout: 30_000 });
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: the Colony host keeps the signed-out identity's profile (its enabled sources and inventory) for the
  // next identity, a write by B lands in A's preferences file, or A's profile is not re-read after switching back.
  test.setTimeout(420_000);
  const { A, B, userDataPath } = identities();
  const profileDir = (userId: number) => path.join(userDataPath, 'colony', 'profiles', profileKeyFor(API, String(userId))!);
  const prefsA = path.join(profileDir(A.userId), 'preferences.json');
  const dirB = profileDir(B.userId);
  const exists = (target: string) => lstat(target).then(() => true, () => false);
  const errors: unknown[] = [];
  let sceneFlag: string | null | undefined;
  let createdB = false;
  try {
    expect(await exists(dirB), 'UNVERIFIED: identity B already has a Colony profile — requires a fresh fixture').toBe(false);
    const bytesA = await readFile(prefsA);
    await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    sceneFlag = await page.evaluate(() => window.localStorage.getItem('colony.sceneUnavailable'));
    const before = await status(page);
    expect(before.enabled, 'UNVERIFIED: the fixture must enable Bot Crossing for identity A').toBe(true);
    expect(before.sources.filter(source => source.enabled).map(source => source.id)).toContain('rhythm');
    await openColony(page);
    await expect(page.getByText('Local read-only sources')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'See your local agent work in one place' })).toHaveCount(0);

    let live = await switchIdentity(packaged, 'B');
    createdB = true;
    await openColony(live);
    await expect(live.getByRole('heading', { name: 'See your local agent work in one place' }),
      'identity B must see the cleared, not-yet-enabled Bot Crossing').toBeVisible();
    const cleared = await status(live);
    expect(cleared.enabled).toBe(false);
    expect(cleared.sources.filter(source => source.enabled), 'A\'s enabled sources must not follow the switch').toEqual([]);
    await live.getByRole('button', { name: 'Enable Bot Crossing', exact: true }).click();
    await expect(live.getByText('Local read-only sources')).toBeVisible({ timeout: 30_000 });
    expect((await status(live)).enabled).toBe(true);
    expect(JSON.parse(await readFile(path.join(dirB, 'preferences.json'), 'utf8')), 'B\'s choice persists in B\'s own profile')
      .toMatchObject({ v: 1, enabled: true, sources: {} });
    expect((await readFile(prefsA)).equals(bytesA), 'B\'s write must not touch A\'s preferences').toBe(true);

    live = await switchIdentity(packaged, 'A');
    await openColony(live);
    await expect(live.getByRole('heading', { name: 'See your local agent work in one place' })).toHaveCount(0);
    await expect(live.getByText('Local read-only sources')).toBeVisible({ timeout: 30_000 });
    expect(await status(live), 'A gets exactly its own Bot Crossing profile back').toEqual(before);
    expect((await readFile(prefsA)).equals(bytesA)).toBe(true);
  } finally {
    let live: Page | undefined;
    try { live = await restoreIdentityA(packaged); } catch (error) { errors.push(error); }
    try {
      if (live && sceneFlag !== undefined) {
        await live.goto('rhythm://app/index.html#/tools/agent-tools');
        await live.evaluate(value => {
          if (value === null) window.localStorage.removeItem('colony.sceneUnavailable');
          else window.localStorage.setItem('colony.sceneUnavailable', value);
        }, sceneFlag);
      }
    } catch (error) { errors.push(error); }
    try {
      // Only B's own disposable profile directory, inside this fixture's Electron userData.
      if (createdB && await exists(dirB)) {
        const info = await lstat(dirB);
        if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dirB) !== dirB || !dirB.startsWith(`${userDataPath}/colony/profiles/`))
          throw new Error('Refusing to remove a foreign Colony profile');
        await rm(dirB, { recursive: true });
      }
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'identity Colony cleanup failed');
  }
});
