import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { test as unverified, type Locator, type Page } from '@playwright/test';
import { test, expect, API, ObservedApi, assertResponse, expectedRevision, localRows, reloadJsonFor, responseFor } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

// These are browser-generated synthetic fixtures, not provider-generated output.
// Provider provenance, audio, MP4/Quick Look posters and service outages remain PARTIAL.
type Design = { id: string; title: string; provider: string; artifactType: string; artifactUrl: string | null; thumbnailUrl: string | null; folderId: string | null; sessionId: string | null };
type Folder = { id: string; name: string };
type Source = { title: string; file: string; bytes: Buffer; stat: Stats; id?: string };
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Electron's CDP keeps no body for a response the renderer consumed into a blob, and the app CSP's connect-src
// (correctly) refuses fetch(blob:). So observe each Blob handed to the native URL.createObjectURL and hash the exact
// Blob behind the viewer's src. The wrapper only records; the product's own URL is still created and returned.
type ShownBlobs = Window & { __rhythmShownBlobs?: Map<string, Blob> };
async function observeShownBlobs(page: Page) {
  await page.addInitScript(() => {
    const state = window as ShownBlobs;
    if (state.__rhythmShownBlobs) return;
    const shown = state.__rhythmShownBlobs = new Map<string, Blob>();
    const native = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (object: Blob | MediaSource) => {
      const url = native(object);
      if (object instanceof Blob) shown.set(url, object);
      return url;
    };
  });
}

async function shownHash(media: Locator): Promise<string> {
  await expect(media).toHaveAttribute('src', /^blob:/);
  const bytes = await media.evaluate(async element => {
    const blob = (window as ShownBlobs).__rhythmShownBlobs?.get((element as HTMLImageElement | HTMLVideoElement).src);
    if (!blob) throw new Error('viewer src is not a Blob created through URL.createObjectURL in this document');
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  return hash(Buffer.from(bytes));
}

async function openGallery(page: Page) {
  expect(manifestPath, 'UNVERIFIED: disposable synthetic actor manifest required').toBeTruthy();
  const manifest = readQualificationFixture(manifestPath!, expectedRevision).manifest;
  expect(manifest.syntheticActor).toBeDefined();
  await observeShownBlobs(page);
  await page.goto('rhythm://app/index.html#/tools/gallery');
  await page.getByTestId('tool-page-gallery').waitFor({ state: 'visible' });
  const { response } = await reloadJsonFor<Design[]>(page, '/agent-designs');
  await assertResponse(response, 'GET', '/agent-designs', 200);
  expect(new URL(response.url()).origin).toBe(API);
  const auth = response.request().headers().authorization;
  expect(Boolean(auth), 'real Gallery request must carry synthetic actor auth').toBe(true);
  const api = ObservedApi.from(response);
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me')).toMatchObject({
    user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email },
  });
  return { api, auth, root: manifest.fixtureRoot as string };
}

async function syntheticMedia(page: Page, nonce: string) {
  return page.evaluate(async (label) => {
    // Native canvas/MediaRecorder create actual encoded bytes; no production API or player is replaced.
    const canvas = document.createElement('canvas');
    canvas.width = 128; canvas.height = 72;
    const context = canvas.getContext('2d');
    if (!context || typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined'
      || !MediaRecorder.isTypeSupported('video/webm;codecs=vp8')) {
      throw new Error('UNVERIFIED: packaged Chromium requires native canvas capture and VP8 recording');
    }
    const paint = (frame: number) => {
      context.fillStyle = '#14b4dc'; context.fillRect(0, 0, 64, 72);
      context.fillStyle = '#dc2d64'; context.fillRect(64, 0, 64, 72);
      context.fillStyle = '#ffffff'; context.fillRect(40 + frame % 30, 25, 8, 8);
      context.fillStyle = '#000000'; context.font = '9px monospace'; context.fillText(label, 2, 66);
    };
    paint(0);
    const image = Array.from(new Uint8Array(await (await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Canvas PNG encoding failed')), 'image/png'))).arrayBuffer()));
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const chunks: Blob[] = [];
    let timer: number | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = window.setTimeout(() => reject(new Error('Native media recording timed out')), 5_000);
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onerror = () => { window.clearTimeout(deadline); reject(new Error('Native media recording failed')); };
        recorder.onstop = () => { window.clearTimeout(deadline); resolve(); };
        let frame = 0;
        recorder.start();
        timer = window.setInterval(() => {
          paint(++frame);
          if (frame === 12) { window.clearInterval(timer); recorder.stop(); }
        }, 100);
      });
      const video = Array.from(new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer()));
      if (video.length <= 64) throw new Error('Native recording produced no playable media');
      return { image, video };
    } finally {
      window.clearInterval(timer);
      if (recorder.state !== 'inactive') recorder.stop();
      stream.getTracks().forEach(track => track.stop());
    }
  }, nonce.slice(0, 20));
}

