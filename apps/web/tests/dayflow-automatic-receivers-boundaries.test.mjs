import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { constants, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

// Only this TypeScript source and the compiler are loaded. All of its runtime imports are sealed below;
// no product module, real SQLite connection, filesystem mutation, listener, subprocess or model is reachable.
const sourceUrl = new URL('./packaged/helpers/dayflow-automatic-receivers.ts', import.meta.url);
const ts = createRequire(sourceUrl)('typescript');
const compiled = ts.transpileModule(readFileSync(sourceUrl, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const revision = '8'.repeat(40);
const root = '/private/tmp/rhythm-ai-fixture-sealed-dayflow';
const dbPath = `${root}/rhythm.db`;
const manifestPath = `${root}/manifest.json`;
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

// A small strict assertion adapter, not a replacement for any custody predicate in the actual helper.
function assertSubset(actual, expected) {
  assert.ok(actual !== null && typeof actual === 'object');
  for (const [key, value] of Object.entries(expected)) {
    if (value !== null && typeof value === 'object') assertSubset(actual[key], value);
    else assert.equal(actual[key], value, key);
  }
}
function sealedExpect(actual) {
  return {
    toBe: expected => assert.equal(actual, expected),
    toEqual: expected => assert.deepEqual(copy(actual), copy(expected)),
    toMatchObject: expected => assertSubset(actual, expected),
    toHaveLength: expected => assert.equal(actual.length, expected),
    toMatch: expected => assert.match(actual, expected),
    toBeGreaterThan: expected => assert.ok(actual > expected),
    not: { toBe: expected => assert.notEqual(actual, expected), toBeNull: () => assert.notEqual(actual, null) },
  };
}
function fakeStat(value) {
  return { ...value, isFile: () => value.type === 'file', isDirectory: () => value.type === 'directory',
    isSymbolicLink: () => value.symlink === true };
}

function makeBoundaryFixture() {
  const receiver = { id: 'session-A', name: '[smoke] dayflow-automatic abcdef12 A', sdkSessionId: 'sdk-A',
    ownerUserId: 71, projectId: 'project-owned', cwd: `${root}/project-owned`, profileId: 'profile-owned' };
  const observation = { canonicalId: 'observation-owned', canonicalContentHash: 'a'.repeat(64),
    canonicalSourceKey: 'context/import-owned.md', sourceId: 'card:owned', ownerUserId: 71, projectId: receiver.projectId };
  const retained = JSON.stringify({ schemaVersion: 1, candidates: [{ reference: {
    canonicalId: observation.canonicalId, ownerUserId: 71, projectId: receiver.projectId, sourceId: observation.sourceId },
    canonicalContentHash: observation.canonicalContentHash, canonicalSourceKey: observation.canonicalSourceKey, contentHash: 'b'.repeat(64) }] });
  return {
    fixture: { fixtureRoot: root, dbPath, ownerUserId: 71, userDataPath: `${root}/electron` },
    manifest: { dayflowAutomaticImport: { schemaVersion: 2, scenario: 'two-tick-three-receivers-v2', sourceRevision: revision } },
    env: { RHYTHM_QUALIFICATION_SANDBOX: '1', RHYTHM_FEATURE_MODEL: '0',
      RHYTHM_QUALIFICATION_WINDOW_PHASE: 'dayflow-automatic', RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath },
    rootStat: { type: 'directory', dev: 10, ino: 100, uid: 501, mode: 0o700, nlink: 1 },
    dbStat: { type: 'file', dev: 10, ino: 200, uid: 501, mode: 0o600, nlink: 1 },
    aliases: {}, receiver, observation, mapping: [{ id: receiver.id }], changes: 1,
    rows: {
      session: { id: receiver.id, name: receiver.name, sdk_session_id: receiver.sdkSessionId, owner_user_id: 71,
        project_id: receiver.projectId, cwd: receiver.cwd, profile_id: receiver.profileId, parent_session_id: null,
        is_system: 0, category: 'chat', archived_at: null, dayflow_context_nonreuse_code: null, dayflow_context_nonreuse_at: null },
      project: { id: receiver.projectId, name: receiver.name.slice(0, -2), cwd: receiver.cwd, archived_at: null },
      dispatch: { id: 'dispatch-A', session_id: receiver.id, sdk_session_id: receiver.sdkSessionId,
        outcome: 'accepted', route_authed: 1, sdk_user_message_id: 'message-user-A', dayflow_context_schema_version: 1,
        dayflow_context_owner_user_id: 71, dayflow_context_project_id: receiver.projectId,
        dayflow_context_sdk_session_id: receiver.sdkSessionId, dayflow_context_sdk_turn_id: 'message-assistant-A',
        dayflow_context_manifest_revision: 3, dayflow_context_manifest_json: retained },
      foreignDispatch: { id: 'dispatch-foreign', dayflow_context_manifest_json: 'preserve foreign history' },
      profile: { id: receiver.profileId, label: 'retain profile' },
    },
    calls: [], timers: new Map(), descriptors: new Map(), nextFd: 90,
  };
}

function loadDayflowBoundary(state = makeBoundaryFixture()) {
  class MockDatabase {
    constructor(file, options) {
      assert.equal(file, dbPath); assert.equal(typeof options.readOnly, 'boolean');
      this.readOnly = options.readOnly;
      state.calls.push(['db-open', file, options.readOnly]);
    }
    exec(sql) {
      state.calls.push(['exec', sql]);
      if (sql === 'BEGIN IMMEDIATE') { assert.equal(this.readOnly, false); this.pending = copy(state.rows); return; }
      if (sql === 'ROLLBACK') {
        this.pending = undefined;
        if (state.rollbackError) throw state.rollbackError;
        return;
      }
      assert.equal(sql, 'COMMIT', 'no other mutating statement is permitted');
      if (state.commitError) throw state.commitError;
      assert.ok(this.pending); state.rows = this.pending; this.pending = undefined;
    }
    prepare(rawSql) {
      const sql = rawSql.replace(/\s+/g, ' ').trim();
      const select = args => {
        if (sql === 'PRAGMA database_list') return copy(state.attached ?? [{ name: 'main', file: dbPath }]);
        if (sql === 'SELECT id FROM agent_sessions WHERE sdk_session_id=?') {
          assert.deepEqual(args, [state.receiver.sdkSessionId]); return copy(state.mapping);
        }
        if (sql.startsWith('SELECT id,name,sdk_session_id,owner_user_id,project_id,cwd,profile_id,parent_session_id,')) {
          assert.deepEqual(args, [state.receiver.id]); return [copy(state.rows.session)];
        }
        if (sql === 'SELECT id,name,cwd,archived_at FROM projects WHERE id=?') {
          assert.deepEqual(args, [state.receiver.projectId]); return [copy(state.rows.project)];
        }
        if (sql === 'SELECT * FROM agent_turn_dispatches WHERE id=?') {
          assert.deepEqual(args, ['dispatch-A']); return [copy(state.rows.dispatch)];
        }
        if (sql === 'SELECT * FROM agent_turn_dispatches WHERE session_id=? AND sdk_session_id=? AND dayflow_context_schema_version IS NOT NULL') {
          assert.deepEqual(args, [state.receiver.id, state.receiver.sdkSessionId]); return [copy(state.rows.dispatch)];
        }
        throw new Error(`Unsealed SQLite read: ${sql}`);
      };
      return { all: (...args) => select(args), get: (...args) => select(args)[0], run: (...args) => {
        assert.equal(this.readOnly, false); assert.ok(this.pending);
        assert.match(sql, /^UPDATE agent_turn_dispatches SET dayflow_context_manifest_json=\?/);
        state.calls.push(['update', sql, copy(args)]);
        if (state.updateError) throw state.updateError;
        // A tiny transaction boundary, not a SQL/custody reimplementation: production code chooses the predicates.
        this.pending.dispatch.dayflow_context_manifest_json = args[0];
        return { changes: state.changes };
      } };
    }
    close() { state.calls.push(['db-close']); }
  }
  const modules = {
    'node:crypto': { createHash }, 'node:path': { default: path }, 'node:sqlite': { DatabaseSync: MockDatabase },
    '../feature-test': { API: 'http://127.0.0.1:4098', expect: sealedExpect, expectedRevision: revision },
    './w2-companions-fixture': { companionFixture() {
      state.calls.push(['companion']);
      if (state.companionError) throw state.companionError;
      return copy(state.fixture);
    } },
    'node:fs': { constants,
      readFileSync(file, encoding) { assert.equal(file, manifestPath); assert.equal(encoding, 'utf8'); return JSON.stringify(state.manifest); },
      realpathSync: file => state.aliases[file] ?? file,
      lstatSync(file) {
        if (file === root) return fakeStat(copy(state.rootStat));
        assert.equal(file, dbPath); return fakeStat(copy(state.dbStat));
      },
      openSync(file, flags) {
        assert.equal(file, dbPath); assert.equal(flags, constants.O_RDONLY | constants.O_NOFOLLOW);
        const fd = state.nextFd++; state.descriptors.set(fd, copy(state.dbStat)); state.calls.push(['fd-open', fd]); return fd;
      },
      fstatSync(fd) { assert.ok(state.descriptors.has(fd)); return fakeStat(copy(state.heldStat ?? state.descriptors.get(fd))); },
      closeSync(fd) { assert.ok(state.descriptors.delete(fd)); state.calls.push(['fd-close', fd]); },
    },
  };
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports,
    process: { env: state.env, getuid: () => 501 },
    setTimeout(callback, ms) { const timer = {}; state.timers.set(timer, { callback, ms }); return timer; },
    clearTimeout(timer) { state.timers.delete(timer); },
    require(name) { assert.ok(Object.hasOwn(modules, name), `Unsealed runtime import: ${name}`); return modules[name]; },
  });
  vm.runInContext(compiled, context, { filename: fileURLToPath(sourceUrl), timeout: 1000 });
  return { helper: module.exports, state };
}

function captureOwnedInput(helper, state) {
  const custody = helper.captureDayflowDatabaseCustody();
  const receiver = helper.captureDayflowReceiver(custody, state.receiver);
  const original = helper.readOwnedDayflowExposure(custody, receiver, state.observation);
  state.calls.length = 0;
  return { custody, receiver, original };
}

for (const kind of ['foreign fixture', 'non-synthetic fixture']) {
  test(`Dayflow fault refuses ${kind} at the actual companion validation boundary`, () => {
    const { helper, state } = loadDayflowBoundary();
    const input = captureOwnedInput(helper, state);
    state.companionError = new Error(`${kind} denied`);
    const before = copy(state.rows);
    assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original), /denied/);
    assert.deepEqual(state.calls, [['companion']]);
    assert.deepEqual(state.rows, before);
  });
}

