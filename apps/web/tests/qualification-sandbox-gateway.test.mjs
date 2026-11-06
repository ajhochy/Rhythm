import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import * as productionBase from '../../shared/production-api-base.mjs';
import * as sandboxPorts from '../../shared/qualification-runtime-ports.mjs';

// Exercise the real composition and HTTP transports; no Vite, sockets, config, or credentials.
async function load(url, require) {
  const compiled = ts.transpileModule(await readFile(url, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'WebSocket', compiled)(require, module, module.exports,
    class { constructor() { throw Error('Unexpected socket'); } });
  return module.exports;
}
const noImports = () => { throw Error('Unexpected transport import'); };
const workspaceAccess = await load(new URL('../src/gateway/workspace-access.ts', import.meta.url), noImports);
const sessions = await load(new URL('../src/gateway/sessions.ts', import.meta.url), specifier => {
  if (specifier === './workspace-access') return workspaceAccess;
  return noImports(specifier);
});
const tasks = await load(new URL('../src/gateway/tasks.ts', import.meta.url), noImports);
const unrelatedDomains = new Proxy({}, { get: (_target, key) => key === '__esModule' ? true : () => ({}) });
const gatewayModule = await load(new URL('../src/gateway/index.ts', import.meta.url), specifier => {
  if (specifier === './sessions') return sessions;
  if (specifier === './tasks') return tasks;
  if (specifier === '../../../shared/production-api-base.mjs') return productionBase;
  if (specifier === '../../../shared/qualification-runtime-ports.mjs') return sandboxPorts;
  return unrelatedDomains;
});
const apiBase = `http://127.0.0.1:${sandboxPorts.QUALIFICATION_SANDBOX_PORTS.api}`;
const engineBase = `http://127.0.0.1:${sandboxPorts.QUALIFICATION_SANDBOX_PORTS.engine}`;
const config = {
  apiBase, engineBase, expectedApiBase: apiBase, expectedEngineBase: engineBase,
  productionApiBase: apiBase, qualificationLocalProductionApiBase: apiBase,
  taskToken: 'synthetic-owner-one',
};

test('trusted sandbox grant routes tasks and sessions with each synthetic owner bearer', async () => {
  // Regression: the host granted4098, but renderer accepted only4001 and never rendered the signed-in shell.
  const requests = [];
  const fetcher = async (input, init) => {
    const url = String(input), authorization = new Headers(init?.headers).get('authorization');
    requests.push({ url, authorization });
    const ownerId = authorization === 'Bearer synthetic-owner-one' ? 1 : authorization === 'Bearer synthetic-owner-two' ? 2 : null;
    if (!ownerId) return Response.json({ error: 'owner required' }, { status: 401 });
    return url.includes('/tasks?')
      ? Response.json([{ id: 'task-' + ownerId, ownerId, title: 'Owned fixture', status: 'pending', tags: [], createdAt: '2026-11-02T00:00:00Z' }])
      : Response.json({ sessions: [] });
  };
  for (const [ownerId, taskToken] of [[1, 'synthetic-owner-one'], [2, 'synthetic-owner-two']]) {
    const gateway = gatewayModule.createLiveGateway({ ...config, taskToken }, fetcher);
    assert.deepEqual(gateway.environment, { apiPort: '4098', enginePort: '4097', apiBase });
    assert.equal((await gateway.domains.tasks.list())[0].ownerId, String(ownerId));
    await gateway.domains.sessions.list();
  }
  assert.deepEqual(requests, ['synthetic-owner-one', 'synthetic-owner-two'].flatMap(token => [
    { url: `${apiBase}/tasks?status=all`, authorization: `Bearer ${token}` },
    { url: `${apiBase}/agent-sessions?scope=chats`, authorization: `Bearer ${token}` },
  ]));
});

for (const [name, override] of [
  ['browser configuration without native grant', { qualificationLocalProductionApiBase: undefined }],
  ['missing trusted API expectation', { expectedApiBase: undefined }],
  ['missing trusted engine expectation', { expectedEngineBase: undefined }],
  ['mismatched API expectation', { expectedApiBase: 'http://127.0.0.1:4001' }],
  ['mismatched engine expectation', { expectedEngineBase: 'http://127.0.0.1:4096' }],
  ['normal engine with sandbox API', { engineBase: 'http://127.0.0.1:4096', expectedEngineBase: 'http://127.0.0.1:4096' }],
  ['different local production origin', { productionApiBase: 'http://127.0.0.1:4001' }],
  ['different native grant', { qualificationLocalProductionApiBase: 'http://127.0.0.1:4001' }],
  ['arbitrary matching port', { apiBase: 'http://127.0.0.1:4998', expectedApiBase: 'http://127.0.0.1:4998', productionApiBase: 'http://127.0.0.1:4998', qualificationLocalProductionApiBase: 'http://127.0.0.1:4998' }],
  ['credential-bearing production origin', { productionApiBase: 'http://user@127.0.0.1:4098' }],
  ['production query', { productionApiBase: apiBase + '?token=invented' }],
  ['production fragment', { productionApiBase: apiBase + '#fragment' }],
  ['localhost grant alias', { qualificationLocalProductionApiBase: 'http://localhost:4098' }],
]) test(`sandbox gateway rejects ${name} before transport`, () => {
  let calls = 0;
  assert.throws(() => gatewayModule.createLiveGateway({ ...config, ...override }, async () => { calls++; throw Error('Unexpected request'); }), /Live configuration error/);
  assert.equal(calls, 0);
});

test('legacy4001 qualification grant remains authenticated', async () => {
  const local = 'http://127.0.0.1:4001', requests = [];
  const gateway = gatewayModule.createLiveGateway({ apiBase: local, engineBase: 'http://127.0.0.1:4096',
    productionApiBase: local, qualificationLocalProductionApiBase: local, taskToken: 'legacy-synthetic-owner' },
  async (url, init) => { requests.push({ url, authorization: new Headers(init?.headers).get('authorization') }); return Response.json([]); });
  await gateway.domains.tasks.list(); await gateway.domains.sessions.list();
  assert.deepEqual(requests, [
    { url: `${local}/tasks?status=all`, authorization: 'Bearer legacy-synthetic-owner' },
    { url: `${local}/agent-sessions?scope=chats`, authorization: 'Bearer legacy-synthetic-owner' },
  ]);
});

test('remote production validation and ordinary local bearer stripping remain intact', async () => {
  for (const invalid of [apiBase, 'https://127.0.0.1:4098', 'http://api.example.test',
    'https://user@api.example.test', 'https://api.example.test?token=invented', 'https://api.example.test/#fragment']) {
    assert.throws(() => gatewayModule.validateProductionApiBase(invalid), /production API base/);
  }
  const requests = [];
  const gateway = gatewayModule.createLiveGateway({ ...config, qualificationLocalProductionApiBase: undefined,
    productionApiBase: 'https://api.example.test' }, async (url, init) => {
    requests.push({ url, authorization: new Headers(init?.headers).get('authorization') }); return Response.json([]);
  });
  await gateway.domains.tasks.list(); await gateway.domains.sessions.list(); await gateway.domains.sessions.profiles();
  assert.deepEqual(requests, [
    { url: 'https://api.example.test/tasks?status=all', authorization: 'Bearer synthetic-owner-one' },
    { url: `${apiBase}/agent-sessions?scope=chats`, authorization: 'Bearer synthetic-owner-one' },
    { url: `${apiBase}/agent-configs`, authorization: null },
  ]);
});
