// Wave-4 live-artifact sharing against the real artifact store and the packaged dashboard tabs; nothing is routed.
// A second workspace member is seeded straight into the disposable fixture DB: the fixture signs in exactly one
// actor, so the other person exists only as a directory row (and, for the denial case, as an artifact owner).
// Per-identity tab preferences across a second signed-in identity stay out of scope here (no second bearer).
import { createHash, randomUUID } from 'node:crypto';
import type { Page, Response } from '@playwright/test';
import { test, expect, expectOwnedApiErrorLine, assertResponse, localRows, responseFor } from './feature-test';
import { hardDeleteOwnedLiveArtifact, privateActor, restoreArtifactTabs, writableDb, type Manifest } from './helpers/w2-research-owned';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
type Member = { id: number; name: string; email: string; workspaceId: number };

async function workspaceOf() {
  const { api, manifest } = privateActor();
  const me = await api.json<{ user: { id: number; artifactTabIds: string[] }; workspace: { id: number } }>('/auth/me');
  // Suite invariant: the actor starts with no artifact tabs. A leftover id here is an earlier spec's cleanup leak
  // (2026-10-28: packaged-w4-identity-artifact-tabs left its A tab); cleanup below keeps it untouched.
  expect(me.user, 'the actor must start with an empty artifact tab preference').toMatchObject({ id: manifest.ownerUserId, artifactTabIds: [] });
  return me.workspace.id;
}

/** A nonce-named second member of the actor's own workspace (a directory row only; it never signs in). */
function seedMember(manifest: Manifest, workspaceId: number, label: string): Member {
  const name = `[smoke] w4 ${label}`;
  const email = `w4-${label.replace(/[^a-z0-9]/gi, '-')}@example.invalid`;
  const db = writableDb(manifest);
  try {
    return db.transaction(() => {
      expect(db.prepare('SELECT id FROM users WHERE email=? OR name=?').all(email, name)).toEqual([]);
      const id = Number(db.prepare('INSERT INTO users (name,email) VALUES (?,?) RETURNING id').get(name, email)?.id);
      expect(Number.isSafeInteger(id) && id > 0 && id !== manifest.ownerUserId).toBe(true);
      db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, 'staff');
      return { id, name, email, workspaceId };
    })();
  } finally { db.close(); }
}

/** Exact removal of a seeded member; refuses while any artifact or collaborator row still names it. */
function removeMember(manifest: Manifest, member: Member) {
  const db = writableDb(manifest);
  try {
    db.transaction(() => {
      if (db.prepare('SELECT 1 FROM live_artifacts WHERE owner_user_id=? OR updated_by_user_id=?').all(member.id, member.id).length
        || db.prepare('SELECT 1 FROM live_artifact_collaborators WHERE user_id=?').all(member.id).length)
        throw new Error('refusing to remove a member still referenced by an artifact');
      db.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').run(member.workspaceId, member.id);
      if (db.prepare('DELETE FROM users WHERE id=? AND name=? AND email=?').run(member.id, member.name, member.email).changes !== 1)
        throw new Error('exact seeded member cleanup failed');
    })();
  } finally { db.close(); }
  expect(localRows('SELECT id FROM users WHERE id=?', member.id)).toEqual([]);
}

async function openTab(page: Page, id: string) {
  const prefs = responseFor(page, 'PATCH', '/users/me/preferences');
  await page.goto(`rhythm://app/index.html#/dashboard?artifactId=${id}`);
  await assertResponse(await prefs, 'PATCH', '/users/me/preferences', 200);
  return page.locator(`[data-testid="live-artifact-surface"][data-artifact-id="${id}"]`);
}

/** The existing tab-preference trap: clear the server preference, then reload so the shell re-reads it. */
async function clearTabs(page: Page, ids: Set<string>, failures: unknown[]) {
  const { api } = privateActor();
  await page.goto('rhythm://app/index.html#/tasks').catch(error => failures.push(error));
  try { await restoreArtifactTabs(api, ids); } catch (error) { failures.push(error); }
  await page.reload().catch(error => failures.push(error));
}