// These are wrong-custody inputs after an authentic capture, not edited helper predicates.
for (const [name, alter] of [
  ['different fixture root', s => { s.fixture.fixtureRoot = '/private/tmp/foreign-fixture'; }],
  ['different DB path', s => { s.fixture.dbPath = `${root}/foreign.db`; }],
  ['noncanonical root', s => { s.aliases[root] = '/private/tmp/foreign-fixture'; }],
  ['noncanonical DB', s => { s.aliases[dbPath] = '/private/tmp/foreign.db'; }],
  ['root is not a directory', s => { s.rootStat.type = 'file'; }],
  ['root device changed', s => { s.rootStat.dev += 1; }],
  ['root inode changed', s => { s.rootStat.ino += 1; }],
  ['root uid changed', s => { s.rootStat.uid += 1; }],
  ['root symlink', s => { s.rootStat.symlink = true; }],
  ['root is not private', s => { s.rootStat.mode = 0o755; }],
  ['DB device changed', s => { s.dbStat.dev += 1; }],
  ['DB inode changed', s => { s.dbStat.ino += 1; }],
  ['DB uid changed', s => { s.dbStat.uid += 1; }],
  ['DB symlink', s => { s.dbStat.symlink = true; }],
  ['DB is not a regular file', s => { s.dbStat.type = 'directory'; }],
  ['DB is not private', s => { s.dbStat.mode = 0o644; }],
  ['DB hardlink', s => { s.dbStat.nlink = 2; }],
  ['wrong scenario marker', s => { s.manifest.dayflowAutomaticImport.scenario = 'ordinary'; }],
  ['model mode', s => { s.env.RHYTHM_FEATURE_MODEL = '1'; }],
]) {
  test(`Dayflow fault cannot open or update after ${name}`, () => {
    const { helper, state } = loadDayflowBoundary();
    const input = captureOwnedInput(helper, state); alter(state);
    const before = copy(state.rows);
    assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original));
    assert.equal(state.calls.some(([kind]) => kind === 'fd-open' || kind === 'db-open' || kind === 'update'), false);
    assert.deepEqual(state.rows, before);
  });
}

