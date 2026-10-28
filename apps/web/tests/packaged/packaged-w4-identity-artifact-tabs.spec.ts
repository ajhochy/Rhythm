// Live-artifact tab preferences are per identity across a second signed-in identity.
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ObservedApi, localRows } from './feature-test';
import { identities, restoreIdentityA, switchIdentity, type Identity } from './helpers/w4-identity-switch';

const title = '[AI GAP:live-artifact-viewer-and-sharing] artifact tab preferences belong to the signed-in identity: B never restores A\'s tabs, B\'s tabs persist only for B, and A gets its own tabs back after switching again @tier:no-model';
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
type Me = { user: { id: number; artifactTabIds: string[] }; workspace: { id: number } };

const api = (identity: Identity) => new ObservedApi(API, { authorization: `Bearer ${identity.token}` });
const tab = (page: Page, id: string) => page.locator(`[role="tab"][data-artifact-id="${id}"]`);

async function createArtifact(identity: Identity, workspaceId: number, artifactTitle: string, marker: string) {
  const bundle = { html: `<!doctype html><html><head><title>${artifactTitle}</title></head><body><main id="owned-marker">${marker}</main></body></html>`, css: '', js: '' };
  const response = await api(identity).fetch('/live-artifacts', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'html', title: artifactTitle, workspaceId, visibility: 'private', bundle, state: {} }) });
  expect(response.status, `POST /live-artifacts as ${identity.name}`).toBe(201);
  const created = await response.json() as { id: string; ownerUserId: number };
  expect(created.ownerUserId).toBe(identity.userId);
  return created.id;
}

