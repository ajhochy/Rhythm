import { expect, test } from '@playwright/test';
import { createLiveDesignsGateway } from '../../src/gateway/designs';

type ProjectionGateway = ReturnType<typeof createLiveDesignsGateway> & {
  imageProjects(): Promise<Array<{ id: string; name: string }>>;
  projectImages(projectId: string): Promise<Array<Record<string, unknown>>>;
  imageAsset(artifactId: string, projectId: string): Promise<Blob>;
};
const create = createLiveDesignsGateway as unknown as (
  base: string, token: string, ordinary: typeof fetch, privateFetcher: typeof fetch,
) => ProjectionGateway;
type Call = { url: string; headers: Headers };

test('gallery-c4: image discovery/list/assets preserve explicit owner authentication together with session-private designs', async () => {
  // Regression caught: localFetcher silently strips the bearer required by the private-image routes.
  const ordinary: Call[] = [];
  const privateCalls: Call[] = [];
  const makeFetcher = (calls: Call[], image = false): typeof fetch => async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return image && String(input).endsWith('/artifacts/image%20one')
      ? new Response('exact-image-bytes', { headers: { 'content-type': 'image/png' } })
      : Response.json([]);
  };
  const gateway = create('http://127.0.0.1:4098', 'public-contract-owner', makeFetcher(ordinary), makeFetcher(privateCalls, true));
  await gateway.list();
  await gateway.imageProjects();
  await gateway.projectImages('agent project');
  expect(await (await gateway.imageAsset('image one', 'agent project')).text()).toBe('exact-image-bytes');
  expect(ordinary.map(call => call.url)).toEqual([]);
  expect(privateCalls.map(call => call.url)).toEqual([
    'http://127.0.0.1:4098/agent-designs', 'http://127.0.0.1:4098/artifacts/projects', 'http://127.0.0.1:4098/artifacts',
    'http://127.0.0.1:4098/artifacts/image%20one',
  ]);
  for (const call of privateCalls) expect(call.headers.get('authorization')).toBe('Bearer public-contract-owner');
  expect(privateCalls[0].headers.get('x-rhythm-project-id')).toBeNull();
  expect(privateCalls[1].headers.get('x-rhythm-project-id')).toBeNull();
  for (const call of privateCalls.slice(2)) expect(call.headers.get('x-rhythm-project-id')).toBe('agent project');
});

test('gallery-c5: image operations fail visibly on refusal and never request a blank project or artifact', async () => {
  // Regression caught: a failed image lookup is rendered as an empty successful Gallery or falls back to another project.
  const calls: Call[] = [];
  const refused: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
  };
  const gateway = create('http://127.0.0.1:4098', 'public-contract-owner', refused, refused);
  await expect(gateway.imageProjects()).rejects.toMatchObject({ status: 403 });
  await expect(gateway.projectImages('project-a')).rejects.toMatchObject({ status: 403 });
  await expect(gateway.imageAsset('image-a', 'project-a')).rejects.toMatchObject({ status: 403 });
  const before = calls.length;
  await expect(gateway.projectImages('')).rejects.toMatchObject({ status: 400 });
  await expect(gateway.imageAsset('', 'project-a')).rejects.toMatchObject({ status: 400 });
  await expect(gateway.imageAsset('image-a', '')).rejects.toMatchObject({ status: 400 });
  expect(calls).toHaveLength(before);
});
