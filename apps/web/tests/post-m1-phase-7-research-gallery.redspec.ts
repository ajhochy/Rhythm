import { createHash } from 'node:crypto';
import { expect, test, type Request, type Route } from '@playwright/test';
import { fulfillJson, matching, openPhase7Live, type SeenRequest } from './post-m1-phase-7-live-harness';

const project = {
  id: 'research-project-7', ownerUserId: 7, name: 'Phase 7 research', question: 'What evidence survives?',
  goals: ['Preserve evidence'], domain: 'operations', profileId: 'research',
  passConfig: [{ role: 'evidence', profileId: 'research' }], modelPolicy: {},
  criticConfig: { enabled: true }, synthesisConfig: { enabled: true }, scheduleRef: null,
  // The create dialog's defaults (a 1,000-token / 60 s budget used to exhaust every real run).
  budget: { maxPasses: 3, maxTokens: 5_000_000, maxCostUsd: 5, maxWallClockMs: 1_800_000 },
  archivedAt: null, createdAt: '2026-08-15T10:00:00.000Z', updatedAt: '2026-08-15T10:00:00.000Z',
};

const run = {
  id: 'research-run-7', projectId: project.id, ownerUserId: 7, triggerType: 'manual',
  configSnapshot: project, status: 'complete', progress: { passes: [], stages: [{ id: 'stage-synthesis-7', role: 'synthesis', status: 'done', report: '# Synthesis' }] }, diagnostics: {},
  startedAt: '2026-08-15T10:01:00.000Z', completedAt: '2026-08-15T10:02:00.000Z',
  createdAt: '2026-08-15T10:01:00.000Z', canonicalArtifact: { id: 'artifact-7' },
  artifacts: [{ id: 'artifact-7', artifact_role: 'canonical' }],
  sources: [{ id: 'source-7', title: 'Primary source' }], usage: { tokens: 321, costUsd: 0.12 },
};

test('post-m1-p7-c2a: live research CRUD submits and preserves every canonical project field', async ({ page }) => {
  // Regression caught: project creation mutates local state and sends no canonical API payload.
  const seen: SeenRequest[] = [];
  await openPhase7Live(page, '/tools/deep-research', seen, async (route, request) => {
    const url = new URL(request.url());
    if (url.pathname === '/agent-research/projects') {
      await fulfillJson(route, request.method() === 'POST' ? 201 : 200, request.method() === 'POST' ? project : [project]);
      return true;
    }
    if (url.pathname === `/agent-research/projects/${project.id}/runs`) {
      await fulfillJson(route, 200, [run]);
      return true;
    }
    return false;
  });

  await page.getByTestId('research-new-project').click();
  await page.getByLabel('Project name').fill(project.name);
  await page.getByLabel('Research question').fill(project.question);
  await page.getByTestId('research-project-create').click();

  await expect.poll(() => matching(seen, 'POST', '/agent-research/projects')[0]?.body).toMatchObject({
    name: project.name,
    question: project.question,
    goals: project.goals,
    domain: project.domain,
    profileId: project.profileId,
    passConfig: project.passConfig,
    modelPolicy: project.modelPolicy,
    criticConfig: project.criticConfig,
    synthesisConfig: project.synthesisConfig,
    scheduleRef: project.scheduleRef,
    budget: project.budget,
  });
  await expect(page.getByTestId(`research-project-${project.id}`)).toBeVisible();
});

test('post-m1-p7-c2c: selected live research run exposes evidence recovery export and discussion contracts', async ({ page }) => {
  // Regression caught: every evidence tab and action only updates a local request-shaped trace.
  const seen: SeenRequest[] = [];
  await openPhase7Live(page, '/tools/deep-research', seen, async (route, request) => {
    const url = new URL(request.url());
    if (url.pathname === '/agent-research/projects') return fulfillJson(route, 200, [project]).then(() => true);
    if (url.pathname === `/agent-research/projects/${project.id}/runs`) return fulfillJson(route, 200, [run]).then(() => true);
    if (url.pathname === `/agent-research/projects/${project.id}/runs/${run.id}`) return fulfillJson(route, 200, run).then(() => true);
    if (url.pathname.endsWith('/discussions')) return fulfillJson(route, 201, { sessionId: 'session-discussion-7', contextHash: 'hash-7' }).then(() => true);
    if (url.pathname.endsWith('/magazine')) return fulfillJson(route, 200, { title: 'Magazine', sections: [] }).then(() => true);
    if (url.pathname.endsWith('/export')) return fulfillJson(route, 200, '<html></html>').then(() => true);
    return false;
  });

  await expect.poll(() => matching(seen, 'GET', `/agent-research/projects/${project.id}/runs/${run.id}`).length).toBeGreaterThan(0);
  await expect(page.getByText('Primary source')).toBeVisible();
  await expect(page.getByText('321')).toBeVisible();
  await page.getByTestId('research-discuss').click();
  await expect.poll(() => matching(seen, 'POST', `/agent-research/projects/${project.id}/runs/${run.id}/discussions`).length).toBe(1);
  await expect(page).toHaveURL(/agents/);
});

