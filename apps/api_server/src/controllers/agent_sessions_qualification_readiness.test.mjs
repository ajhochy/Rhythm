import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Compile only the actual route method and owner middleware. No API bootstrap,
// environment loader, database, credential module, process or network executes.
const controllerUrl = new URL('./agent_sessions_controller.ts', import.meta.url);
const controllerSource = readFileSync(controllerUrl, 'utf8');
const controllerAst = ts.createSourceFile(controllerUrl.pathname, controllerSource, ts.ScriptTarget.Latest, true);
const controllerClass = controllerAst.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'AgentSessionsController');
const controllerMethod = controllerClass.members.find(node => ts.isMethodDeclaration(node) && node.name.getText(controllerAst) === 'listPendingPermissions');
assert.ok(controllerMethod);
const resolver = controllerAst.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'resolveSdkSessionId');
assert.ok(resolver);
const routeUrl = new URL('../routes/agent_sessions_routes.ts', import.meta.url);
const routeSource = readFileSync(routeUrl, 'utf8');
const routeAst = ts.createSourceFile(routeUrl.pathname, routeSource, ts.ScriptTarget.Latest, true);
const ownerFunction = routeAst.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'requireAgentSessionOwner');
assert.ok(ownerFunction);
const compiled = ts.transpileModule(ownerFunction.getText(routeAst) + '\n' + resolver.getText(controllerAst) + '\nclass Controller {\n'
  + controllerMethod.getText(controllerAst) + '\n}\nglobalThis.controller = new Controller();', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

function loadPermissionController(environment = { RHYTHM_QUALIFICATION_SANDBOX: '1' }, list) {
  let row = { id: 'session-local', ownerUserId: 11, sdkSessionId: 'engine-session', cwd: '/synthetic/project' };
  let calls = 0;
  const engine = { hasOwnedEngine: true, catalogGeneration: 7, async listPermissions(directory) {
    calls += 1;
    assert.equal(directory, '/synthetic/project');
    return list ? list() : [{ id: 'permission-a', sessionID: 'engine-session', permission: 'edit', patterns: ['file'] },
      { id: 'foreign', sessionID: 'different-engine-session' }];
  } };
  const repository = { findById: () => row };
  const sdkMap = new Map();
  const errors = [];
  const context = vm.createContext({ process: { env: { ...environment } },
    repo: repository, sessionsRepository: repository, opencodeClient: engine,
    opencodeSessionMap: sdkMap,
    AppError: { notFound: value => Object.assign(new Error(value), { status: 404 }),
      badRequest: value => Object.assign(new Error(value), { status: 400 }) },
  });
  vm.runInContext(compiled, context);
  return { engine, errors, sdkMap, setRow(value) { row = value; }, row: () => row, calls: () => calls,
    async request(userId = 11) {
      const req = { params: { id: 'session-local' }, auth: { user: { id: userId } } };
      const res = { code: 200, body: undefined, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
      let ownerError;
      context.requireAgentSessionOwner(req, res, error => { ownerError = error; }, req.params.id);
      if (ownerError) errors.push(ownerError);
      else await context.controller.listPendingPermissions(req, res, error => errors.push(error));
      return res;
    },
  };
}

for (const environment of [
  { RHYTHM_QUALIFICATION_SANDBOX: '1' },
  { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '/synthetic/manifest.json' },
  { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '' },
]) {
  test(`qualification unavailable permission read is503, never empty success (${JSON.stringify(environment)})`, async () => {
    const h = loadPermissionController(environment);
    h.engine.hasOwnedEngine = false;
    const response = await h.request();
    assert.equal(response.code, 503);
    assert.equal(response.body.error, 'Opencode engine not ready');
    assert.equal(h.calls(), 0);
    assert.deepEqual(h.errors, []);
  });
}

test('session owner/missing mapping errors retain precedence over readiness', async () => {
  const foreign = loadPermissionController(); foreign.engine.hasOwnedEngine = false;
  await foreign.request(12);
  assert.equal(foreign.errors[0].status, 404);
  assert.equal(foreign.calls(), 0);
  const missing = loadPermissionController(); missing.engine.hasOwnedEngine = false; missing.setRow(null);
  await missing.request();
  assert.equal(missing.errors[0].status, 404);
  const unmapped = loadPermissionController(); unmapped.engine.hasOwnedEngine = false;
  unmapped.setRow({ ...unmapped.row(), sdkSessionId: null });
  await unmapped.request();
  assert.equal(unmapped.errors[0].status, 400);
  assert.equal(unmapped.calls(), 0);
});

for (const change of ['generation', 'ownership', 'directory', 'sdk-session', 'live-routing-map']) {
  test(`a delayed permission snapshot is503 after ${change} changes`, async () => {
    const pending = deferred();
    const h = loadPermissionController(undefined, () => pending.promise);
    const response = h.request();
    assert.equal(h.calls(), 1);
    if (change === 'generation') h.engine.catalogGeneration += 1;
    if (change === 'ownership') h.engine.hasOwnedEngine = false;
    if (change === 'directory') h.setRow({ ...h.row(), cwd: '/synthetic/new-project' });
    if (change === 'sdk-session') h.setRow({ ...h.row(), sdkSessionId: 'new-engine-session' });
    if (change === 'live-routing-map') h.sdkMap.set('session-local', 'new-engine-session');
    pending.resolve([{ id: 'obsolete', sessionID: 'engine-session' }]);
    const result = await response;
    assert.equal(result.code, 503);
    assert.equal(result.body.error, 'Opencode engine not ready');
    assert.deepEqual(h.errors, []);
  });
}

test('changed owner during a delayed read is refused before exposing any snapshot', async () => {
  const pending = deferred();
  const h = loadPermissionController(undefined, () => pending.promise);
  const response = h.request();
  h.setRow({ ...h.row(), ownerUserId: 12 });
  pending.resolve([{ id: 'obsolete', sessionID: 'engine-session' }]);
  assert.equal((await response).body, undefined);
  assert.equal(h.errors[0].status, 404);
});

test('healthy qualification read preserves canonical filtering and later recovery', async () => {
  const h = loadPermissionController();
  h.engine.hasOwnedEngine = false;
  assert.equal((await h.request()).code, 503);
  h.engine.hasOwnedEngine = true;
  const response = await h.request();
  assert.equal(response.code, 200);
  assert.equal(response.body.length, 1);
  assert.equal(response.body[0].sessionId, 'session-local');
  assert.equal(response.body[0].permissionID, 'permission-a');
  assert.equal(response.body[0].directory, '/synthetic/project');
  assert.equal(response.body[0].tool, 'edit');
  assert.equal(h.calls(), 1);
});

for (const environment of [{}, { RHYTHM_QUALIFICATION_SANDBOX: '0' }]) {
  test(`ordinary permission behavior remains unchanged (${JSON.stringify(environment)})`, async () => {
    const h = loadPermissionController(environment);
    h.engine.hasOwnedEngine = false;
    assert.equal((await h.request()).code, 200);
    assert.equal(h.calls(), 1);
  });
}

function loadRendererModule(relative, mocks, globals = {}) {
  const file = new URL(relative, import.meta.url);
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, Response, ...globals,
    require(name) { if (Object.hasOwn(mocks, name)) return mocks[name]; throw new Error(`Unexpected renderer import ${name}`); },
  });
  vm.runInContext(compiled, context, { filename: file.pathname });
  return module.exports;
}