for (const [name, alter] of [
  ['pinned descriptor identity changed', s => { s.heldStat = { ...s.dbStat, ino: 999 }; }],
  ['SQLite reports another database', s => { s.attached = [{ name: 'main', file: '/private/tmp/foreign.db' }]; }],
]) {
  test(`Dayflow fault closes acquired custody and never updates when ${name}`, () => {
    const { helper, state } = loadDayflowBoundary();
    const input = captureOwnedInput(helper, state); alter(state);
    assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original));
    assert.equal(state.calls.some(([kind]) => kind === 'update'), false);
    assert.equal(state.calls.some(([kind, sql]) => kind === 'exec' && sql === 'COMMIT'), false);
    assert.equal(state.descriptors.size, 0);
    assert.equal(state.calls.filter(([kind]) => kind === 'db-open').length, state.calls.filter(([kind]) => kind === 'db-close').length);
  });
}

for (const [name, alter] of [
  ['session nonce changed', s => { s.rows.session.name = '[smoke] unrelated 12345678 A'; }],
  ['session owner changed', s => { s.rows.session.owner_user_id = 72; }],
  ['session project changed', s => { s.rows.session.project_id = 'foreign-project'; }],
  ['SDK mapping is not unique', s => { s.mapping.push({ id: 'foreign-session' }); }],
  ['project ownership label changed', s => { s.rows.project.name = 'foreign project'; }],
  ['dispatch SDK changed', s => { s.rows.dispatch.sdk_session_id = 'foreign-sdk'; }],
  ['retained manifest changed', s => { s.rows.dispatch.dayflow_context_manifest_json = '{}'; }],
  ['retained revision changed', s => { s.rows.dispatch.dayflow_context_manifest_revision += 1; }],
]) {
  test(`Dayflow fault rolls back without UPDATE when ${name}`, () => {
    const { helper, state } = loadDayflowBoundary();
    const input = captureOwnedInput(helper, state); alter(state);
    const before = copy(state.rows);
    assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original));
    assert.deepEqual(state.calls.filter(([kind]) => kind === 'exec'), [['exec', 'BEGIN IMMEDIATE'], ['exec', 'ROLLBACK']]);
    assert.equal(state.calls.some(([kind]) => kind === 'update'), false);
    assert.deepEqual(state.rows, before); assert.equal(state.descriptors.size, 0);
    assert.equal(state.calls.filter(([kind]) => kind === 'db-close').length, 1);
  });
}

