import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, ObservedApi, assertResponse, responseFor, reloadJsonFor, localRows, expectedRevision, API } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { OwnedGalleryMediaFixture, OwnedMissingGalleryFixture } from './private-gallery-fixture';
import { aiSurfaces, openAiSurface } from './ai-surfaces';

type Design = { id: string; title: string; provider: string; artifactUrl: string | null; thumbnailUrl: string | null; artifactType: string | null; folderId: string | null };
type Folder = { id: string; name: string };
type Project = { id: string; name: string; question: string; ownerUserId: number; archivedAt: string | null };
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
const pngSha = createHash('sha256').update(png).digest('hex');
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));

function privateManifest() {
  expect(manifestPath, 'UNVERIFIED: explicit disposable synthetic actor manifest required').toBeTruthy();
  const manifest = readQualificationFixture(manifestPath!, expectedRevision).manifest;
  expect(manifest.syntheticActor).toBeDefined();
  return manifest;
}

async function observedApi(page: import('@playwright/test').Page, route: string, collection: string) {
  await page.goto(`rhythm://app/index.html#/tools/${route}`);
  await page.getByTestId(`tool-page-${route}`).waitFor({ state: 'visible' });
  const { response } = await reloadJsonFor<unknown>(page, collection);
  await assertResponse(response, 'GET', collection, 200);
  const manifest = privateManifest();
  expect(new URL(response.url()).origin).toBe(API);
  expect(response.request().headers().authorization).toBe(`Bearer ${readFileSync(manifest.syntheticActor.tokenPath, 'utf8')}`);
  const api = ObservedApi.from(response);
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me')).toMatchObject({
    user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email },
  });
  return api;
}

function ownedStudio(root: string) {
  let dir = root;
  for (const name of ['home', 'Downloads', 'Rhythm Studio']) {
    dir = join(dir, name);
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat) throw new Error('Owned studio directory disappeared');
    expect(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()
      && (stat.mode & 0o077) === 0 && realpathSync(dir) === dir).toBe(true);
  }
  return dir;
}

class OwnedGallery {
  readonly nonce = randomUUID();
  readonly entries: Array<{ id?: string; title: string; file: string; stat: Stats }> = [];
  folder: Folder | null = null;
  constructor(readonly api: ObservedApi, readonly root: string) {}

  async create(suffix: string) {
    const title = `[smoke] gallery ${suffix} ${this.nonce}`;
    const file = join(ownedStudio(this.root), `[smoke]-gallery-${suffix}-${this.nonce}.png`);
    writeFileSync(file, png, { mode: 0o600, flag: 'wx' });
    const stat = lstatSync(file);
    if (!stat) throw new Error('Owned PNG disappeared after creation');
    const entry: { id?: string; title: string; file: string; stat: Stats } = { title, file, stat };
    this.entries.push(entry);
    const response = await this.api.fetch('/agent-designs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, provider: 'smoke', localPath: file }) });
    expect(response.status).toBe(201);
    const design = await response.json() as Design;
    expect(design).toMatchObject({ id: expect.any(String), title, artifactUrl: `/agent-designs/${design.id}/artifact` });
    entry.id = design.id;
    expect(localRows('SELECT id,title,provider,file_path FROM agent_designs WHERE id=?', design.id)).toMatchObject([
      { id: design.id, title, provider: 'smoke', file_path: file },
    ]);
    return design;
  }

  async createFolder() {
    const name = `[smoke] gallery folder ${this.nonce}`;
    const response = await this.api.fetch('/agent-designs/folders', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }) });
    expect(response.status).toBe(201);
    const folder = await response.json() as Folder;
    expect(folder).toMatchObject({ id: expect.any(String), name });
    this.folder = folder;
    return folder;
  }

  async cleanup() {
    try {
      for (const entry of this.entries) {
        const candidates = localRows('SELECT id,title,provider,file_path FROM agent_designs WHERE title=?', entry.title);
        expect(candidates.length).toBeLessThanOrEqual(1);
        for (const row of candidates) {
          expect(row).toMatchObject({ title: entry.title, provider: 'smoke', file_path: entry.file });
          if (entry.id) expect(row.id).toBe(entry.id);
          const design = await this.api.json<Design>(`/agent-designs/${row.id}`);
          expect(design).toMatchObject({ id: row.id, title: entry.title, provider: 'smoke' });
          const deleted = await this.api.fetch(`/agent-designs/${row.id}`, { method: 'DELETE' });
          expect(deleted.status).toBe(204);
        }
        expect(localRows('SELECT id FROM agent_designs WHERE title=?', entry.title)).toEqual([]);
      }
      const folders = localRows('SELECT id,name FROM agent_design_folders WHERE name LIKE ?', `%${this.nonce}%`);
      expect(folders.length).toBeLessThanOrEqual(1);
      if (folders.length === 1) {
        const folderId = String(folders[0].id);
        if (this.folder) expect(folderId).toBe(this.folder.id);
        const rows = localRows('SELECT id,name FROM agent_design_folders WHERE id=?', folderId);
        expect(rows).toMatchObject([{ id: folderId }]);
        expect(String(rows[0].name)).toContain(this.nonce);
        expect(localRows('SELECT id FROM agent_designs WHERE folder_id=?', folderId)).toEqual([]);
        const deleted = await this.api.fetch(`/agent-designs/folders/${folderId}`, { method: 'DELETE' });
        expect(deleted.status).toBe(204);
        expect(localRows('SELECT id FROM agent_design_folders WHERE id=?', folderId)).toEqual([]);
      }
    } finally {
      for (const entry of this.entries) {
        const stat = lstatSync(entry.file, { throwIfNoEntry: false });
        if (!stat) continue;
        expect(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()
          && stat.dev === entry.stat.dev && stat.ino === entry.stat.ino && stat.size === png.length
          && createHash('sha256').update(readFileSync(entry.file)).digest('hex') === pngSha).toBe(true);
        unlinkSync(entry.file);
      }
    }
  }
}

