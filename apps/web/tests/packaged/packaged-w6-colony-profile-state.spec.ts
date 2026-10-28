// COLONY-04: the per-profile Colony state (archived / viewed / project overrides under profiles/<key>/state) stays with
// its identity across an in-app account switch, read and written through the actual pinned scene's owned-state channel.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { API, expect, test } from './feature-test';
import { identities, restoreIdentityA, switchIdentity } from './helpers/w4-identity-switch';
import { colonyScene, withColonyMode } from './helpers/w2-companions-fixture';
import { readSceneState, removeOwnedStateKeys, writeSceneState, type ColonyState } from './helpers/w4-companions-colony-state';
import { profileKeyFor } from '../../../electron/src/colony-preferences.mjs';

const title = '[AI GAP:COLONY-04] an account switch keeps per-profile Colony state with its identity: B\'s fresh scene sees none of A\'s archived, viewed or project-override marks, B\'s own marks land only in B\'s profile state, and A gets exactly its own state back @tier:no-model';

type Marks = { archived: string; viewed: string; project: string };

/** Save `marks` into the live state through the scene, retrying only when the scene itself saved in between. */
async function saveMarks(scene: Page, marks: Marks, at: number) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const base = await readSceneState(scene);
    const archivedAt = (base.archivedAt && typeof base.archivedAt === 'object' ? base.archivedAt : {}) as Record<string, number>;
    const next: ColonyState = {
      ...base,
      archived: [...base.archived.filter(id => id !== marks.archived), marks.archived],
      archivedAt: { ...archivedAt, [marks.archived]: at },
      viewedAt: { ...base.viewedAt, [marks.viewed]: at },
      projectOverrides: { ...base.projectOverrides, [marks.project]: `group-${marks.project.slice(-8)}` },
    };
    const saved = await writeSceneState(scene, next, base.updatedAt);
    if ('updatedAt' in saved) return;
    expect(saved.error, 'only a concurrent scene save may refuse the owned write').toMatch(/^\[colony:state_conflict\] /);
  }
  throw new Error('Colony owned-state save kept conflicting');
}

/** Which of `marks` the given state holds. */
function held(state: ColonyState, marks: Marks) {
  return {
    archived: state.archived.includes(marks.archived),
    viewed: Object.hasOwn(state.viewedAt ?? {}, marks.viewed),
    project: Object.hasOwn(state.projectOverrides ?? {}, marks.project),
  };
}
const ALL = { archived: true, viewed: true, project: true };
const NONE = { archived: false, viewed: false, project: false };

const enableColony = (page: Page) => page.evaluate(async () => {
  const bridge = (window as any).rhythmShell?.colonyView;
  if (!bridge) throw new Error('UNVERIFIED: Colony bridge is absent — requires a packaged Rhythm build with colonyView.');
  return (await bridge.setEnabled(true)).enabled as boolean;
});

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: after a switch the Colony worker still reads (or the host still writes) the signed-out identity's
  // state directory, so B sees A's archived/viewed/override marks or B's save lands in A's colony.json; or A's state
  // is not re-read after switching back (A's marks lost, or B's marks shown to A).
  test.setTimeout(420_000);
  const { A, B, userDataPath } = identities();
  const profileDir = (userId: number) => path.join(userDataPath, 'colony', 'profiles', profileKeyFor(API, String(userId))!);
  const stateA = path.join(profileDir(A.userId), 'state', 'colony.json');
  const dirB = profileDir(B.userId);
  const stateB = path.join(dirB, 'state', 'colony.json');
  const exists = (target: string) => lstat(target).then(() => true, () => false);
  const sha = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
  const nonce = randomUUID().slice(0, 8);
  const mine = (who: string): Marks => ({ archived: `rhythm:w6-${who}-${nonce}-archived`, viewed: `rhythm:w6-${who}-${nonce}-viewed`, project: `project:w6-${who}-${nonce}` });
  const marksA = mine('a');
  const marksB = mine('b');
  const errors: unknown[] = [];
  let wroteA = false;
  let createdB = false;
  try {
    expect(await exists(dirB), 'UNVERIFIED: identity B already has a Colony profile — requires a fresh fixture').toBe(false);
    await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    expect(await page.evaluate(async () => (await (window as any).rhythmShell.colonyView.getStatus()).enabled), 'UNVERIFIED: the fixture must enable Bot Crossing for identity A').toBe(true);

    // A's marks, written through A's own scene into A's profile state.
    await withColonyMode(page, 'scene', async () => {
      const scene = await colonyScene(page);
      await saveMarks(scene, marksA, 1_700_000_000_101);
      wroteA = true;
      expect(held(await readSceneState(scene), marksA)).toEqual(ALL);
    });
    const diskA = JSON.parse(await readFile(stateA, 'utf8')) as ColonyState;
    expect(held(diskA, marksA), 'A\'s marks must be durable in A\'s own profile state').toEqual(ALL);
    const hashA = await sha(stateA);

    let live = await switchIdentity(packaged, 'B');
    createdB = true;
    await live.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    expect(await enableColony(live), 'identity B enables its own Bot Crossing').toBe(true);
    await withColonyMode(live, 'scene', async () => {
      const scene = await colonyScene(live);
      expect(held(await readSceneState(scene), marksA), 'B\'s scene must not see A\'s archived, viewed or override marks').toEqual(NONE);
      await saveMarks(scene, marksB, 1_700_000_000_202);
      const after = await readSceneState(scene);
      expect(held(after, marksB)).toEqual(ALL);
      expect(held(after, marksA), 'B\'s save must not resurrect A\'s marks').toEqual(NONE);
    });
    const diskB = JSON.parse(await readFile(stateB, 'utf8')) as ColonyState;
    expect({ own: held(diskB, marksB), foreign: held(diskB, marksA) }, 'B\'s marks persist only in B\'s profile state').toEqual({ own: ALL, foreign: NONE });
    expect(await sha(stateA), 'B\'s save must not touch A\'s state file').toBe(hashA);

    live = await switchIdentity(packaged, 'A');
    // Checked before A's scene reopens: an open scene may save its own bookkeeping, which is not the switch's doing.
    expect(await sha(stateA), 'the switches must not rewrite A\'s state').toBe(hashA);
    await withColonyMode(live, 'scene', async () => {
      const scene = await colonyScene(live);
      const back = await readSceneState(scene);
      expect({ own: held(back, marksA), foreign: held(back, marksB) }, 'A gets exactly its own state back').toEqual({ own: ALL, foreign: NONE });
      expect(back.viewedAt[marksA.viewed]).toBe(1_700_000_000_101);
    });
  } finally {
    let live: Page | undefined;
    try { live = await restoreIdentityA(packaged); } catch (error) { errors.push(error); }
    try {
      if (live && wroteA) await withColonyMode(live, 'scene', async () => {
        await removeOwnedStateKeys(await colonyScene(live!), { archived: [marksA.archived], viewedAt: [marksA.viewed], projectOverrides: [marksA.project] });
      });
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
    if (errors.length) throw new AggregateError(errors, 'identity Colony state cleanup failed');
  }
});