test('post-m1-p7-c2d: Gallery browses authorized rows opens the real artifact and launches from canonical context', async ({ page }) => {
  // Regression caught: the Gallery renders three constants and its open/launch buttons never cross a live boundary.
  const seen: SeenRequest[] = [];
  const design = {
    id: 'design-7', title: 'Phase 7 deliverable', artifactUrl: '/agent-designs/design-7/artifact',
    projectUrl: '#/projects/project-7', canvaUrl: null, artifactType: 'html', thumbnailUrl: '/agent-designs/design-7/thumbnail',
    sessionId: 'session-source-7', createdAt: '2026-08-15T09:00:00.000Z',
  };
  await openPhase7Live(page, '/tools/gallery', seen, async (route, request) => {
    const url = new URL(request.url());
    if (url.pathname === '/agent-designs') return fulfillJson(route, 200, [design]).then(() => true);
    if (url.pathname === design.artifactUrl) return route.fulfill({ status: 200, body: '<html>deliverable</html>' }).then(() => true);
    if (url.pathname === '/agent-sessions' && request.method() === 'POST') return fulfillJson(route, 201, { id: 'session-creative-7', sdkSessionId: 'sdk-creative-7', status: 'idle' }).then(() => true);
    return false;
  });

  await expect.poll(() => matching(seen, 'GET', '/agent-designs').length).toBeGreaterThan(0);
  await expect(page.getByTestId(`design-${design.id}`)).toBeVisible();
  await page.getByTestId(`gallery-open-${design.id}`).click();
  await expect.poll(() => matching(seen, 'GET', design.artifactUrl).length).toBe(1);
  await page.getByTestId('gallery-launch').click();
  await expect.poll(() => matching(seen, 'POST', '/agent-sessions')[0]?.body).toMatchObject({ designId: design.id });
});


test('gallery-c6: choosing an agent project shows its registered images and preserves a read-only exact-byte preview', async ({ page }) => {
  // Regression caught: generated media never appears, uses the planning-project domain, loses its bearer,
  // or enters agent_designs mutations rather than the canonical artifact read path.
  await page.addInitScript(() => {
    const bytesByUrl: Record<string, number[]> = Object.create(null);
    (window as unknown as { galleryBlobBytes: typeof bytesByUrl }).galleryBlobBytes = bytesByUrl;
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      if (blob instanceof Blob) void blob.arrayBuffer().then(bytes => { bytesByUrl[url] = Array.from(new Uint8Array(bytes)); });
      return url;
    };
  });
  const seen: SeenRequest[] = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
  const image = { id: 'generated-a', project: 'agent-project-a', session: 'owned-session-a', mime: 'image/png', size: png.length,
    checksum: createHash('sha256').update(png).digest('hex'), createdAt: '2026-11-05T00:00:00.000Z', artifactUrl: '/artifacts/generated-a' };
  const imageReads: Array<{ pathname: string; project: string | undefined; authorization: string | undefined }> = [];
  const serve = async (route: Route, request: Request) => {
    const url = new URL(request.url());
    const headers = { 'access-control-allow-origin': request.headers().origin ?? '*',
      'access-control-allow-methods': 'GET,OPTIONS', 'access-control-allow-headers': 'authorization,content-type,x-rhythm-project-id' };
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return true; }
    if (url.pathname === '/artifacts/projects') {
      await route.fulfill({ headers, json: [{ id: 'agent-project-a', name: 'Agent image project' }] }); return true;
    }
    if (url.pathname === '/artifacts' || url.pathname === image.artifactUrl) {
      imageReads.push({ pathname: url.pathname, project: request.headers()['x-rhythm-project-id'], authorization: request.headers().authorization });
      await route.fulfill(url.pathname === '/artifacts'
        ? { headers, json: [image] }
        : { headers: { ...headers, 'content-type': 'image/png' }, body: png });
      return true;
    }
    return false;
  };
  const design = { id: 'manual-design', title: 'Existing design', artifactUrl: null, thumbnailUrl: null, provider: 'local', artifactType: 'png', createdAt: image.createdAt };
  await openPhase7Live(page, '/tools/gallery', seen, async (route, request) => {
    if (await serve(route, request)) return true;
    if (new URL(request.url()).pathname === '/agent-designs') return fulfillJson(route, 200, [design]).then(() => true);
    return false;
  });
  // This route owns the additional project-header preflight; the shared Phase 7 helper stays unchanged.
  await page.route(/\/artifacts(?:\/|$|\?)/, async (route) => { if (!await serve(route, route.request())) await route.fallback(); });
  await expect(page.getByTestId('design-manual-design')).toBeVisible();
  await page.getByTestId('gallery-project-select').selectOption('agent-project-a');
  await expect(page.getByTestId('generated-image-generated-a')).toBeVisible();
  const preview = page.getByTestId('gallery-generated-preview');
  await expect.poll(() => preview.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1);
  const renderedUrl = await preview.getAttribute('src');
  await expect.poll(() => page.evaluate(url => (window as unknown as { galleryBlobBytes: Record<string, number[]> }).galleryBlobBytes[url!], renderedUrl)).toEqual(Array.from(png));
  expect(imageReads.some(read => read.pathname === '/artifacts')).toBe(true);
  expect(imageReads.some(read => read.pathname === image.artifactUrl)).toBe(true);
  for (const read of imageReads) {
    expect(read.project).toBe(image.project);
    expect(read.authorization).toBe('Bearer phase-7-route-token');
  }
  for (const id of ['gallery-design-rename', 'gallery-design-delete', 'gallery-move-select', 'gallery-launch']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await page.getByTestId('gallery-project-select').selectOption('');
  await expect(page.getByTestId('design-manual-design')).toBeVisible();
});