function projectLinks(id: string) {
  const tables = ['agent_research_project_runs', 'agent_research_jobs', 'agent_research_artifacts',
    'agent_research_curated_sources', 'agent_research_qa_links'];
  return tables.map(table => Number(localRows(`SELECT count(*) AS count FROM ${table} WHERE project_id=?`, id)[0].count));
}

async function cleanupProject(api: ObservedApi, ownerUserId: number, id: string, name: string, question: string) {
  const rows = localRows('SELECT id,owner_user_id,name,question,archived_at,magazine_artifact_id FROM agent_research_projects WHERE id=?', id);
  expect(rows).toMatchObject([{ id, owner_user_id: ownerUserId, name, question }]);
  const project = await api.json<Project>(`/agent-research/projects/${id}`);
  expect(project).toMatchObject({ id, ownerUserId, name, question });
  expect(await api.json<unknown[]>(`/agent-research/projects/${id}/runs`)).toEqual([]);
  if (!project.archivedAt) {
    const archived = await api.fetch(`/agent-research/projects/${id}/archive`, { method: 'POST' });
    expect(archived.status).toBe(200);
    expect((await archived.json() as Project).archivedAt).toBeTruthy();
  }
  expect(projectLinks(id)).toEqual([0, 0, 0, 0, 0]);
  expect(localRows('SELECT magazine_artifact_id FROM agent_research_projects WHERE id=?', id)).toMatchObject([{ magazine_artifact_id: null }]);
  // There is no project DELETE route. Remove only this archived, owner-confirmed, link-free row
  // from the wholly synthetic SQLite, under exact predicate guards in one transaction.
  const manifest = privateManifest();
  const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => {
    pragma(value: string): void;
    prepare(sql: string): { run(...args: unknown[]): { changes: number } };
    transaction<T>(fn: () => T): () => T;
    close(): void;
  };
  const db = new Database(manifest.dbPath, { fileMustExist: true });
  try {
    db.pragma('foreign_keys = ON');
    const deleted = db.transaction(() => db.prepare(`DELETE FROM agent_research_projects
      WHERE id=? AND owner_user_id=? AND name=? AND question=?
      AND archived_at IS NOT NULL AND magazine_artifact_id IS NULL`).run(id, ownerUserId, name, question))();
    expect(deleted.changes).toBe(1);
  } finally { db.close(); }
  expect(localRows('SELECT id FROM agent_research_projects WHERE id=?', id)).toEqual([]);
}

