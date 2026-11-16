import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as unverified, type Locator, type Page, type Response } from '@playwright/test';
import { test, expect, expectOwnedApiErrorLine, API, ObservedApi, assertResponse, localRows, reloadJsonFor } from './feature-test';
import { assertOwnedPath, privateActor } from './helpers/w2-research-owned';

// Browser-encoded synthetic media, not provider-generated output: no safe paid media generation
// exists in the qualification fixture, so provider provenance stays outside this spec.
type Design = { id: string; title: string; provider: string; artifactType: string; artifactUrl: string | null; thumbnailUrl: string | null };
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const titles = {
  mp4: '[AI GAP:creative-gallery-media] owned MP4 renders its Quick Look poster and plays decoded audio and video @tier:no-model',
  outage: '[AI GAP:creative-gallery-media] a real backend asset failure is isolated from a healthy neighbour and recovers on retry @tier:no-model',
};

type ShownBlobs = Window & { __rhythmShownBlobs?: Map<string, Blob> };
async function observeShownBlobs(page: Page) {
  // Record (never replace) each Blob handed to the native URL.createObjectURL, to hash what a viewer shows.
  await page.addInitScript(() => {
    const state = window as ShownBlobs;
    if (state.__rhythmShownBlobs) return;
    const shown = state.__rhythmShownBlobs = new Map<string, Blob>();
    const native = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (object: Blob | MediaSource) => { const url = native(object); if (object instanceof Blob) shown.set(url, object); return url; };
  });
}
async function shownHash(media: Locator) {
  await expect(media).toHaveAttribute('src', /^blob:/);
  return sha(Buffer.from(await media.evaluate(async element => {
    const blob = (window as ShownBlobs).__rhythmShownBlobs?.get((element as HTMLImageElement).src);
    if (!blob) throw new Error('media src is not a Blob created in this document');
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  })));
}

async function openGallery(page: Page) {
  const actor = privateActor();
  await observeShownBlobs(page);
  await page.goto('rhythm://app/index.html#/tools/gallery');
  await page.getByTestId('tool-page-gallery').waitFor({ state: 'visible' });
  const { response } = await reloadJsonFor<Design[]>(page, '/agent-designs');
  await assertResponse(response, 'GET', '/agent-designs', 200);
  expect(response.request().headers().authorization).toBe(`Bearer ${actor.token}`);
  return { ...actor, api: ObservedApi.from(response) };
}

function studio(root: string) {
  let dir = root;
  for (const part of ['home', 'Downloads', 'Rhythm Studio']) {
    dir = join(dir, part);
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    assertOwnedPath(dir, root, 'directory');
  }
  return dir;
}

