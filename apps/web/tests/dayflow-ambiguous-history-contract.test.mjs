// Proposed adoption: apps/web/tests/dayflow-ambiguous-history-contract.test.mjs.
// Actual gateway + guard modules and the packaged assertion statements run in closed VMs.
// Database, socket, engine and UI boundaries are inert; no app/bootstrap/runtime is imported.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const proposedRoot = fileURLToPath(new URL('../../../', import.meta.url));
const root = existsSync(path.join(proposedRoot, 'apps/api_server/src/services/ws_gateway.ts'))
  ? proposedRoot : fileURLToPath(new URL('../../checkout/', import.meta.url));
const ts = createRequire(path.join(root, 'apps/web/package.json'))('typescript');
const specFile = path.join(root, 'apps/web/tests/packaged/packaged-w7-dayflow-automatic-import.spec.ts');
const copy = value => JSON.parse(JSON.stringify(value));
const unexpected = () => { throw new Error('Sealed boundary reached an unapproved side effect'); };

function loadSealedDayflowModule(relative, imports) {
  assert.ok(['apps/api_server/src/services/ws_gateway.ts',
    'apps/api_server/src/services/dayflow_receiving_history_guard.ts',
    'apps/api_server/src/security/workspace_project_access.ts'].includes(relative));
  const filename = path.join(root, relative);
  const output = ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, Buffer, URL,
    console: { error: unexpected, warn: unexpected, log: unexpected },
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unreviewed source import: ${name}`);
      return imports[name];
    },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

function makeDayflowHistoryHold({ readable = false, lookupFails = false } = {}) {
  const calls = [];
  const row = { id: 'session-A', sdkSessionId: 'sdk-A', cwd: '/synthetic-project',
    agentKind: '__pending__', ownerUserId: 71, projectId: 'project-A' };
  const dispatches = [{ id: 'dispatch-A', outcome: 'accepted', route_authed: 1,
    sdk_session_id: 'sdk-A', dayflow_context_schema_version: 1 }];
  const state = { calls, row, dispatches, marker: null, frames: [] };
  const guardImports = {
    '../contracts/dayflow_coordinator_reader_contract': {
      sameDayflowQualifiedEvidenceCandidate: unexpected, sameDayflowQualifiedEvidenceRenewal: unexpected,
    },
    '../contracts/dayflow_provider_admission_contract': {},
    '../integrations/dayflow/persisted_qualification_authority': {},
    '../repositories/dayflow_receiving_context_repository': {},
  };
  const { DayflowReceivingHistoryGuard } = loadSealedDayflowModule(
    'apps/api_server/src/services/dayflow_receiving_history_guard.ts', guardImports);
  const guard = new DayflowReceivingHistoryGuard({
    records: {
      listSdkHistory(sdk) { assert.equal(sdk, row.sdkSessionId); calls.push('history-read'); return readable ? [] : null; },
      markSdkUnsafe(sdk, code) { assert.equal(sdk, row.sdkSessionId); calls.push('sticky-marker'); state.marker = code; return true; },
    }, reader: {}, authority: {},
  });
  // The new independent workspace predicate is real. Its repository boundary
  // describes a legacy public project with no private/worktree roots; this
  // suite owns Dayflow history behavior, not the separately tested private ACL.
  const workspaceAccess = loadSealedDayflowModule('apps/api_server/src/security/workspace_project_access.ts', {
    '../database/db': { getDb: () => ({ prepare(sql) {
      assert.match(sql, /SELECT project_id,worktree_path FROM agent_sessions/); return { all: () => [] };
    } }) },
    '../config/env': { env: { dbClient: 'sqlite' } },
    '../repositories/projects_repository': { ProjectsRepository: class {
      findById(id) { assert.equal(id, row.projectId); return { id, cwd: row.cwd, ownerUserId: null, archivedAt: null }; }
      list() { return []; }
    } },
    '../errors/app_error': {},
    './workspace_project_paths': { canonicalWorkspaceDirectory: directory => directory, workspaceRootsOverlap: unexpected },
  });
  const gatewayImports = {
    '../security/workspace_project_access': workspaceAccess,
    http: {},
    ws: { WebSocketServer: class { constructor() { unexpected(); } }, WebSocket: { OPEN: 1 } },
    '../utils/app_events': { appEvents: { on: unexpected, emit: unexpected } },
    '../repositories/agent_sessions_repository': { AgentSessionsRepository: class {
      findById(id) { assert.equal(id, row.id); calls.push('session-read'); if (lookupFails) throw new Error('sealed missing identity'); return row; }
    } },
    '../repositories/agent_configs_repository': { AgentConfigsRepository: class { constructor() { unexpected(); } }, agentConfigExecutionBlockReason: unexpected },
    './opencode_engine': { opencodeSessionMap: new Map([[row.id, row.sdkSessionId]]), opencodeClient: {
      // Service adapter seam only. The actual guard decides the hold; no SDK/projection permission is invented.
      async assertDayflowSdkHistoryMayBeReused(sdk) {
        calls.push('history-guard');
        if (!(await guard.revalidateBeforeSdk(sdk))) throw new Error('sealed history hold');
      },
      promptAsync: unexpected, createSession: unexpected,
    } },
    './opencode_client_service': { isOrgReviewerSession: unexpected, taskScopeForSession: unexpected },
    './pty_proxy': { bridgePty: unexpected, ptyEngineUrl: unexpected },
    './skill_retrieval': { buildSkillsPreface: unexpected, isSkillInjectionEnabled: unexpected },
    './automatic_memory_preface': { prepareAutomaticMemoryPreface: unexpected },
    '../repositories/agent_skills_repository': { AgentSkillsRepository: class { constructor() { unexpected(); } } },
    '../middleware/local_agent_surface_guard': { isAllowedLocalAgentSurfaceRequest: unexpected },
    '../middleware/auth_middleware': { resolveLocalOrCloudBearer: unexpected },
    './agent_profile_scope': { resolveProfileScope: unexpected },
    './turn_redispatch': { retainTurn: unexpected },
    './org_proposal_experiment_service': {
      commitReservedTreatmentDispatch: unexpected, markRunEnrollmentPreDispatchFailed: unexpected,
      markRunEnrollmentTargetDrifted: unexpected, prepareReservedTreatment: unexpected,
      reserveRunEnrollment: unexpected, RunEnrollmentProfileCollisionError: class extends Error {},
    },
    './attachment_hosting': { normalizePartAttachments: unexpected },
  };
  const gateway = loadSealedDayflowModule('apps/api_server/src/services/ws_gateway.ts', gatewayImports);
  state.send = () => gateway.handleInputFrame({ send: raw => state.frames.push(JSON.parse(raw)) },
    { v: 1, type: 'session.input', id: row.id, data: 'sealed hold request' });
  return state;
}

function actualAmbiguousHistoryAssertions() {
  const source = readFileSync(specFile, 'utf8');
  const ast = ts.createSourceFile(specFile, source, ts.ScriptTarget.Latest, true);
  const blocks = [];
  const visit = node => {
    if (ts.isFunctionExpression(node) && node.name?.text === 'testAutomaticDayflowReceivers') {
      for (const statement of node.body.statements) {
        if (ts.isTryStatement(statement)) blocks.push(statement.tryBlock.statements);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  const matches = blocks.flatMap(statements => [...statements].flatMap((statement, index) =>
    ts.isExpressionStatement(statement) && statement.getText(ast).includes("page.getByRole('alert')")
      ? [{ statements, index }] : []));
  assert.equal(matches.length, 1, 'one actual ambiguous-history alert assertion');
  const { statements, index } = matches[0];
  assert.ok(statements[index + 1].getText(ast).includes('dispatchRows(receivers.A!'), 'next statement must assert actual dispatch rows');
  return ts.transpileModule(`async function run() {\n${statements[index].getText(ast)}\n${statements[index + 1].getText(ast)}\n}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

async function runDayflowAmbiguousAssertions(state, { frames = state.frames, rows = state.dispatches } = {}) {
  const expect = actual => ({
    toEqual: expected => assert.deepEqual(copy(actual), copy(expected)),
    async toBeVisible() { assert.equal(actual.matches, true, 'the actual gateway error must satisfy the packaged exact alert assertion'); },
  });
  expect.poll = callback => ({ async toEqual(expected) { expect(await callback()).toEqual(expected); } });
  const context = vm.createContext({ expect, receivers: { A: state.row }, beforeHoldDispatchRows: copy(state.dispatches),
    dispatchRows(receiver) { assert.equal(receiver.id, state.row.id); return copy(rows); },
    page: { getByRole(role) { assert.equal(role, 'alert'); return { filter({ hasText }) {
      return { matches: frames.some(frame => frame.id === state.row.id && hasText.test(frame.message)) };
    } }; } },
  });
  new vm.Script(actualAmbiguousHistoryAssertions(), { filename: 'actual-packaged-history-assertions' }).runInContext(context);
  await context.run();
}

test('actual guard holds unreadable history before gateway dispatch and preserves its original identity', async () => {
  const state = makeDayflowHistoryHold();
  const before = copy(state.dispatches);
  await state.send();
  assert.deepEqual(state.frames, [{ v: 1, type: 'error', id: 'session-A',
    message: 'SDK history is withheld because Dayflow dependencies changed.' }]);
  assert.equal(state.marker, 'dayflow_dependency_revalidation_failed');
  assert.deepEqual(state.calls, ['session-read', 'history-guard', 'history-read', 'sticky-marker']);
  assert.deepEqual(state.dispatches, before);
});

test('readable zero-history control passes the guard and reaches the independent profile prerequisite', async () => {
  const state = makeDayflowHistoryHold({ readable: true });
  await state.send();
  assert.equal(state.marker, null);
  assert.deepEqual(state.calls, ['session-read', 'history-guard', 'history-read', 'session-read']);
  assert.equal(state.frames.length, 1);
  assert.equal(state.frames[0].message,
    "This chat was created in a legacy state ('__pending__'). "
    + 'Close it and open a new chat from the task — the new '
    + 'flow lets you pick the model before sending. (#653)');
});

test('unavailable identity control refuses before history or provider work', async () => {
  const state = makeDayflowHistoryHold({ lookupFails: true });
  await state.send();
  assert.deepEqual(state.calls, ['session-read']);
  assert.equal(state.marker, null);
  assert.deepEqual(state.frames, [{ v: 1, type: 'error', id: 'session-A', message: 'Session identity is unavailable.' }]);
});

test('actual packaged assertions accept the real early gateway hold with unchanged rows', async () => {
  const state = makeDayflowHistoryHold();
  await state.send();
  await runDayflowAmbiguousAssertions(state);
});

test('actual packaged assertions reject a generic enqueue failure instead of the history hold', async () => {
  const state = makeDayflowHistoryHold();
  await state.send();
  await assert.rejects(runDayflowAmbiguousAssertions(state, { frames: [
    { id: state.row.id, message: 'Could not enqueue prompt in Opencode engine.' },
  ] }), /actual gateway error/);
});

test('actual packaged assertions reject a different accepted dispatch ID', async () => {
  const state = makeDayflowHistoryHold();
  await state.send();
  await assert.rejects(runDayflowAmbiguousAssertions(state, { rows: [{ ...state.dispatches[0], id: 'different-dispatch' }] }),
    error => error instanceof assert.AssertionError && error.operator === 'deepStrictEqual');
});

test('actual packaged assertions reject a newly allocated rejected dispatch', async () => {
  const state = makeDayflowHistoryHold();
  await state.send();
  await assert.rejects(runDayflowAmbiguousAssertions(state, { rows: [
    ...state.dispatches, { ...state.dispatches[0], id: 'new-dispatch', outcome: 'rejected' },
  ] }), error => error instanceof assert.AssertionError && error.operator === 'deepStrictEqual');
});

function actualDayflowHoldObserver() {
  const source = readFileSync(specFile, 'utf8');
  const ast = ts.createSourceFile(specFile, source, ts.ScriptTarget.Latest, true);
  const names = ['inputCounts', 'historyHoldFrames', 'sockets', 'observeSocket'];
  const declarations = new Map();
  const visit = node => {
    if (ts.isFunctionExpression(node) && node.name?.text === 'testAutomaticDayflowReceivers') {
      for (const statement of node.body.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && names.includes(declaration.name.text)) {
            assert.ok(!declarations.has(declaration.name.text));
            declarations.set(declaration.name.text, statement.getText(ast));
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(declarations.size, names.length, 'actual bounded observer declarations must exist');
  const program = names.map(name => declarations.get(name)).join('\n')
    + '\n({ observeSocket, count: () => historyHoldFrames, inputs: () => inputCounts, sockets });';
  const context = vm.createContext({ fault: undefined, receivers: { A: { id: 'session-A' } } });
  const output = ts.transpileModule(program, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const observer = new vm.Script(output, { filename: 'actual-dayflow-socket-observer' }).runInContext(context);
  const handlers = new Map();
  const socket = { on(name, callback) { assert.ok(!handlers.has(name)); handlers.set(name, callback); } };
  observer.observeSocket(socket);
  return { observer, handlers, context, socket };
}

test('actual bounded observer counts only the exact post-fault A-owned error and caps its diagnostic', () => {
  const { observer, handlers, context, socket } = actualDayflowHoldObserver();
  const received = handlers.get('framereceived');
  assert.equal(typeof received, 'function');
  assert.equal(observer.sockets.get(socket).received, received);
  const good = { v: 1, type: 'error', id: 'session-A',
    message: 'SDK history is withheld because Dayflow dependencies changed.' };
  received({ payload: JSON.stringify(good) });
  assert.equal(observer.count(), 0, 'pre-fault traffic is not this observation');
  context.fault = { malformedSha256: 'a'.repeat(64), changedRows: 1 };
  for (const changed of [
    { ...good, id: 'session-foreign' },
    { ...good, message: 'Could not enqueue prompt in Opencode engine.' },
    { ...good, type: 'output' },
    { ...good, v: 2 },
  ]) received({ payload: JSON.stringify(changed) });
  received({ payload: '{invalid' });
  received({ payload: JSON.stringify({ ...good, padding: 'x'.repeat(1025) }) });
  assert.equal(observer.count(), 0);
  received({ payload: JSON.stringify(good) });
  assert.equal(observer.count(), 1);
  received({ payload: JSON.stringify(good) });
  received({ payload: JSON.stringify(good) });
  assert.equal(observer.count(), 2, 'duplicate diagnostic is bounded');
  assert.deepEqual(copy(observer.inputs()), {});
  const sent = handlers.get('framesent');
  assert.equal(observer.sockets.get(socket).sent, sent);
  sent({ payload: JSON.stringify({ type: 'session.input', id: 'session-A' }) });
  assert.deepEqual(copy(observer.inputs()), { 'session-A': 1 }, 'existing send counts remain independent');
});