const titles = [
  '[AI Gallery] private image preview decodes and missing media remains inspectable @tier:no-model',
  '[AI Gallery] private policy-blocked video retains manual controls @tier:no-model',
  '[AI Gallery] private video playback recovers after corrupt media @tier:no-model',
  '[AI Gallery] private viewer releases late media URLs after navigation @tier:no-model',
  '[AI Gallery] private folder move/rename persists and catalog error recovers @tier:no-model',
  '[AI Research] private empty report inspector, archive, and catalog recovery persist @tier:no-model',
];
if (!manifestPath) {
  for (const title of titles) unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else {
  test(titles[0], async ({ page }) => {
    const manifest = privateManifest();
    const api = await observedApi(page, 'gallery', '/agent-designs');
    const owned = new OwnedGallery(api, manifest.fixtureRoot);
    const missingFixture = new OwnedMissingGalleryFixture(api);
    try {
      const available = await owned.create('available');
      const missing = await missingFixture.create();
      await page.reload();
      await page.getByTestId(`design-${available.id}`).click();
      const assetPending = responseFor(page, 'GET', `/agent-designs/${available.id}/artifact`);
      await page.getByTestId(`gallery-open-${available.id}`).click();
      const asset = await assetPending;
      await assertResponse(asset, 'GET', `/agent-designs/${available.id}/artifact`, 200);
      expect(asset.request().headers().authorization).toBe(`Bearer ${readFileSync(manifest.syntheticActor.tokenPath, 'utf8')}`);
      const direct = await api.fetch(`/agent-designs/${available.id}/artifact`);
      expect(direct.status).toBe(200);
      expect(createHash('sha256').update(Buffer.from(await direct.arrayBuffer())).digest('hex')).toBe(pngSha);
      const image = page.getByTestId('gallery-viewer-image');
      await expect(image).toBeVisible();
      expect(await image.evaluate(async element => {
        const img = element as HTMLImageElement;
        await img.decode();
        return [img.naturalWidth, img.naturalHeight, img.complete];
      })).toEqual([1, 1, true]);
      await page.getByTestId('gallery-viewer-close').click();
      await expect(image).toBeHidden();

      const { response: catalog, body: rows } = await reloadJsonFor<Design[]>(page, '/agent-designs');
      await assertResponse(catalog, 'GET', '/agent-designs', 200);
      expect(rows.find(row => row.id === missing.id)).toMatchObject({ artifactUrl: null, thumbnailUrl: null });
      await page.getByTestId(`design-${missing.id}`).click();
      await expect(page.getByTestId('gallery-detail')).toBeVisible();
      await expect(page.getByTestId(`gallery-open-${missing.id}`)).toBeDisabled();
      await expect(page.getByTestId(`gallery-open-${missing.id}`)).toHaveText('Deliverable unavailable');
      expect(await api.json<Design>(`/agent-designs/${missing.id}`)).toMatchObject({ id: missing.id, title: missing.title,
        artifactUrl: null, thumbnailUrl: null });
    } finally {
      try { await missingFixture.cleanup(); }
      finally { await owned.cleanup(); }
    }
  });

  // Regression caught: autoplay-policy and abort rejections replaced a valid video's manual controls with a fatal error panel.
  test(titles[1], async ({ page }) => {
    await page.addInitScript(() => {
      const state = window as Window & { __rw10GalleryNextPlayError?: string | null };
      state.__rw10GalleryNextPlayError = null;
      const nativePlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
        const next = state.__rw10GalleryNextPlayError;
        if (next && this.getAttribute('data-testid') === 'gallery-viewer-video') {
          state.__rw10GalleryNextPlayError = null;
          return Promise.reject(new DOMException('Autoplay was blocked.', next));
        }
        return nativePlay.call(this);
      };
    });
    const manifest = privateManifest();
    const api = await observedApi(page, 'gallery', '/agent-designs');
    const playable = new OwnedGalleryMediaFixture(api, 'playable');
    const assertPlayable = async (video: import('@playwright/test').Locator) => {
      const state = await video.evaluate(async (element) => {
        const player = element as HTMLVideoElement;
        await player.play();
        await new Promise(resolve => window.setTimeout(resolve, 100));
        return {
          controls: player.hasAttribute('controls'),
          errored: player.error !== null,
          progressed: player.currentTime > 0 || player.ended,
        };
      });
      expect(state).toMatchObject({ controls: true, errored: false, progressed: true });
    };
    try {
      const valid = await playable.create();
      await page.reload();

      for (const rejection of ['NotAllowedError', 'AbortError']) {
        await page.evaluate((next) => {
          const state = window as Window & { __rw10GalleryNextPlayError?: string | null };
          state.__rw10GalleryNextPlayError = next;
        }, rejection);
        const assetPending = responseFor(page, 'GET', `/agent-designs/${valid.id}/artifact`);
        await page.getByTestId(`gallery-open-${valid.id}`).click();
        const asset = await assetPending;
        await assertResponse(asset, 'GET', `/agent-designs/${valid.id}/artifact`, 200);
        expect(asset.request().headers().authorization).toBe(`Bearer ${readFileSync(manifest.syntheticActor.tokenPath, 'utf8')}`);
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const video = page.getByTestId('gallery-viewer-video');
        await expect(video).toBeVisible();
        await expect(video).toHaveAttribute('controls', '');
        await expect(page.getByTestId('page-state-media-error')).toHaveCount(0);
        await assertPlayable(video);
        await page.getByTestId('gallery-viewer-close').click();
        await expect(video).toBeHidden();
      }
    } finally { await playable.cleanup(); }
  });

  // Regression caught: a corrupt Gallery video left a broken player with no accessible retry or close recovery.
  test(titles[2], async ({ page }) => {
    await page.addInitScript(() => {
      const state = window as Window & { __rw10GalleryFailedVideoUrl?: string | null };
      state.__rw10GalleryFailedVideoUrl = null;
      document.addEventListener('error', (event) => {
        const target = event.target;
        if (target instanceof HTMLVideoElement && target.getAttribute('data-testid') === 'gallery-viewer-video')
          state.__rw10GalleryFailedVideoUrl = target.currentSrc || target.src;
      }, true);
    });
    const manifest = privateManifest();
    const api = await observedApi(page, 'gallery', '/agent-designs');
    const corrupt = new OwnedGalleryMediaFixture(api, 'truncated');
    const assertPlayable = async (video: import('@playwright/test').Locator) => {
      const state = await video.evaluate(async (element) => {
        const player = element as HTMLVideoElement;
        await new Promise<void>((resolve, reject) => {
          if (player.readyState >= HTMLMediaElement.HAVE_METADATA) { resolve(); return; }
          player.addEventListener('loadedmetadata', () => resolve(), { once: true });
          player.addEventListener('error', () => reject(new Error(`video error ${player.error?.code ?? 'unknown'}`)), { once: true });
        });
        await player.play();
        await new Promise(resolve => window.setTimeout(resolve, 100));
        return {
          controls: player.hasAttribute('controls'),
          duration: player.duration,
          errored: player.error !== null,
          progressed: player.currentTime > 0 || player.ended,
          src: player.currentSrc,
        };
      });
      expect(state).toMatchObject({ controls: true, errored: false, progressed: true });
      expect(state.duration).toBeGreaterThan(0);
      expect(state.src).toMatch(/^blob:/);
    };
    try {
      const invalid = await corrupt.create();
      await page.reload();

      await page.getByTestId(`design-${invalid.id}`).click();
      const invalidAssetPending = responseFor(page, 'GET', `/agent-designs/${invalid.id}/artifact`);
      await page.getByTestId(`gallery-open-${invalid.id}`).click();
      const invalidAsset = await invalidAssetPending;
      await assertResponse(invalidAsset, 'GET', `/agent-designs/${invalid.id}/artifact`, 200);
      expect(invalidAsset.request().headers().authorization).toBe(`Bearer ${readFileSync(manifest.syntheticActor.tokenPath, 'utf8')}`);
      const failure = page.getByTestId('page-state-media-error');
      await expect(failure).toBeVisible();
      await expect(failure).toHaveAttribute('role', 'alert');
      await expect(failure).toContainText('Deliverable could not be played');
      await expect(page.getByTestId('gallery-viewer-retry')).toBeEnabled();
      await expect(page.getByTestId('gallery-viewer-close')).toBeVisible();
      const failedUrl = await page.evaluate(() => {
        const state = window as Window & { __rw10GalleryFailedVideoUrl?: string | null };
        return state.__rw10GalleryFailedVideoUrl;
      });
      expect(failedUrl).toMatch(/^blob:/);
      expect(await page.evaluate(async (url) => {
        try {
          const response = await fetch(url);
          return response.ok ? `readable:${(await response.arrayBuffer()).byteLength}` : `status:${response.status}`;
        } catch { return 'revoked'; }
      }, failedUrl!)).toBe('revoked');

      corrupt.replaceWithPlayable();
      const retryAssetPending = responseFor(page, 'GET', `/agent-designs/${invalid.id}/artifact`);
      await page.getByTestId('gallery-viewer-retry').click();
      const retryAsset = await retryAssetPending;
      await assertResponse(retryAsset, 'GET', `/agent-designs/${invalid.id}/artifact`, 200);
      expect(retryAsset.request().headers().authorization).toBe(`Bearer ${readFileSync(manifest.syntheticActor.tokenPath, 'utf8')}`);
      await expect(failure).toBeHidden();
      const video = page.getByTestId('gallery-viewer-video');
      await expect(video).toBeVisible();
      await assertPlayable(video);
      await page.getByTestId('gallery-viewer-close').click();
      await expect(page.getByTestId('gallery-viewer')).toBeHidden();
    } finally { await corrupt.cleanup(); }
  });

  // Regression caught: navigating away during an asset fetch leaked the blob URL created after Gallery unmounted.
  test(titles[3], async ({ page }) => {
    await page.addInitScript(() => {
      const state = window as Window & { __rw10GalleryObjectUrls?: string[] };
      state.__rw10GalleryObjectUrls = [];
      const nativeCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = function (object: Blob | MediaSource) {
        const url = nativeCreateObjectURL.call(URL, object);
        state.__rw10GalleryObjectUrls!.push(url);
        return url;
      };
    });
    const api = await observedApi(page, 'gallery', '/agent-designs');
    const playable = new OwnedGalleryMediaFixture(api, 'playable');
    let releaseAsset: (() => void) | undefined;
    const assetReleased = new Promise<void>((resolve) => { releaseAsset = resolve; });
    let pattern: string | null = null;
    try {
      const design = await playable.create();
      await page.reload();
      const beforeOpenUrls = await page.evaluate(() => {
        const state = window as Window & { __rw10GalleryObjectUrls?: string[] };
        return state.__rw10GalleryObjectUrls?.length ?? 0;
      });
      let assetStatus: number | null = null;
      pattern = `**/agent-designs/${design.id}/artifact*`;
      await page.route(pattern, async (route) => {
        const response = await route.fetch();
        assetStatus = response.status();
        await assetReleased;
        await route.fulfill({ response });
      });
      await page.getByTestId(`gallery-open-${design.id}`).click();
      await expect.poll(() => assetStatus).toBe(200);
      await page.evaluate(() => { window.location.hash = '#/tools/tasks'; });
      await page.getByTestId('tool-page-tasks').waitFor({ state: 'visible' });
      releaseAsset?.();
      await expect.poll(() => page.evaluate((before) => {
        const state = window as Window & { __rw10GalleryObjectUrls?: string[] };
        return state.__rw10GalleryObjectUrls?.slice(before).at(-1) ?? null;
      }, beforeOpenUrls)).toMatch(/^blob:/);
      const lateUrl = await page.evaluate((before) => {
        const state = window as Window & { __rw10GalleryObjectUrls?: string[] };
        return state.__rw10GalleryObjectUrls?.slice(before).at(-1) ?? null;
      }, beforeOpenUrls);
      expect(await page.evaluate(async (url) => {
        try {
          const response = await fetch(url);
          return response.ok ? 'readable' : `status:${response.status}`;
        } catch { return 'revoked'; }
      }, lateUrl!)).toBe('revoked');
    } finally {
      releaseAsset?.();
      if (pattern) await page.unroute(pattern);
      await playable.cleanup();
    }
  });

  test(titles[4], async ({ page }) => {
    const manifest = privateManifest();
    const api = await observedApi(page, 'gallery', '/agent-designs');
    const owned = new OwnedGallery(api, manifest.fixtureRoot);
    try {
      const design = await owned.create('folder');
      const folder = await owned.createFolder();
      await page.reload();
      await page.getByTestId(`design-${design.id}`).click();
      const movePending = responseFor(page, 'PATCH', `/agent-designs/${design.id}`);
      await page.getByTestId('gallery-move-select').selectOption(folder.id);
      await assertResponse(await movePending, 'PATCH', `/agent-designs/${design.id}`, 200);
      expect(await api.json<Design>(`/agent-designs/${design.id}`)).toMatchObject({ id: design.id, folderId: folder.id });
      expect(localRows('SELECT folder_id FROM agent_designs WHERE id=?', design.id)).toMatchObject([{ folder_id: folder.id }]);
      const renamedName = `${folder.name} renamed`;
      const renamed = await api.fetch(`/agent-designs/folders/${folder.id}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: renamedName }) });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ id: folder.id, name: renamedName });
      const { response: folders, body: folderRows } = await reloadJsonFor<Folder[]>(page, '/agent-designs/folders');
      await assertResponse(folders, 'GET', '/agent-designs/folders', 200);
      expect(folderRows).toEqual(expect.arrayContaining([expect.objectContaining({ id: folder.id, name: renamedName })]));
      await expect(page.getByTestId(`gallery-folder-${folder.id}`)).toBeVisible();

      const surface = aiSurfaces.find((entry) => entry.slug === 'gallery')!;
      const workspace = page.getByTestId(`tool-page-${surface.slug}`);
      const catalogUrl = (url: URL) => url.origin === API && url.pathname === surface.endpoint && url.search === '';
      let injected = false;
      const handler = async (route: import('@playwright/test').Route) => {
        if (route.request().method() === 'GET') {
          injected = true;
          await route.fulfill({ status: 503, json: { error: { code: 'SMOKE_UNAVAILABLE', message: '[smoke] gallery catalog unavailable' } } });
        } else await route.fallback();
      };
      // Remount through Agent Tools and keep matching reads unavailable until the error is visible.
      await page.route(catalogUrl, handler);
      try {
        const failed = await openAiSurface(page, surface);
        await assertResponse(failed, 'GET', surface.endpoint, 503);
        expect(catalogUrl(new URL(failed.url()))).toBe(true);
        expect(injected).toBe(true);
        await expect(workspace.getByTestId('gallery-error')).toBeVisible();
      } finally { await page.unroute(catalogUrl, handler); }
      const recovered = await openAiSurface(page, surface);
      await assertResponse(recovered, 'GET', surface.endpoint, 200);
      expect(catalogUrl(new URL(recovered.url()))).toBe(true);
      const recoveredRows = await recovered.json() as Design[];
      expect(recoveredRows).toEqual(expect.arrayContaining([expect.objectContaining({ id: design.id, folderId: folder.id })]));
      await expect(workspace.getByTestId('gallery-error')).toHaveCount(0);
      await expect(workspace.getByTestId(`gallery-folder-${folder.id}`)).toContainText(renamedName);
      const recoveredDesign = workspace.getByTestId(`design-${design.id}`);
      await expect(recoveredDesign).toBeVisible();
      await recoveredDesign.click();
      await expect(workspace.getByTestId('gallery-move-select')).toHaveValue(folder.id);
    } finally { await owned.cleanup(); }
  });

  test(titles[5], async ({ page }) => {
    const manifest = privateManifest();
    const api = await observedApi(page, 'deep-research', '/agent-research/projects');
    const nonce = randomUUID();
    const name = `[smoke] research inspector ${nonce}`;
    const question = `[smoke] What does the empty private research report show for ${nonce}?`;
    let id: string | null = null;
    try {
      await page.getByTestId('research-new-project').click();
      const dialog = page.getByTestId('research-project-dialog');
      await dialog.getByLabel('Project name').fill(name);
      await dialog.getByLabel('Research question').fill(question);
      await dialog.getByTestId('research-lead-model').selectOption('');
      await dialog.getByTestId('research-researcher-model').selectOption('');
      const createdPending = responseFor(page, 'POST', '/agent-research/projects');
      await page.getByTestId('research-project-create').click();
      const created = await createdPending;
      await assertResponse(created, 'POST', '/agent-research/projects', 201);
      const project = await created.json() as Project;
      expect(project).toMatchObject({ id: expect.any(String), name, question, ownerUserId: manifest.ownerUserId });
      id = project.id;
      expect(localRows('SELECT id,owner_user_id,name,question FROM agent_research_projects WHERE id=?', id)).toMatchObject([
        { id, owner_user_id: manifest.ownerUserId, name, question },
      ]);
      await expect(page.getByTestId(`research-project-${id}`)).toBeVisible();
      await expect(page.getByText('No runs yet for this project.')).toBeVisible();
      expect(await api.json<unknown[]>(`/agent-research/projects/${id}/runs`)).toEqual([]);

      const archivePending = responseFor(page, 'POST', `/agent-research/projects/${id}/archive`);
      await page.getByTestId('research-archive').click();
      const archived = await archivePending;
      await assertResponse(archived, 'POST', `/agent-research/projects/${id}/archive`, 200);
      expect((await archived.json() as Project).archivedAt).toBeTruthy();
      expect((await api.json<Project[]>('/agent-research/projects')).some(row => row.id === id)).toBe(false);
      expect((await api.json<Project[]>('/agent-research/projects?includeArchived=true')).some(row => row.id === id)).toBe(true);

      const surface = aiSurfaces.find((entry) => entry.slug === 'deep-research')!;
      const workspace = page.getByTestId(`tool-page-${surface.slug}`);
      const catalogUrl = (url: URL) => url.origin === API && url.pathname === surface.endpoint && url.search === '';
      let injected = false;
      const handler = async (route: import('@playwright/test').Route) => {
        if (route.request().method() === 'GET') {
          injected = true;
          await route.fulfill({ status: 503, json: { error: { code: 'SMOKE_UNAVAILABLE', message: '[smoke] research catalog unavailable' } } });
        } else await route.fallback();
      };
      // Remount through Agent Tools and keep matching reads unavailable until the error is visible.
      await page.route(catalogUrl, handler);
      try {
        const failed = await openAiSurface(page, surface);
        await assertResponse(failed, 'GET', surface.endpoint, 503);
        expect(catalogUrl(new URL(failed.url()))).toBe(true);
        expect(injected).toBe(true);
        await expect(workspace.getByTestId('research-error')).toBeVisible();
      } finally { await page.unroute(catalogUrl, handler); }
      const recovered = await openAiSurface(page, surface);
      await assertResponse(recovered, 'GET', surface.endpoint, 200);
      expect(catalogUrl(new URL(recovered.url()))).toBe(true);
      const recoveredRows = await recovered.json() as Project[];
      expect(recoveredRows.some(row => row.id === id)).toBe(false);
      expect((await api.json<Project[]>('/agent-research/projects')).some(row => row.id === id)).toBe(false);
      await expect(workspace.getByRole('listbox', { name: 'Research projects', exact: true })).toHaveAttribute('aria-busy', 'false');
      await expect(workspace.getByTestId('research-error')).toHaveCount(0);
      await expect(workspace.getByTestId(`research-project-${id}`)).toHaveCount(0);
      expect((await api.json<Project[]>('/agent-research/projects?includeArchived=true')).find(row => row.id === id))
        .toMatchObject({ id, ownerUserId: manifest.ownerUserId, name, question, archivedAt: expect.any(String) });
    } finally {
      const candidates = localRows('SELECT id,owner_user_id,name,question FROM agent_research_projects WHERE owner_user_id=? AND name=? AND question=?',
        manifest.ownerUserId, name, question);
      expect(candidates.length).toBeLessThanOrEqual(1);
      if (candidates.length === 1) {
        if (id) expect(candidates[0].id).toBe(id);
        await cleanupProject(api, manifest.ownerUserId, String(candidates[0].id), name, question);
      }
    }
  });
}