/** Open through the real deep link; the dashboard adds the tab and persists the identity's preference. */
async function openTab(page: Page, identity: Identity, id: string, artifactTitle: string) {
  await page.goto(`rhythm://app/index.html#/dashboard?artifactId=${id}`);
  await expect(tab(page, id)).toHaveAttribute('aria-label', artifactTitle);
  await expect.poll(async () => (await api(identity).json<Me>('/auth/me')).user.artifactTabIds, { message: `${identity.name}'s tab preference` })
    .toContain(id);
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: tab restore reads a renderer-cached or globally stored tab list instead of the signed-in user's
  // server record, so B reopens A's private artifact tabs (or A inherits B's) after an account switch.
  test.setTimeout(420_000);
  const { A, B, manifest } = identities();
  const nonce = randomUUID();
  const titleA = `[smoke] w4 tabs A ${nonce}`;
  const titleB = `[smoke] w4 tabs B ${nonce}`;
  const owned = new Map<string, { title: string; owner: number }>();
  const errors: unknown[] = [];
  let tabsA: string[] | undefined;
  try {
    const meA = await api(A).json<Me>('/auth/me');
    tabsA = meA.user.artifactTabIds;
    const idA = await createArtifact(A, meA.workspace.id, titleA, `a-${nonce}`);
    owned.set(idA, { title: titleA, owner: A.userId });
    await openTab(page, A, idA, titleA);

    let live = await switchIdentity(packaged, 'B');
    const meB = await api(B).json<Me>('/auth/me');
    expect(meB.user.artifactTabIds, 'B starts with its own (empty) tab preference').not.toContain(idA);
    await live.goto('rhythm://app/index.html#/dashboard');
    await expect(live.locator('#main-content')).toBeVisible();
    await expect(tab(live, idA), 'A\'s artifact tab must not restore for B').toHaveCount(0);
    const idB = await createArtifact(B, meB.workspace.id, titleB, `b-${nonce}`);
    owned.set(idB, { title: titleB, owner: B.userId });
    await openTab(live, B, idB, titleB);
    const stored = (id: number) => JSON.parse(String(localRows('SELECT artifact_tab_ids_json FROM users WHERE id=?', id)[0]?.artifact_tab_ids_json)) as string[];
    expect(stored(A.userId), 'B\'s tab must not be written into A\'s preference').not.toContain(idB);
    expect(stored(A.userId)).toContain(idA);

    live = await switchIdentity(packaged, 'A');
    await live.goto('rhythm://app/index.html#/dashboard');
    await expect(tab(live, idA), 'A\'s own tab restores for A').toHaveAttribute('aria-label', titleA);
    await expect(tab(live, idB), 'B\'s tab must not restore for A').toHaveCount(0);
    expect(stored(B.userId), 'B\'s tab preference persists for B').toContain(idB);
  } finally {
    let live: Page | undefined;
    try { live = await restoreIdentityA(packaged); } catch (error) { errors.push(error); }
    try {
      // Restore A's exact pre-test preference through its own API first, so no UI state can strand A's tab.
      // (The old UI close clicked a tab that the always-mounted, hidden dashboard still held after a relaunch
      // landed on Agents: count() saw it, click() timed out, and the throw skipped this restore and the row cleanup,
      // leaking A's tab into every later spec that requires an empty preference.)
      if (tabsA !== undefined) {
        const response = await api(A).fetch('/users/me/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ artifactTabIds: tabsA }) });
        expect(response.status).toBe(200);
      }
      // The mounted dashboard keeps its seeded tabs in memory and would re-persist them on the next tab change:
      // leave any #/dashboard?artifactId= deep link first (a reload would reopen it), then reload so it re-reads.
      if (live) {
        await live.goto('rhythm://app/index.html#/tools/agent-tools');
        await live.reload();
        await expect(live.locator('#main-content')).toBeVisible({ timeout: 30_000 });
      }
      if (tabsA !== undefined) expect((await api(A).json<Me>('/auth/me')).user.artifactTabIds, 'A\'s tab preference is restored exactly').toEqual(tabsA);
    } catch (error) { errors.push(error); }
    try {
      // B's session ended with the switch, so reset B's exact preference row.
      const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: boolean }) => any;
      const db = new Database(manifest.dbPath, { fileMustExist: true });
      try {
        db.pragma('foreign_keys = ON');
        db.transaction(() => {
          for (const row of db.prepare('SELECT id,title,owner_user_id FROM live_artifacts WHERE title IN (?,?)').all(titleA, titleB))
            owned.set(row.id, { title: row.title, owner: row.owner_user_id });
          const b = db.prepare('SELECT artifact_tab_ids_json AS tabs FROM users WHERE id=?').get(B.userId);
          if (b) {
            const tabs = JSON.parse(b.tabs) as string[];
            if (tabs.some(id => !owned.has(id))) throw new Error('Refusing to rewrite a foreign tab preference for B');
            db.prepare('UPDATE users SET artifact_tab_ids_json=? WHERE id=? AND artifact_tab_ids_json=?').run('[]', B.userId, b.tabs);
          }
          for (const [id, row] of owned) {
            const current = db.prepare('SELECT title,owner_user_id FROM live_artifacts WHERE id=?').get(id);
            if (!current) continue;
            if (current.title !== row.title || current.owner_user_id !== row.owner || ![A.userId, B.userId].includes(row.owner))
              throw new Error('Refusing foreign artifact cleanup');
            if (db.prepare('SELECT id FROM users WHERE artifact_tab_ids_json LIKE ?').all(`%${id}%`).length)
              throw new Error('Refusing hard cleanup while an artifact tab remains');
            if (db.prepare('SELECT count(*) n FROM live_artifact_collaborators WHERE artifact_id=?').get(id).n !== 0)
              throw new Error('Refusing hard cleanup of shared artifact');
            db.prepare('DELETE FROM live_artifact_bundle_revisions WHERE artifact_id=?').run(id);
            db.prepare('DELETE FROM live_artifact_state_revisions WHERE artifact_id=?').run(id);
            db.prepare('DELETE FROM live_artifact_contents WHERE artifact_id=?').run(id);
            if (db.prepare('DELETE FROM live_artifacts WHERE id=? AND owner_user_id=? AND title=?').run(id, row.owner, row.title).changes !== 1)
              throw new Error('Exact hard cleanup failed');
          }
        })();
      } finally { db.close(); }
      for (const id of owned.keys()) {
        const legacy = path.join(manifest.fixtureRoot, 'live-artifacts', id);
        const stat = lstatSync(legacy, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || realpathSync(legacy) !== legacy)
          throw new Error('Refusing foreign legacy artifact directory');
        rmSync(legacy, { recursive: true });
      }
      expect(localRows('SELECT id FROM live_artifacts WHERE title IN (?,?)', titleA, titleB)).toEqual([]);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'identity artifact-tab cleanup failed');
  }
});