test('[AI GAP:live-artifact-viewer-and-sharing] a collaborator added and removed in the Sharing dialog persists across reloads in the real store @tier:no-model', async ({ page }) => {
  // Regression caught: the Sharing dialog showing a collaborator that never reached live_artifact_collaborators
  // (optimistic local state only), an added collaborator lost on reload, or a Remove that clears the list but
  // leaves the durable grant behind (a silent lingering share).
  test.setTimeout(150_000);
  const { api, manifest } = privateActor();
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const title = `[smoke] w4 artifact sharing ${nonce}`;
  const ids = new Set<string>();
  let member: Member | undefined;
  try {
    const workspaceId = await workspaceOf();
    const bundle = { html: `<!doctype html><html><body><main id="out">${title}</main></body></html>`, css: '', js: '' };
    const created = await api.fetch('/live-artifacts', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'html', title, workspaceId, visibility: 'private', bundle, state: {} }) });
    expect(created.status).toBe(201);
    const id = (await created.json() as { id: string }).id;
    ids.add(id);
    member = seedMember(manifest, workspaceId, `collaborator ${nonce}`);

    const surface = await openTab(page, id);
    await expect(surface.getByTestId('live-artifact-frame')).toHaveAttribute('sandbox', 'allow-scripts');
    await surface.getByRole('button', { name: 'Sharing', exact: true }).click();
    const dialog = page.getByTestId('live-artifact-sharing');
    const patched = responseFor(page, 'PATCH', `/live-artifacts/${id}`);
    await dialog.getByLabel('Visibility').selectOption('shared');
    await assertResponse(await patched, 'PATCH', `/live-artifacts/${id}`, 200);
    await dialog.getByRole('searchbox', { name: 'Search workspace users' }).fill(member.name);
    const added = responseFor(page, 'POST', `/live-artifacts/${id}/collaborators`);
    await dialog.getByRole('option', { name: member.name, exact: true }).click();
    const post = await added;
    await assertResponse(post, 'POST', `/live-artifacts/${id}/collaborators`, 201);
    expect(post.request().postDataJSON()).toEqual({ userId: member.id });
    await expect(dialog.getByRole('button', { name: `Remove ${member.name}`, exact: true })).toBeVisible();
    expect(localRows('SELECT user_id,added_by_user_id FROM live_artifact_collaborators WHERE artifact_id=?', id))
      .toEqual([{ user_id: member.id, added_by_user_id: manifest.ownerUserId }]);
    expect(localRows('SELECT visibility FROM live_artifacts WHERE id=?', id)).toEqual([{ visibility: 'shared' }]);
    await page.keyboard.press('Escape');

    // A fresh document re-reads the grant from the store, not from the dialog's memory.
    const reopen = async (expected: Array<{ userId: number }>) => {
      await page.reload();
      const tab = page.locator(`[role="tab"][data-artifact-id="${id}"]`);
      await expect(tab, 'the owner\'s tab survives the reload').toHaveAttribute('aria-label', title);
      await tab.click();
      await expect(surface).toContainText('· shared');
      const listed = responseFor(page, 'GET', `/live-artifacts/${id}/collaborators`);
      await surface.getByRole('button', { name: 'Sharing', exact: true }).click();
      const response = await listed;
      await assertResponse(response, 'GET', `/live-artifacts/${id}/collaborators`, 200);
      expect(await response.json()).toEqual(expected);
      expect(await api.json(`/live-artifacts/${id}/collaborators`)).toEqual(expected);
    };
    await reopen([{ userId: member.id }]);
    const remove = dialog.getByRole('button', { name: `Remove ${member.name}`, exact: true });
    await expect(remove, 'the persisted collaborator is listed by name after reload').toBeVisible();
    const deleted = responseFor(page, 'DELETE', `/live-artifacts/${id}/collaborators/${member.id}`);
    await remove.click();
    await assertResponse(await deleted, 'DELETE', `/live-artifacts/${id}/collaborators/${member.id}`, 204);
    await expect(remove).toHaveCount(0);
    expect(localRows('SELECT user_id FROM live_artifact_collaborators WHERE artifact_id=?', id)).toEqual([]);
    await page.keyboard.press('Escape');

    await reopen([]);
    await expect(dialog.getByRole('button', { name: `Remove ${member.name}`, exact: true }), 'a removed grant must not come back').toHaveCount(0);
    expect(localRows('SELECT visibility,deleted_at FROM live_artifacts WHERE id=?', id)).toEqual([{ visibility: 'shared', deleted_at: null }]);
    await page.keyboard.press('Escape');
  } finally {
    const failures: unknown[] = [];
    // A failed run can leave the grant; revoke only this nonce member's row through the owner route.
    for (const id of ids) if (member && localRows('SELECT 1 FROM live_artifact_collaborators WHERE artifact_id=? AND user_id=?', id, member.id).length) {
      try { expect((await api.fetch(`/live-artifacts/${id}/collaborators/${member.id}`, { method: 'DELETE' })).status).toBe(204); }
      catch (error) { failures.push(error); }
    }
    await clearTabs(page, ids, failures);
    for (const id of ids) {
      try { await hardDeleteOwnedLiveArtifact(api, manifest, id, [title]); } catch (error) { failures.push(error); }
    }
    if (member) { try { removeMember(manifest, member); } catch (error) { failures.push(error); } }
    if (failures.length) throw new AggregateError(failures, 'Nonce-owned live artifact sharing cleanup failed');
  }
});