test('gallery-c7: switching project ignores a late image-list response from the previous project', async ({ page }) => {
  // Regression caught: an older authorized request repopulates the newly selected project's Gallery.
  const seen: SeenRequest[] = [];
  let releaseA: (() => void) | undefined;
  let requestedA = false;
  const delayedA = new Promise<void>(resolve => { releaseA = resolve; });
  const image = (project: string) => ({ id: `image-${project}`, project, session: `session-${project}`, mime: 'image/png', size: 1,
    checksum: (project === 'a' ? 'a' : 'b').repeat(64), createdAt: '2026-11-05T00:00:00.000Z', artifactUrl: `/artifacts/image-${project}` });
  const serve = async (route: Route, request: Request) => {
    const pathname = new URL(request.url()).pathname;
    const headers = { 'access-control-allow-origin': request.headers().origin ?? '*',
      'access-control-allow-methods': 'GET,OPTIONS', 'access-control-allow-headers': 'authorization,content-type,x-rhythm-project-id' };
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return true; }
    if (pathname === '/artifacts/projects') {
      await route.fulfill({ headers, json: [{ id: 'a', name: 'Agent A' }, { id: 'b', name: 'Agent B' }] }); return true;
    }
    if (pathname === '/artifacts') {
      const project = request.headers()['x-rhythm-project-id'] ?? '';
      if (project === 'a') { requestedA = true; await delayedA; }
      await route.fulfill({ headers, json: [image(project)] }); return true;
    }
    if (pathname.startsWith('/artifacts/')) { await route.fulfill({ status: 404, headers, json: {} }); return true; }
    return false;
  };
  await openPhase7Live(page, '/tools/gallery', seen, async (route, request) => {
    if (await serve(route, request)) return true;
    if (new URL(request.url()).pathname === '/agent-designs') return fulfillJson(route, 200, []).then(() => true);
    return false;
  });
  await page.route(/\/artifacts(?:\/|$|\?)/, async route => { if (!await serve(route, route.request())) await route.fallback(); });
  try {
    await page.getByTestId('gallery-project-select').selectOption('a');
    await expect.poll(() => requestedA).toBe(true);
    await page.getByTestId('gallery-project-select').selectOption('b');
    await expect(page.getByTestId('generated-image-image-b')).toBeVisible();
    const obsolete = page.waitForResponse(response => new URL(response.url()).pathname === '/artifacts'
      && response.request().headers()['x-rhythm-project-id'] === 'a');
    void obsolete.catch(() => {});
    releaseA!();
    await (await obsolete).finished();
    await expect(page.getByTestId('generated-image-image-a')).toHaveCount(0);
    await expect(page.getByTestId('generated-image-image-b')).toBeVisible();
  } finally { releaseA?.(); }
});