class OwnedDesigns {
  readonly nonce = randomUUID();
  readonly entries: Array<{ title: string; file: string; bytes: Buffer; id?: string }> = [];
  constructor(readonly api: ObservedApi, readonly root: string) {}
  async create(kind: string, extension: string, bytes: Buffer) {
    const file = join(studio(this.root), `[smoke]-w2-gallery-${this.nonce}-${kind}.${extension}`);
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    const entry: { title: string; file: string; bytes: Buffer; id?: string } = { title: `[smoke] w2 gallery ${this.nonce} ${kind}`, file, bytes };
    this.entries.push(entry); // Ownership survives a lost POST acknowledgement.
    const response = await this.api.fetch('/agent-designs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: entry.title, provider: 'smoke', localPath: file }) });
    expect(response.status).toBe(201);
    const design = await response.json() as Design;
    entry.id = design.id;
    expect(localRows('SELECT id,title,provider,file_path FROM agent_designs WHERE id=?', design.id))
      .toEqual([{ id: design.id, title: entry.title, provider: 'smoke', file_path: file }]);
    return design;
  }
  async cleanup() {
    const failures: unknown[] = [];
    for (const entry of this.entries) {
      try {
        for (const row of localRows('SELECT id,title,provider,file_path FROM agent_designs WHERE title=?', entry.title)) {
          expect(row).toMatchObject({ title: entry.title, provider: 'smoke', file_path: entry.file });
          if (entry.id) expect(row.id).toBe(entry.id);
          expect((await this.api.fetch(`/agent-designs/${row.id}`, { method: 'DELETE' })).status).toBe(204);
        }
        expect(localRows('SELECT id FROM agent_designs WHERE title=?', entry.title)).toEqual([]);
        if (lstatSync(entry.file, { throwIfNoEntry: false })) {
          assertOwnedPath(entry.file, this.root, 'file');
          expect(sha(readFileSync(entry.file))).toBe(sha(entry.bytes));
          unlinkSync(entry.file);
        }
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Nonce-owned Gallery cleanup failed');
  }
}

async function recordMp4(page: Page, label: string) {
  // A trusted click grants user activation, so the Web Audio source actually runs while recording.
  await page.getByTestId('tool-page-gallery').click({ position: { x: 4, y: 4 } });
  return page.evaluate(async (text) => {
    const mime = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2'].find(type => MediaRecorder.isTypeSupported(type));
    if (!mime) throw new Error('UNVERIFIED: packaged Chromium cannot record H.264/AAC MP4');
    const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 72;
    const context = canvas.getContext('2d')!;
    const paint = (frame: number) => {
      context.fillStyle = '#14b4dc'; context.fillRect(0, 0, 64, 72);
      context.fillStyle = '#dc2d64'; context.fillRect(64, 0, 64, 72);
      context.fillStyle = '#ffffff'; context.fillRect(40 + frame % 30, 25, 8, 8);
      context.fillStyle = '#000000'; context.font = '9px monospace'; context.fillText(text, 2, 66);
    };
    paint(0);
    const audio = new AudioContext();
    await audio.resume();
    if (audio.state !== 'running') throw new Error('UNVERIFIED: packaged Chromium kept the Web Audio source suspended');
    const tone = audio.createOscillator(); tone.frequency.value = 440;
    const sink = audio.createMediaStreamDestination(); tone.connect(sink); tone.start();
    const video = canvas.captureStream(10);
    const stream = new MediaStream([...video.getVideoTracks(), ...sink.stream.getAudioTracks()]);
    const recorder = new MediaRecorder(stream, { mimeType: mime });
    const chunks: Blob[] = [];
    let timer: number | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = window.setTimeout(() => reject(new Error('MP4 recording timed out')), 8_000);
        recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        recorder.onerror = () => { window.clearTimeout(deadline); reject(new Error('MP4 recording failed')); };
        recorder.onstop = () => { window.clearTimeout(deadline); resolve(); };
        let frame = 0;
        recorder.start(250);
        timer = window.setInterval(() => { paint(++frame); if (frame === 15) { window.clearInterval(timer); recorder.stop(); } }, 100);
      });
      return Array.from(new Uint8Array(await new Blob(chunks, { type: 'video/mp4' }).arrayBuffer()));
    } finally {
      window.clearInterval(timer);
      if (recorder.state !== 'inactive') recorder.stop();
      stream.getTracks().forEach(track => track.stop()); tone.stop(); await audio.close();
    }
  }, label);
}

async function decoded(image: Locator) {
  await expect(image).toBeVisible();
  return image.evaluate(async element => { const img = element as HTMLImageElement; await img.decode(); return { width: img.naturalWidth, height: img.naturalHeight }; });
}

async function openViewer(page: Page, design: Design, auth: string): Promise<Response> {
  await page.getByTestId(`design-${design.id}`).click();
  await expect(page.getByTestId('gallery-detail')).toContainText(design.title);
  const pending = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).origin === API
    && new URL(response.url()).pathname === `/agent-designs/${design.id}/artifact` && new URL(response.url()).searchParams.has('viewerRequest'));
  void pending.catch(() => {});
  await page.getByTestId(`gallery-open-${design.id}`).click();
  const response = await pending;
  expect(response.request().headers().authorization === auth, 'viewer must use the catalog actor').toBe(true);
  return response;
}