test('[AI GAP:live-artifact-viewer-and-sharing] another member\'s private or unshared artifact opened by id is refused, shows unavailable without its content, and closes cleanly @tier:no-model', async ({ page }) => {
  // Regression caught: canRead letting a workspace member read another member's private artifact (or a 'shared'
  // one they were never granted), the renderer showing the foreign title/bundle, a mutation route skipping the
  // owner check, or a denied tab that cannot be closed and keeps reappearing from the saved preference.
  test.setTimeout(150_000);
  const { api, manifest } = privateActor();
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const secret = `W4-FOREIGN-SECRET-${nonce}`;
  const foreign = [
    { id: randomUUID(), title: `[smoke] w4 foreign private ${nonce}`, visibility: 'private' },
    { id: randomUUID(), title: `[smoke] w4 foreign unshared ${nonce}`, visibility: 'shared' },
  ];
  const tabs = new Set(foreign.map(row => row.id));
  const observed: Response[] = [];
  const onResponse = (response: Response) => {
    const url = new URL(response.url());
    if (foreign.some(row => url.pathname.startsWith(`/live-artifacts/${row.id}`))) observed.push(response);
  };
  const owner = manifest.ownerUserId;
  const denied = (method: string, path: string) => expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND ${method} ${path} — Live artifact not found { authUserId: ${owner} }`);
  let member: Member | undefined;
  let seeded = false;
  try {
    const workspaceId = await workspaceOf();
    member = seedMember(manifest, workspaceId, `foreign owner ${nonce}`);
    const bundle = { html: `<!doctype html><html><body><main id="out">${secret}</main></body></html>`, css: '', js: '' };
    const bundleBody = JSON.stringify(bundle);
    const stateBody = JSON.stringify({ secret });
    const db = writableDb(manifest);
    try {
      db.transaction(() => {
        for (const row of foreign) {
          db.prepare(`INSERT INTO live_artifacts (id,type,title,owner_user_id,workspace_id,visibility,current_bundle_revision,current_bundle_hash,
            current_state_revision,current_state_hash,declared_capabilities_json,updated_by_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(row.id, 'html', row.title, member!.id, workspaceId, row.visibility, 1, sha(bundleBody), 1, sha(stateBody), '[]', member!.id);
          db.prepare('INSERT INTO live_artifact_bundle_revisions (artifact_id,revision,hash,actor_user_id) VALUES (?,?,?,?)').run(row.id, 1, sha(bundleBody), member!.id);
          db.prepare('INSERT INTO live_artifact_state_revisions (artifact_id,revision,hash,actor_user_id) VALUES (?,?,?,?)').run(row.id, 1, sha(stateBody), member!.id);
          db.prepare('INSERT INTO live_artifact_contents (artifact_id,kind,hash,body) VALUES (?,?,?,?)').run(row.id, 'bundle', sha(bundleBody), bundleBody);
          db.prepare('INSERT INTO live_artifact_contents (artifact_id,kind,hash,body) VALUES (?,?,?,?)').run(row.id, 'state', sha(stateBody), stateBody);
        }
      })();
      seeded = true;
    } finally { db.close(); }

    // Every read and owner route refuses as not-found (no existence oracle), for both foreign shapes.
    for (const row of foreign) {
      const base = `/live-artifacts/${row.id}`;
      for (const [method, path, body] of [['GET', base, undefined], ['GET', `${base}/render`, undefined], ['GET', `${base}/collaborators`, undefined],
        ['PATCH', base, { visibility: 'organization' }], ['PUT', `${base}/state`, { expectedStateRevision: 1, state: { taken: nonce } }],
        ['POST', `${base}/collaborators`, { userId: owner }], ['DELETE', base, undefined]] as const) {
        denied(method, path);
        const response = await api.fetch(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        expect(response.status, `${method} ${path} on a foreign artifact`).toBe(404);
        const text = await response.text();
        expect(text).not.toContain(secret);
        expect(text).not.toContain(row.title);
      }
    }
    const catalog = await api.json<Array<{ id: string }>>(`/live-artifacts?type=html&search=${encodeURIComponent(nonce)}`);
    expect(catalog.map(row => row.id), 'the picker catalog must not list a foreign artifact').toEqual([]);

    // UI: the user follows a link to the private one (the same entry the research magazine uses).
    page.on('response', onResponse);
    const [target] = foreign;
    const surface = await openTab(page, target.id);
    await expect(surface.getByText('This live artifact is unavailable.', { exact: true })).toBeVisible();
    await expect(surface.getByTestId('live-artifact-frame')).toHaveCount(0);
    await expect(surface.getByRole('button', { name: 'Sharing', exact: true })).toHaveCount(0);
    const html = await page.content();
    expect(html).not.toContain(secret);
    expect(html).not.toContain(target.title);

    // The saved preference restores it as an unavailable placeholder, never as the foreign artifact.
    await page.reload();
    const placeholder = `Unavailable artifact ${target.id.slice(0, 8)}`;
    const tab = page.locator(`[role="tab"][data-artifact-id="${target.id}"]`);
    await expect(tab).toHaveAttribute('aria-label', placeholder);
    await tab.click();
    await expect(surface.getByText('This live artifact is unavailable.', { exact: true })).toBeVisible();
    await expect(surface.getByTestId('live-artifact-frame')).toHaveCount(0);
    expect(await page.content()).not.toContain(secret);

    // Closing it clears the durable preference; a further reload brings nothing back.
    const saved = responseFor(page, 'PATCH', '/users/me/preferences');
    await page.getByRole('button', { name: `Close ${placeholder}`, exact: true }).click();
    const patch = await saved;
    await assertResponse(patch, 'PATCH', '/users/me/preferences', 200);
    expect(patch.request().postDataJSON()).toEqual({ artifactTabIds: [] });
    await expect(tab).toHaveCount(0);
    expect((await api.json<{ user: { artifactTabIds: string[] } }>('/auth/me')).user.artifactTabIds).toEqual([]);
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Dashboard', exact: true })).toBeVisible();
    await expect(page.locator(`[role="tab"][data-artifact-id="${target.id}"]`)).toHaveCount(0);

    page.off('response', onResponse);
    // The renderer only ever read the artifact (never rendered or mutated it), and every read was refused.
    expect(observed.map(response => `${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`))
      .toEqual(observed.map(() => `GET /live-artifacts/${target.id} 404`));
    expect(observed.length).toBeGreaterThanOrEqual(2);
    // The refusals changed nothing in the foreign owner's rows.
    for (const row of foreign) expect(localRows('SELECT owner_user_id,visibility,current_state_revision,deleted_at FROM live_artifacts WHERE id=?', row.id))
      .toEqual([{ owner_user_id: member.id, visibility: row.visibility, current_state_revision: 1, deleted_at: null }]);
    expect(localRows(`SELECT count(*) AS n FROM live_artifact_collaborators WHERE artifact_id IN (?,?)`, ...foreign.map(row => row.id))).toEqual([{ n: 0 }]);
  } finally {
    page.off('response', onResponse);
    // Permit exactly the refusals the renderer was seen to receive (one API error line each).
    for (const response of observed) if (response.status() === 404)
      denied(response.request().method(), new URL(response.url()).pathname);
    const failures: unknown[] = [];
    await clearTabs(page, tabs, failures);
    if (seeded && member) {
      try {
        const db = writableDb(manifest);
        try {
          db.transaction(() => {
            for (const row of foreign) {
              const current = db.prepare('SELECT title,owner_user_id FROM live_artifacts WHERE id=?').get(row.id);
              if (current?.title !== row.title || current?.owner_user_id !== member!.id) throw new Error('refusing changed foreign artifact ownership');
              if (db.prepare('SELECT id FROM users WHERE artifact_tab_ids_json LIKE ?').all(`%${row.id}%`).length) throw new Error('a tab still names the foreign artifact');
              db.prepare('DELETE FROM live_artifact_collaborators WHERE artifact_id=?').run(row.id);
              db.prepare('DELETE FROM live_artifact_bundle_revisions WHERE artifact_id=?').run(row.id);
              db.prepare('DELETE FROM live_artifact_state_revisions WHERE artifact_id=?').run(row.id);
              db.prepare('DELETE FROM live_artifact_contents WHERE artifact_id=?').run(row.id);
              if (db.prepare('DELETE FROM live_artifacts WHERE id=? AND owner_user_id=? AND title=?').run(row.id, member!.id, row.title).changes !== 1)
                throw new Error('exact foreign artifact cleanup failed');
            }
          })();
        } finally { db.close(); }
      } catch (error) { failures.push(error); }
    }
    if (member) { try { removeMember(manifest, member); } catch (error) { failures.push(error); } }
    if (failures.length) throw new AggregateError(failures, 'Seeded foreign live artifact cleanup failed');
  }
});