test('Dayflow fault rejects an altered original digest before acquiring a database', () => {
  const { helper, state } = loadDayflowBoundary();
  const input = captureOwnedInput(helper, state);
  input.original.manifestSha256 = '0'.repeat(64);
  assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original));
  assert.deepEqual(state.calls, []);
});

test('Dayflow fault commits only one exact captured manifest and preserves all other records', () => {
  const { helper, state } = loadDayflowBoundary();
  const { custody, receiver, original } = captureOwnedInput(helper, state);
  const before = copy(state.rows);
  const result = helper.corruptOwnedDayflowManifest(custody, receiver, original);
  const update = state.calls.filter(([kind]) => kind === 'update');
  assert.equal(update.length, 1);
  assert.equal(update[0][1], "UPDATE agent_turn_dispatches SET dayflow_context_manifest_json=? WHERE id=? AND session_id=? AND sdk_session_id=? AND outcome='accepted' AND route_authed=1 AND dayflow_context_schema_version=1 AND dayflow_context_owner_user_id=? AND dayflow_context_project_id=? AND dayflow_context_sdk_session_id=? AND sdk_user_message_id=? AND dayflow_context_sdk_turn_id=? AND dayflow_context_manifest_revision=? AND dayflow_context_manifest_json=?");
  const malformed = '{"schemaVersion":1,"candidates":';
  assert.deepEqual(update[0][2], [malformed, original.dispatchId, receiver.id, receiver.sdkSessionId,
    receiver.ownerUserId, receiver.projectId, receiver.sdkSessionId, original.sdkUserMessageId,
    original.sdkTurnId, original.revision, original.manifestJson]);
  assert.deepEqual(copy(result), { changedRows: 1, malformedSha256: createHash('sha256').update(malformed).digest('hex') });
  assert.deepEqual(state.rows, { ...before, dispatch: { ...before.dispatch, dayflow_context_manifest_json: malformed } });
  assert.deepEqual(state.calls.filter(([kind]) => kind === 'exec'), [['exec', 'BEGIN IMMEDIATE'], ['exec', 'COMMIT']]);
  assert.equal(state.descriptors.size, 0); assert.equal(state.calls.filter(([kind]) => kind === 'db-close').length, 1);
});