class OwnedSyntheticGallery {
  readonly nonce = randomUUID();
  readonly prefix = `[smoke] synthetic gallery ${this.nonce}`;
  readonly sources: Source[] = [];
  readonly folderNames = [`${this.prefix} folder`, `${this.prefix} renamed`];
  folderId?: string;
  constructor(readonly api: ObservedApi, readonly root: string) {}

  async create(kind: 'image' | 'video' | 'corrupt', bytes: Buffer) {
    let studio = this.root;
    for (const part of ['home', 'Downloads', 'Rhythm Studio']) {
      studio = join(studio, part);
      if (!lstatSync(studio, { throwIfNoEntry: false })) mkdirSync(studio, { mode: 0o700 });
      const stat = lstatSync(studio);
      expect(stat?.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()
        && (stat.mode & 0o077) === 0 && realpathSync(studio) === studio).toBe(true);
    }
    const file = join(studio, `[smoke]-synthetic-gallery-${this.nonce}-${kind}.${kind === 'image' ? 'png' : 'webm'}`);
    writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    const source: Source = { title: `${this.prefix} ${kind}`, file, bytes, stat: lstatSync(file)! };
    this.sources.push(source); // Preserve ownership even if the POST acknowledgement is lost.
    const created = await this.api.fetch('/agent-designs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: source.title, provider: 'smoke', localPath: file }) });
    expect(created.status).toBe(201);
    const design = await created.json() as Design;
    source.id = design.id;
    expect(design).toMatchObject({ id: expect.any(String), title: source.title, provider: 'smoke', sessionId: null,
      artifactType: kind === 'image' ? 'png' : 'webm', artifactUrl: `/agent-designs/${design.id}/artifact`,
      thumbnailUrl: kind === 'image' ? `/agent-designs/${design.id}/artifact` : null });
    expect(localRows('SELECT id,title,provider,file_path,session_id FROM agent_designs WHERE id=?', design.id)).toEqual([
      { id: design.id, title: source.title, provider: 'smoke', file_path: file, session_id: null },
    ]);
    return design;
  }

  verify(source: Source) {
    const stat = lstatSync(source.file, { throwIfNoEntry: false });
    expect(stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.uid === process.getuid?.()
      && stat.dev === source.stat.dev && stat.ino === source.stat.ino && stat.size === source.bytes.length
      && hash(readFileSync(source.file)) === hash(source.bytes), 'refuse to touch replaced or foreign media').toBe(true);
  }

  repair(design: Design, bytes: Buffer) {
    const source = this.sources.find(item => item.id === design.id)!;
    this.verify(source);
    writeFileSync(source.file, bytes, { flag: 'w' });
    source.bytes = bytes;
    this.verify(source);
  }

  async cleanup() {
    const failures: unknown[] = [];
    for (const source of this.sources) {
      try {
        const rows = localRows('SELECT id,title,provider,file_path FROM agent_designs WHERE title=?', source.title);
        expect(rows.length).toBeLessThanOrEqual(1);
        for (const row of rows) {
          expect(row).toMatchObject({ title: source.title, provider: 'smoke', file_path: source.file });
          if (source.id) expect(row.id).toBe(source.id);
          expect(await this.api.json<Design>(`/agent-designs/${row.id}`)).toMatchObject({ id: row.id, title: source.title, provider: 'smoke' });
          expect((await this.api.fetch(`/agent-designs/${row.id}`, { method: 'DELETE' })).status).toBe(204);
        }
        expect(localRows('SELECT id FROM agent_designs WHERE title=?', source.title)).toEqual([]);
      } catch (error) { failures.push(error); }
      try {
        this.verify(source); // Gallery DELETE must leave source bytes intact.
        unlinkSync(source.file);
        expect(lstatSync(source.file, { throwIfNoEntry: false })).toBeUndefined();
      } catch (error) { failures.push(error); }
    }
    try {
      const folders = await this.api.json<Folder[]>('/agent-designs/folders');
      for (const folder of folders.filter(row => this.folderNames.includes(row.name))) {
        if (this.folderId) expect(folder.id).toBe(this.folderId);
        expect(localRows('SELECT id FROM agent_designs WHERE folder_id=?', folder.id)).toEqual([]);
        expect((await this.api.fetch(`/agent-designs/folders/${folder.id}`, { method: 'DELETE' })).status).toBe(204);
      }
      expect((await this.api.json<Design[]>('/agent-designs')).filter(row => this.sources.some(source => source.title === row.title))).toEqual([]);
      expect((await this.api.json<Folder[]>('/agent-designs/folders')).filter(row => this.folderNames.includes(row.name))).toEqual([]);
      expect(localRows('SELECT id FROM agent_design_folders WHERE name IN (?,?)', ...this.folderNames)).toEqual([]);
    } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Nonce-owned synthetic Gallery cleanup failed');
  }
}

async function openAsset(page: Page, design: Design, auth: string) {
  await page.getByTestId(`design-${design.id}`).click();
  await expect(page.getByTestId('gallery-detail')).toContainText(design.title);
  const pending = page.waitForResponse(response => response.request().method() === 'GET'
    && new URL(response.url()).origin === API && new URL(response.url()).pathname === `/agent-designs/${design.id}/artifact`
    && new URL(response.url()).searchParams.has('viewerRequest'));
  void pending.catch(() => {});
  await page.getByTestId(`gallery-open-${design.id}`).click();
  const asset = await pending;
  await assertResponse(asset, 'GET', `/agent-designs/${design.id}/artifact`, 200);
  expect(asset.request().headers().authorization === auth, 'viewer must use the same authenticated actor as the real catalog').toBe(true);
  await expect(page.getByTestId('gallery-viewer').getByRole('heading', { level: 2 })).toHaveText(design.title);
  return asset;
}

async function assertImage(image: Locator) {
  await expect(image).toBeVisible();
  expect(await image.evaluate(async element => {
    const img = element as HTMLImageElement;
    await img.decode();
    const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 72;
    const context = canvas.getContext('2d')!; context.drawImage(img, 0, 0);
    return { width: img.naturalWidth, height: img.naturalHeight, pixel: Array.from(context.getImageData(4, 4, 1, 1).data), blob: img.currentSrc.startsWith('blob:') };
  })).toEqual({ width: 128, height: 72, pixel: [20, 180, 220, 255], blob: true });
}

async function assertPlayback(video: Locator) {
  await expect(video).toBeVisible();
  await expect(video).toHaveAttribute('controls', '');
  await video.evaluate(async element => {
    const player = element as HTMLVideoElement;
    player.muted = true;
    if (player.ended) player.currentTime = 0;
    await player.play();
  });
  await expect.poll(() => video.evaluate(element => {
    const player = element as HTMLVideoElement;
    return player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && player.currentTime > 0.1 && !player.error;
  })).toBe(true);
  const decoded = await video.evaluate(element => {
    const player = element as HTMLVideoElement;
    const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 72;
    const context = canvas.getContext('2d')!; context.drawImage(player, 0, 0);
    return { width: player.videoWidth, height: player.videoHeight, blob: player.currentSrc.startsWith('blob:'), pixel: Array.from(context.getImageData(4, 4, 1, 1).data) };
  });
  expect(decoded).toMatchObject({ width: 128, height: 72, blob: true });
  // VP8 is lossy; the fixture's cyan corner must still be recognizable in a decoded frame.
  expect(Math.abs(decoded.pixel[0] - 20)).toBeLessThan(15);
  expect(Math.abs(decoded.pixel[1] - 180)).toBeLessThan(15);
  expect(Math.abs(decoded.pixel[2] - 220)).toBeLessThan(15);
}

const titles = [
  '[AI Gallery gap] synthetic generated image/video authenticate, decode and survive folder deletion @tier:no-model',
  '[AI Gallery gap] real corrupt video is isolated and repaired bytes play on retry @tier:no-model',
];
if (!manifestPath) {
  for (const title of titles) unverified(title, () => {
    // Bug: an unowned operator profile could otherwise be used to create and delete Gallery fixtures.
    throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required');
  });
} else {
  test(titles[0], async ({ page }) => {
    // Bug: wrong authenticated bytes, inert video players or folder deletion can lose the selected deliverable.
    const { api, auth, root } = await openGallery(page);
    const owned = new OwnedSyntheticGallery(api, root);
    try {
      const media = await syntheticMedia(page, owned.nonce);
      const image = await owned.create('image', Buffer.from(media.image));
      const video = await owned.create('video', Buffer.from(media.video));
      await reloadJsonFor<Design[]>(page, '/agent-designs');
      await openAsset(page, image, auth);
      expect(await shownHash(page.getByTestId('gallery-viewer-image'))).toBe(hash(Buffer.from(media.image)));
      await assertImage(page.getByTestId('gallery-viewer-image'));
      await page.getByTestId('gallery-viewer-close').click();
      await openAsset(page, video, auth);
      expect(await shownHash(page.getByTestId('gallery-viewer-video'))).toBe(hash(Buffer.from(media.video)));
      await assertPlayback(page.getByTestId('gallery-viewer-video'));
      await page.getByTestId('gallery-viewer-close').click();

      await page.getByTestId('gallery-folder-new').click();
      await page.getByTestId('gallery-folder-new-input').fill(owned.folderNames[0]);
      const creating = responseFor(page, 'POST', '/agent-designs/folders');
      await page.getByTestId('gallery-folder-new-input').press('Enter');
      const created = await creating;
      await assertResponse(created, 'POST', '/agent-designs/folders', 201);
      const folder = await created.json() as Folder;
      owned.folderId = folder.id;
      expect(folder).toMatchObject({ id: expect.any(String), name: owned.folderNames[0] });
      const moving = responseFor(page, 'PATCH', `/agent-designs/${video.id}`);
      await page.getByTestId('gallery-move-select').selectOption(folder.id);
      await assertResponse(await moving, 'PATCH', `/agent-designs/${video.id}`, 200);
      expect(await api.json<Design>(`/agent-designs/${video.id}`)).toMatchObject({ id: video.id, folderId: folder.id });
      await page.getByTestId(`gallery-folder-menu-${folder.id}`).click();
      await page.getByTestId(`gallery-folder-rename-${folder.id}`).click();
      await page.getByTestId('gallery-folder-rename-input').fill(owned.folderNames[1]);
      const renaming = responseFor(page, 'PATCH', `/agent-designs/folders/${folder.id}`);
      await page.getByTestId('gallery-folder-rename-input').press('Enter');
      await assertResponse(await renaming, 'PATCH', `/agent-designs/folders/${folder.id}`, 200);
      const reloaded = await reloadJsonFor<Folder[]>(page, '/agent-designs/folders');
      expect(reloaded.body).toContainEqual(expect.objectContaining({ id: folder.id, name: owned.folderNames[1] }));
      await page.getByTestId(`gallery-folder-${folder.id}`).getByRole('button').first().click();
      await expect(page.getByTestId(`design-${video.id}`)).toBeVisible();
      await expect(page.getByTestId(`design-${image.id}`)).toHaveCount(0);
      await page.getByTestId(`gallery-folder-menu-${folder.id}`).click();
      await page.getByTestId(`gallery-folder-delete-${folder.id}`).click();
      await expect(page.getByTestId('gallery-confirm-text')).toHaveText('Its 1 item moves to Unfiled.');
      await page.getByTestId('gallery-confirm').getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(await api.json<Design>(`/agent-designs/${video.id}`)).toMatchObject({ folderId: folder.id });
      expect(await api.json<Folder[]>('/agent-designs/folders')).toContainEqual(expect.objectContaining({ id: folder.id, name: owned.folderNames[1] }));
      await page.getByTestId(`gallery-folder-menu-${folder.id}`).click();
      await page.getByTestId(`gallery-folder-delete-${folder.id}`).click();
      const deleting = responseFor(page, 'DELETE', `/agent-designs/folders/${folder.id}`);
      await page.getByTestId('gallery-confirm-delete').click();
      await assertResponse(await deleting, 'DELETE', `/agent-designs/folders/${folder.id}`, 204);
      await reloadJsonFor<Design[]>(page, '/agent-designs');
      await expect(page.getByTestId(`gallery-folder-${folder.id}`)).toHaveCount(0);
      await page.getByTestId('gallery-folder-unfiled').getByRole('button').click();
      for (const design of [image, video]) {
        await expect(page.getByTestId(`design-${design.id}`)).toBeVisible();
        expect(await api.json<Design>(`/agent-designs/${design.id}`)).toMatchObject({ id: design.id, title: design.title, folderId: null });
        expect(localRows('SELECT folder_id FROM agent_designs WHERE id=?', design.id)).toEqual([{ folder_id: null }]);
      }
      for (const source of owned.sources) owned.verify(source);
      await openAsset(page, video, auth);
      await assertPlayback(page.getByTestId('gallery-viewer-video'));
      await page.getByTestId('gallery-viewer-close').click();
    } finally { await owned.cleanup(); }
  });

  test(titles[1], async ({ page }) => {
    // Bug: a genuine decoder failure can poison healthy neighbors or leave retry reading stale corrupt bytes.
    const { api, auth, root } = await openGallery(page);
    const owned = new OwnedSyntheticGallery(api, root);
    try {
      const media = await syntheticMedia(page, owned.nonce);
      const image = await owned.create('image', Buffer.from(media.image));
      const corrupt = await owned.create('corrupt', Buffer.from(media.video).subarray(0, 64));
      await reloadJsonFor<Design[]>(page, '/agent-designs');
      await openAsset(page, corrupt, auth);
      const failure = page.getByTestId('page-state-media-error');
      await expect(failure).toBeVisible();
      await expect(failure).toHaveAttribute('role', 'alert');
      await expect(failure).toContainText('Deliverable could not be played');
      await expect(page.getByTestId('gallery-viewer-retry')).toBeEnabled();
      await page.getByTestId('gallery-viewer-close').click();
      await openAsset(page, image, auth);
      await assertImage(page.getByTestId('gallery-viewer-image'));
      await expect(failure).toHaveCount(0);
      await page.getByTestId('gallery-viewer-close').click();
      const failedAsset = await openAsset(page, corrupt, auth);
      await expect(failure).toBeVisible();
      owned.repair(corrupt, Buffer.from(media.video));
      const retrying = page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).origin === API && new URL(response.url()).pathname === `/agent-designs/${corrupt.id}/artifact`
        && new URL(response.url()).searchParams.has('viewerRequest'));
      void retrying.catch(() => {});
      await page.getByTestId('gallery-viewer-retry').click();
      const retry = await retrying;
      await assertResponse(retry, 'GET', `/agent-designs/${corrupt.id}/artifact`, 200);
      expect(new URL(retry.url()).searchParams.get('viewerRequest')).not.toBe(new URL(failedAsset.url()).searchParams.get('viewerRequest'));
      expect(retry.request().headers().authorization === auth).toBe(true);
      expect(await shownHash(page.getByTestId('gallery-viewer-video'))).toBe(hash(Buffer.from(media.video)));
      await expect(failure).toHaveCount(0);
      await assertPlayback(page.getByTestId('gallery-viewer-video'));
      await page.getByTestId('gallery-viewer-close').click();
    } finally { await owned.cleanup(); }
  });
}
