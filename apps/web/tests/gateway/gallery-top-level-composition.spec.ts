import { expect, test } from '@playwright/test';
import { createLiveGateway } from '../../src/gateway/index';

test('gallery-composition-c1: actual live gateway preserves bearer for all image and design paths without changing their payloads', async () => {
  // Regression: direct createLiveDesignsGateway tests passed while gateway/index still
  // supplied only localFetcher, silently stripping private Gallery authentication.
  const apiBase = 'http://127.0.0.1:4098';
  const calls: Array<{ path: string; method: string; authorization: string | null; project: string | null; body: string | undefined }> = [];
  const projectId = 'agent project';
  const image = { id: 'image one', project: projectId, session: 'owned-session', mime: 'image/png', size: 17,
    checksum: 'a'.repeat(64), createdAt: '2026-11-05T00:00:00Z', artifactUrl: '/artifacts/image%20one' };
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(apiBase);
    const headers = new Headers(init?.headers), method = init?.method ?? 'GET';
    calls.push({ path: url.pathname, method, authorization: headers.get('authorization'), project: headers.get('x-rhythm-project-id'), body: init?.body === undefined ? undefined : String(init.body) });
    if (url.pathname === '/artifacts/projects' || url.pathname === '/artifacts' || url.pathname === image.artifactUrl) {
      if (headers.get('authorization') !== 'Bearer public-composition-owner') return Response.json({ error: 'authentication required' }, { status: 401 });
      if (url.pathname !== '/artifacts/projects' && headers.get('x-rhythm-project-id') !== projectId) return Response.json({ error: 'project scope required' }, { status: 403 });
      if (url.pathname === image.artifactUrl) return new Response('exact-image-bytes', { headers: { 'content-type': 'image/png' } });
      return Response.json(url.pathname === '/artifacts/projects' ? [{ id: projectId, name: 'Agent project' }] : [image]);
    }
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (url.pathname === '/agent-sessions') return Response.json({ id: 'creative-session', status: 'idle' });
    if (url.pathname.endsWith('/artifact')) return new Response('legacy-design-bytes');
    if (url.pathname === '/agent-designs' || url.pathname === '/agent-designs/folders' && method === 'GET') return Response.json([]);
    if (url.pathname.startsWith('/agent-designs/folders')) return Response.json({ id: 'folder', name: 'Folder', sortOrder: null, createdAt: '', updatedAt: '' });
    if (url.pathname === '/agent-designs/manual') return Response.json({ id: 'manual', title: 'Renamed' });
    throw new Error(`Unexpected inert Gallery request: ${method} ${url.pathname}`);
  };
  const gateway = createLiveGateway({
    apiBase, engineBase: 'http://127.0.0.1:4097', expectedApiBase: apiBase, expectedEngineBase: 'http://127.0.0.1:4097',
    productionApiBase: 'https://api.example.test', taskToken: 'public-composition-owner',
    // Deliberately no qualificationLocalProductionApiBase: normal local stripping stays active.
  }, transport);
  const designs = gateway.domains.designs!;
  await designs.list(); expect(await (await designs.asset('/agent-designs/manual/artifact')).text()).toBe('legacy-design-bytes');
  await designs.listFolders(); await designs.createFolder('Folder'); await designs.renameFolder('folder', 'Renamed');
  await designs.deleteFolder('folder'); await designs.update('manual', { title: 'Renamed' }); await designs.remove('manual');
  expect(await designs.launch('manual')).toEqual({ id: 'creative-session', status: 'idle' });
  const legacy = [...calls];
  expect(legacy.map(call => [call.method, call.path])).toEqual([
    ['GET', '/agent-designs'], ['GET', '/agent-designs/manual/artifact'], ['GET', '/agent-designs/folders'],
    ['POST', '/agent-designs/folders'], ['PATCH', '/agent-designs/folders/folder'], ['DELETE', '/agent-designs/folders/folder'],
    ['PATCH', '/agent-designs/manual'], ['DELETE', '/agent-designs/manual'], ['POST', '/agent-sessions'],
  ]);
  expect(legacy.every(call => call.authorization === 'Bearer public-composition-owner' && call.project === null)).toBe(true);
  expect(JSON.parse(legacy.at(-1)!.body!)).toEqual({ designId: 'manual' });
  expect(await designs.imageProjects()).toEqual([{ id: projectId, name: 'Agent project' }]);
  expect(await designs.projectImages(projectId)).toEqual([image]);
  expect(await (await designs.imageAsset(image.id, projectId)).text()).toBe('exact-image-bytes');
  expect(calls.slice(legacy.length).map(({ path, method, authorization, project }) => ({ path, method, authorization, project }))).toEqual([
    { path: '/artifacts/projects', method: 'GET', authorization: 'Bearer public-composition-owner', project: null },
    { path: '/artifacts', method: 'GET', authorization: 'Bearer public-composition-owner', project: projectId },
    { path: image.artifactUrl, method: 'GET', authorization: 'Bearer public-composition-owner', project: projectId },
  ]);
});