if (!manifestPath) {
  for (const title of Object.values(titles)) unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else {
  test(titles.mp4, async ({ page }) => {
    // Bug: an MP4 row with no poster (or the wrong actor's poster) and a player that drops the audio track
    // both look healthy in a fixture that only ever served WebM video and PNG stills.
    test.setTimeout(150_000);
    const { api, token, manifest } = await openGallery(page);
    const owned = new OwnedDesigns(api, manifest.fixtureRoot);
    let poster: string | undefined;
    try {
      const bytes = Buffer.from(await recordMp4(page, owned.nonce.slice(0, 18)));
      expect(bytes.subarray(4, 8).toString('ascii'), 'recorded media must be an ISO-BMFF MP4').toBe('ftyp');
      const design = await owned.create('mp4', 'mp4', bytes);
      expect(design).toMatchObject({ artifactType: 'mp4', artifactUrl: `/agent-designs/${design.id}/artifact`, thumbnailUrl: `/agent-designs/${design.id}/thumbnail` });
      const source = statSync(realpathSync(owned.entries[0]!.file));
      const temporary = join(manifest.fixtureRoot, 'tmp');
      assertOwnedPath(temporary, manifest.fixtureRoot, 'directory');
      poster = join(temporary, 'rhythm-gallery-posters', `${sha(Buffer.from(`${realpathSync(owned.entries[0]!.file)}\0${source.size}\0${source.mtimeMs}`))}.png`);

      const thumbRead = page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).pathname === `/agent-designs/${design.id}/thumbnail`, { timeout: 30_000 });
      void thumbRead.catch(() => {});
      await reloadJsonFor<Design[]>(page, '/agent-designs');
      const thumb = await thumbRead;
      await assertResponse(thumb, 'GET', `/agent-designs/${design.id}/thumbnail`, 200);
      expect(thumb.request().headers().authorization).toBe(`Bearer ${token}`);
      const served = await api.fetch(`/agent-designs/${design.id}/thumbnail`);
      expect(served.status).toBe(200);
      expect(served.headers.get('content-type')).toContain('image/png');
      const png = Buffer.from(await served.arrayBuffer());
      expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
      expect(lstatSync(poster, { throwIfNoEntry: false })?.isFile(), 'the poster must come from the Quick Look cache for these exact bytes').toBe(true);
      assertOwnedPath(poster, manifest.fixtureRoot, 'file');
      expect(sha(readFileSync(poster))).toBe(sha(png));

      const row = page.getByTestId(`gallery-thumb-${design.id}`);
      expect(await shownHash(row)).toBe(sha(png));
      expect((await decoded(row)).width).toBeGreaterThan(0);
      await page.getByTestId(`design-${design.id}`).click();
      const preview = page.getByTestId('gallery-preview-image');
      expect(await shownHash(preview)).toBe(sha(png));
      expect((await decoded(preview)).width).toBeGreaterThan(0);

      const asset = await openViewer(page, design, `Bearer ${token}`);
      await assertResponse(asset, 'GET', `/agent-designs/${design.id}/artifact`, 200);
      const video = page.getByTestId('gallery-viewer-video');
      expect(await shownHash(video)).toBe(sha(bytes));
      await video.evaluate(async element => { const player = element as HTMLVideoElement; player.muted = true; player.currentTime = 0; await player.play(); });
      await expect.poll(() => video.evaluate(element => {
        const player = element as HTMLVideoElement & { webkitAudioDecodedByteCount?: number; webkitVideoDecodedByteCount?: number };
        return { error: player.error?.code ?? null, playing: player.currentTime > 0.2, width: player.videoWidth, height: player.videoHeight,
          audio: (player.webkitAudioDecodedByteCount ?? 0) > 0, videoBytes: (player.webkitVideoDecodedByteCount ?? 0) > 0 };
      }), { timeout: 15_000, message: 'the MP4 must decode both its H.264 frames and its AAC audio track' })
        .toEqual({ error: null, playing: true, width: 128, height: 72, audio: true, videoBytes: true });
      await page.getByTestId('gallery-viewer-close').click();
    } finally {
      await owned.cleanup();
      if (poster && lstatSync(poster, { throwIfNoEntry: false })) {
        assertOwnedPath(poster, manifest.fixtureRoot, 'file');
        const stat = lstatSync(poster);
        expect(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()).toBe(true);
        unlinkSync(poster);
      }
    }
  });

  test(titles.outage, async ({ page }) => {
    // Bug: a backend 404 for one deliverable can poison its neighbour, or leave retry reading the failed response.
    test.setTimeout(120_000);
    const { api, token, manifest } = await openGallery(page);
    const owner = await api.json<{ user: { id: number } }>('/auth/me');
    expect(owner.user.id).toBe(manifest.ownerUserId);
    const owned = new OwnedDesigns(api, manifest.fixtureRoot);
    const failed: string[] = [];
    const record = (response: Response) => {
      const url = new URL(response.url());
      if (url.origin === API && response.status() === 404 && owned.entries[0]?.id && url.pathname === `/agent-designs/${owned.entries[0].id}/artifact`) failed.push(`${url.pathname}${url.search}`);
    };
    page.on('response', record);
    try {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
      const broken = await owned.create('broken', 'png', png);
      const healthy = await owned.create('healthy', 'png', png);
      await reloadJsonFor<Design[]>(page, '/agent-designs');
      for (const design of [broken, healthy]) await expect(page.getByTestId(`gallery-thumb-${design.id}`)).toBeVisible();
      // Real backend failure: the listed deliverable's bytes disappear after the catalog advertised them.
      const entry = owned.entries[0]!;
      assertOwnedPath(entry.file, manifest.fixtureRoot, 'file');
      unlinkSync(entry.file);
      const failure = await openViewer(page, broken, `Bearer ${token}`);
      expect(failure.status()).toBe(404);
      await expect(page.getByTestId('page-state-media-error')).toContainText('This media could not be loaded.');
      await page.getByTestId('gallery-viewer-close').click();
      await openViewer(page, healthy, `Bearer ${token}`);
      expect(await decoded(page.getByTestId('gallery-viewer-image'))).toEqual({ width: 1, height: 1 });
      await expect(page.getByTestId('page-state-media-error')).toHaveCount(0);
      await page.getByTestId('gallery-viewer-close').click();
      await openViewer(page, broken, `Bearer ${token}`);
      await expect(page.getByTestId('page-state-media-error')).toBeVisible();
      writeFileSync(entry.file, png, { flag: 'wx', mode: 0o600 });
      const retrying = page.waitForResponse(response => new URL(response.url()).pathname === `/agent-designs/${broken.id}/artifact`
        && new URL(response.url()).searchParams.has('viewerRequest') && response.status() === 200);
      await page.getByTestId('gallery-viewer-retry').click();
      await retrying;
      expect(await shownHash(page.getByTestId('gallery-viewer-image'))).toBe(sha(png));
      await expect(page.getByTestId('page-state-media-error')).toHaveCount(0);
      await page.getByTestId('gallery-viewer-close').click();
      // Exactly two selections of the broken row (inspector preview, no query) and two viewer opens failed;
      // The retry after repair is the only success. Expected failures belong to this authorized fixture owner.
      expect(failed.filter(route => !route.includes('?'))).toHaveLength(2);
      expect(failed.filter(route => route.includes('?viewerRequest='))).toHaveLength(2);
      expect(failed).toHaveLength(4);
      for (const route of failed) expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET ${route} — AgentDesign artifact not found { authUserId: ${owner.user.id} }`);
    } finally {
      page.off('response', record);
      // Leave the gallery first: a mounted gallery re-fetches its designs and would log 404s into the next test.
      await page.goto('rhythm://app/index.html#/tasks');
      await owned.cleanup();
    }
  });
}