test('actual503 controller response preserves an existing renderer permission card', async () => {
  const h = loadPermissionController();
  h.engine.hasOwnedEngine = false;
  const permissions = loadRendererModule('../../../web/src/gateway/permissions.ts', {});
  const decisions = loadRendererModule('../../../web/src/pending-decisions.ts', {
    react: { useRef() { throw new Error('No React render'); }, useState() { throw new Error('No React render'); }, useSyncExternalStore() { throw new Error('No React render'); } },
    './gateway/context': { useGateway() { throw new Error('No React render'); } },
  }, { AbortSignal: { timeout: () => undefined }, fetch: async () => Response.json([]) });
  const retained = { sessionId: 'session-local', permissionID: 'pending-owned', directory: '/synthetic/project',
    tool: 'edit', patterns: ['file'], title: 'Existing pending permission', createdAt: '2026-11-02T00:00:00.000Z' };
  decisions.addPermission('session-local', retained);
  const gateway = { mode: 'live', environment: { enginePort: 4097 }, domains: {
    permissions: permissions.createLivePermissionGateway('http://127.0.0.1:4098', 'synthetic-token', async () => {
      const result = await h.request();
      return Response.json(result.body, { status: result.code });
    }),
  } };
  await assert.rejects(decisions.rehydrateDecisions(gateway, { id: 'session-local', sdkSessionId: 'engine-session', cwd: '/synthetic/project' }), error => error.status === 503);
  assert.equal(decisions.getSnapshot().get('session-local').permissions.get('pending-owned'), retained);
  assert.equal(h.calls(), 0);
});
