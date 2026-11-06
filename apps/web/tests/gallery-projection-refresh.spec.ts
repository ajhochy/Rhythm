import { createHash } from 'node:crypto';
import { expect, test, type Request, type Route } from '@playwright/test';
import { fulfillJson, openPhase7Live, type SeenRequest } from './post-m1-phase-7-live-harness';

test('gallery-refresh-c1: same-ID refresh retires the old URL before delayed bytes and revokes every retired preview', async ({ page }) => {
  // Regression: refresh cleanup revoked the previous blob URL but asset state keyed only
  // by ID displayed it again when the same canonical row returned before refreshed bytes.
  await page.addInitScript(() => {
    const urls = { created: [] as string[], revoked: [] as string[], reused: [] as string[], bytesByUrl: Object.create(null) as Record<string, number[]> };
    (window as unknown as { galleryUrlAudit: typeof urls }).galleryUrlAudit = urls;
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob); urls.created.push(url);
      if (blob instanceof Blob) void blob.arrayBuffer().then(bytes => { urls.bytesByUrl[url] = Array.from(new Uint8Array(bytes)); });
      return url;
    };
    URL.revokeObjectURL = url => { urls.revoked.push(url); revoke(url); };
    // Retain transient DOM insertions too: a revoked src can error and disappear
    // before a polling assertion sees it. Observe actual rendered img elements.
    const inspect = (node: Node) => {
      if (!(node instanceof Element)) return;
      const images = node instanceof HTMLImageElement ? [node] : Array.from(node.querySelectorAll('img'));
      for (const image of images) {
        const src = image.getAttribute('src');
        if (src && urls.revoked.includes(src)) urls.reused.push(src);
      }
    };
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') inspect(record.target);
        else record.addedNodes.forEach(inspect);
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
  });
  const seen: SeenRequest[] = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
  const image = { id: 'same-image', project: 'agent-project-a', session: 'owned-session-a', mime: 'image/png', size: png.length,
    checksum: createHash('sha256').update(png).digest('hex'), createdAt: '2026-11-05T00:00:00.000Z', artifactUrl: '/artifacts/same-image' };
  let assetReads = 0, releaseBytes: (() => void) | undefined;
  const delayedBytes = new Promise<void>(resolve => { releaseBytes = resolve; });
  const serve = async (route: Route, request: Request) => {
    const pathname = new URL(request.url()).pathname;
    const headers = { 'access-control-allow-origin': request.headers().origin ?? '*',
      'access-control-allow-methods': 'GET,OPTIONS', 'access-control-allow-headers': 'authorization,content-type,x-rhythm-project-id' };
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return true; }
    if (pathname === '/artifacts/projects') { await route.fulfill({ headers, json: [{ id: image.project, name: 'Agent image project' }] }); return true; }
    if (pathname === '/artifacts') { await route.fulfill({ headers, json: [image] }); return true; }
    if (pathname === image.artifactUrl) {
      if (++assetReads > 1) await delayedBytes;
      await route.fulfill({ headers: { ...headers, 'content-type': 'image/png' }, body: png }); return true;
    }
    return false;
  };
  await openPhase7Live(page, '/tools/gallery', seen, async (route, request) => {
    if (await serve(route, request)) return true;
    if (new URL(request.url()).pathname === '/agent-designs') return fulfillJson(route, 200, []).then(() => true);
    return false;
  });
  await page.route(/\/artifacts(?:\/|$|\?)/, async route => { if (!await serve(route, route.request())) await route.fallback(); });
  try {
    await page.getByTestId('gallery-project-select').selectOption(image.project);
    const preview = page.getByTestId('gallery-generated-preview');
    await expect.poll(() => preview.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1);
    const oldUrl = await preview.getAttribute('src'); expect(oldUrl).toMatch(/^blob:/);
    await page.getByTestId('gallery-generated-refresh').click();
    await expect.poll(() => assetReads).toBeGreaterThan(1);
    await expect(page.getByTestId('generated-image-same-image')).toBeVisible();
    await expect(preview).toHaveCount(0);
    await expect(page.getByTestId('gallery-generated-open')).toBeDisabled();
    await expect.poll(() => page.evaluate(url => (window as unknown as { galleryUrlAudit: { revoked: string[] } }).galleryUrlAudit.revoked.includes(url!), oldUrl)).toBe(true);
    expect(await page.evaluate(() => (window as unknown as { galleryUrlAudit: { reused: string[] } }).galleryUrlAudit.reused)).toEqual([]);
    releaseBytes!();
    await expect.poll(() => preview.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1);
    const newUrl = await preview.getAttribute('src'); expect(newUrl).not.toBe(oldUrl);
    // Read the actual Blob handed to this exact rendered URL, not fetch(blob:),
    // which is correctly forbidden by the production connect-src policy.
    await expect.poll(() => page.evaluate(url => (window as unknown as { galleryUrlAudit: { bytesByUrl: Record<string, number[]> } }).galleryUrlAudit.bytesByUrl[url!], newUrl)).toEqual(Array.from(png));
    expect(await page.evaluate(() => (window as unknown as { galleryUrlAudit: { reused: string[] } }).galleryUrlAudit.reused)).toEqual([]);
    await page.getByTestId('gallery-project-select').selectOption('');
    await expect(preview).toHaveCount(0);
    await expect.poll(() => page.evaluate(url => (window as unknown as { galleryUrlAudit: { revoked: string[] } }).galleryUrlAudit.revoked.includes(url!), newUrl)).toBe(true);
    await expect.poll(() => page.evaluate(() => {
      const audit = (window as unknown as { galleryUrlAudit: { created: string[]; revoked: string[] } }).galleryUrlAudit;
      return audit.created.length > 1 && audit.created.every(url => audit.revoked.includes(url));
    })).toBe(true);
  } finally { releaseBytes?.(); }
});