for (const changes of [0, 2]) {
  test(`Dayflow fault cannot COMMIT when compare-and-set affects ${changes} rows`, () => {
    const { helper, state } = loadDayflowBoundary();
    const input = captureOwnedInput(helper, state); state.changes = changes;
    const before = copy(state.rows);
    assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original));
    assert.deepEqual(state.calls.filter(([kind]) => kind === 'exec'), [['exec', 'BEGIN IMMEDIATE'], ['exec', 'ROLLBACK']]);
    assert.deepEqual(state.rows, before); assert.equal(state.descriptors.size, 0);
  });
}

test('Dayflow fault preserves update and rollback failures and closes without deleting retained state', () => {
  const { helper, state } = loadDayflowBoundary();
  const input = captureOwnedInput(helper, state);
  const before = copy(state.rows);
  state.updateError = new Error('update refused'); state.rollbackError = new Error('rollback uncertain');
  assert.throws(() => helper.corruptOwnedDayflowManifest(input.custody, input.receiver, input.original), error => {
    assert.equal(error.name, 'AggregateError');
    assert.deepEqual(Array.from(error.errors), [state.updateError, state.rollbackError]); return true;
  });
  assert.equal(state.calls.some(([kind, sql]) => kind === 'exec' && sql === 'COMMIT'), false);
  assert.deepEqual(state.rows, before); assert.equal(state.descriptors.size, 0);
});

function makeOwnedServer() {
  const server = new EventEmitter();
  server.calls = [];
  server.close = callback => { server.calls.push('close'); server.closed = callback; };
  server.closeAllConnections = () => server.calls.push('closeAllConnections');
  return server;
}

test('Dayflow retained transport closes only its captured Server and awaits its callback', async () => {
  const { helper, state } = loadDayflowBoundary();
  const server = makeOwnedServer(), replacement = makeOwnedServer();
  const transport = { server, cleanup() { throw new Error('destructive cleanup must never run'); } };
  const retained = helper.retainDayflowTransport(transport);
  transport.server = replacement;
  server.emit('request', { method: 'POST', url: '/v1/chat/completions' });
  server.emit('request', { method: 'GET', url: '/v1/models' });
  assert.equal(retained.requests(), 1);
  let settled = false;
  const pending = retained.close().then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false); assert.deepEqual(server.calls, ['close', 'closeAllConnections']);
  assert.deepEqual(replacement.calls, []);
  server.closed(); await pending;
  assert.equal(settled, true); assert.equal(server.listenerCount('request'), 0); assert.equal(state.timers.size, 0);
});

test('Dayflow partial-start transport needs only the exact acquired Server to close', async () => {
  const { helper } = loadDayflowBoundary();
  const server = makeOwnedServer();
  const retained = helper.retainDayflowTransport({ server });
  const pending = retained.close(); server.closed(); await pending;
  assert.deepEqual(server.calls, ['close', 'closeAllConnections']);
});

test('Dayflow transport with no acquired Server refuses closure proof', async () => {
  const { helper, state } = loadDayflowBoundary();
  await assert.rejects(helper.retainDayflowTransport({}).close(), /custody unavailable/);
  assert.equal(state.timers.size, 0);
});

test('Dayflow transport close error and timeout cannot report a completed close', async () => {
  for (const failure of ['error', 'timeout']) {
    const { helper, state } = loadDayflowBoundary();
    const server = makeOwnedServer();
    const pending = helper.retainDayflowTransport({ server }).close();
    const rejection = assert.rejects(pending, /close refused|close unconfirmed/);
    if (failure === 'error') server.closed(new Error('close refused'));
    else {
      const [timer, entry] = [...state.timers][0];
      assert.equal(entry.ms, 10_000); state.timers.delete(timer); entry.callback();
    }
    await rejection;
    assert.deepEqual(server.calls, ['close', 'closeAllConnections']);
    assert.deepEqual(state.calls, [], 'transport retention never opens, edits or deletes fixture state');
  }
});
