import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import crypto from 'node:crypto';
import path from 'node:path';

// UNAPPLIED: parent runs with --experimental-vm-modules in the reviewed private environment.
// Imports are closed; no app, browser, process, listener, filesystem mutation or provider is reachable.
const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = new URL('./packaged/helpers/', import.meta.url);
const canary = 'w5-private-user-11111111-2222-4333-8444-555555555555';
const reply = 'w5-private-reply-66666666-7777-4888-8999-000000000000';
const sources = {
  helper: readFileSync(new URL('cross-01-privacy.ts', root), 'utf8'),
  reporter: readFileSync(new URL('cross-01-privacy-reporter.ts', root), 'utf8'),
  audit: readFileSync(new URL('./packaged/feature-test.ts', import.meta.url), 'utf8'),
  spec: readFileSync(new URL('./packaged/packaged-w5-cross-transcript-logs.spec.ts', import.meta.url), 'utf8'),
};
async function load() {
  const calls = [], context = vm.createContext({ Buffer, URL, process: { env: {} } });
  const delegates = Array.from({ length: 3 }, (_, delegate) => new Proxy({}, {
    get(_target, event) { return (...args) => { calls.push({ delegate, event, args }); }; },
  }));
  const imports = new Map();
  function inert(name, values) {
    if (!imports.has(name)) imports.set(name, new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context }));
    return imports.get(name);
  }
  const helper = new vm.SourceTextModule(ts.transpileModule(sources.helper, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText, { context, identifier: 'helper' });
  const reporter = new vm.SourceTextModule(ts.transpileModule(sources.reporter, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText, { context, identifier: 'reporter', initializeImportMeta(meta) { meta.url = 'file:///sealed/reporter.mjs'; } });
  const requireClosed = name => {
    if (name === 'playwright/package.json') return { version: '1.62.1' };
    if (name === 'playwright/lib/runner') return { runnerReporters: { createReporters: async () => delegates } };
    throw new Error('Unexpected dependency import');
  };
  const linker = name => {
    if (name === 'node:crypto') return inert(name, { createHash: crypto.createHash });
    if (name === 'node:path') return inert(name, { default: path });
    if (name === 'node:module') return inert(name, { createRequire: () => requireClosed });
    if (name === './cross-01-privacy') return helper;
    throw new Error('Unexpected VM import');
  };
  await helper.link(linker); await helper.evaluate();
  await reporter.link(linker); await reporter.evaluate();
  return { h: helper.namespace, Reporter: reporter.namespace.default, calls };
}
function fixture(h, ordinary = false) {
  const suite = { title: '', type: 'root', parent: undefined, _entries: [],
    entries() { return this._entries; }, get suites() { return this._entries.filter(x => x.type !== 'test'); },
    get tests() { return this._entries.filter(x => x.type === 'test'); },
    allTests() { return this._entries.flatMap(x => x.type === 'test' ? [x] : x.allTests()); },
    project() { return { name: 'no-model' }; }, titlePath() { return ['', 'no-model']; },
  };
  const result = { status: 'passed', retry: 0, workerIndex: 2, parallelIndex: 0, duration: 10,
    startTime: new Date(0), errors: [], steps: [], stdout: [], stderr: [], annotations: [], attachments: [] };
  const t = { type: 'test', title: ordinary ? 'ordinary' : h.CROSS_PRIVACY_TITLE, id: ordinary ? 'other' : 'cross',
    location: { file: ordinary ? '/owned/ordinary.spec.ts' : '/owned/' + h.CROSS_PRIVACY_FILE, line: 55, column: 1 },
    parent: suite, results: [result], annotations: [], expectedStatus: 'passed', timeout: 390000,
    titlePath() { return [...this.parent.titlePath(), this.title]; },
    outcome() { return this.results.some(r => r.status !== this.expectedStatus) ? 'unexpected' : 'expected'; },
    ok() { return this.outcome() === 'expected'; }, tags: ['@tier:no-model'],
  }; suite._entries.push(t);
  return { suite, t, result };
}
async function configured() {
  const x = await load(), f = fixture(x.h), reporter = new x.Reporter({ configDir: '/owned',
    jsonOutputFile: '/owned/report.json', htmlOutputFolder: '/owned/html' });
  reporter.onConfigure({ tags: [], projects: [] });
  await reporter.preprocess({}); reporter.onBegin(f.suite); reporter.onTestBegin(f.t, f.result);
  return { ...x, ...f, reporter };
}
const serialized = calls => JSON.stringify(calls.map(c => ({ event: String(c.event), args: c.args.map(a => {
  if (a?.type === 'test') return { title: a.title, results: a.results, annotations: a.annotations };
  if (a?.type === 'root') return a.allTests().map(t => ({ title: t.title, results: t.results }));
  return a;
}) })));

test('CROSS-C1: exact file/title/project only; ordinary event identity is unchanged', async () => {
  const x = await configured(), f = fixture(x.h, true);
  x.reporter.onTestBegin(f.t, f.result); x.reporter.onStdOut('ordinary diagnostic', f.t, f.result);
  assert.equal(x.calls.at(-1).args[0], 'ordinary diagnostic');
  assert.equal(x.calls.at(-1).args[1], f.t); assert.equal(x.calls.at(-1).args[2], f.result);
  assert.equal(x.h.isCrossPrivacyCase({ ...f.t, title: x.h.CROSS_PRIVACY_TITLE }), false);
});
test('CROSS-C2: capture fixture preserves timeout and context options, closes its exact listener on failure', async () => {
  const { h } = await load(); let listener, removed, timeout, used = false;
  const info = { file: '/owned/' + h.CROSS_PRIVACY_FILE, title: h.CROSS_PRIVACY_TITLE,
    project: { name: 'no-model', timeout: 390000 }, config: { reporter: [['/owned/helpers/cross-01-privacy-reporter.ts']] },
    setTimeout(value) { timeout = value; } };
  const args = { playwright: { _instrumentation: { addListener(value) { listener = value; }, removeListener(value) { removed = value; } } },
    ...h.CROSS_PRIVACY_CAPTURE, _combinedContextOptions: { locale: 'en-US', extraHTTPHeaders: { 'x-owned': 'synthetic' } } };
  const error = new Error('controlled failure');
  await assert.rejects(h.crossPrivacyArtifactSetup(args, async () => {
    used = true;
    for (const method of ['runBeforeCreateBrowserContext', 'runBeforeCreateRequestContext']) {
      const options = { locale: 'fr-FR' }; await listener[method](options);
      assert.equal(options.locale, 'fr-FR'); assert.equal(options.extraHTTPHeaders, args._combinedContextOptions.extraHTTPHeaders);
    }
    assert.throws(() => listener.onWillPause(), /unsupported/);
    assert.equal(listener.onApiCallBegin, undefined); assert.equal(listener.runBeforeCloseBrowserContext, undefined);
    throw error;
  }, info), value => value === error);
  assert.equal(used, true); assert.equal(timeout, 390000); assert.equal(removed, listener);
});
test('CROSS-C3: safe errors preserve distinct errors, cause, STOP and numeric source location without original values', async () => {
  const { h } = await load();
  const original = { message: canary, stack: `Error: ${canary}\n at /owned/${h.CROSS_PRIVACY_FILE}:98:2`,
    cause: { message: 'EPERM: operation not permitted ' + reply } };
  const safe = h.crossPrivacyError(original, 'body');
  const text = JSON.stringify(safe); assert.ok(!text.includes(canary) && !text.includes(reply));
  assert.match(text, /STOP/); assert.match(text, /98:2/); assert.ok(safe.cause);
  assert.equal(h.crossPrivacyError({ message: 'HTTP 403' }, 'body').message.includes('STOP'), false);
});
test('CROSS-C4: compressed reporter views remove raw step/error/stdio data before every delegate event', async () => {
  const x = await configured();
  const step = { title: `fill(${canary})`, category: 'pw:api', steps: [], attachments: [], annotations: [],
    duration: 1, startTime: new Date(0), error: { message: reply, snippet: canary }, location: { ...x.t.location, line: 112 } };
  x.result.steps.push(step); x.result.errors.push({ message: canary, snippet: reply });
  x.result.error = x.result.errors[0]; x.result.stdout.push(canary); x.result.stderr.push(Buffer.from(reply));
  x.reporter.onStepBegin(x.t, x.result, step); x.reporter.onStepEnd(x.t, x.result, step);
  x.reporter.onStdOut(canary, x.t, x.result); x.reporter.onStdErr(Buffer.from(reply), x.t, x.result);
  x.result.status = 'failed'; x.reporter.onTestEnd(x.t, x.result);
  assert.ok(!serialized(x.calls).includes(canary)); assert.ok(!serialized(x.calls).includes(reply));
  assert.equal(x.calls.at(-1).args[1].status, 'failed'); assert.equal(x.result.errors[0].message, canary);
});
test('CROSS-C5: suite retained at onBegin sees sanitized late result data at final serialization', async () => {
  const x = await configured(); x.result.errors.push({ message: canary }); x.result.status = 'failed';
  const retained = x.calls.find(c => c.event === 'onBegin').args[0];
  assert.equal(retained.allTests()[0].results[0].errors.length, 1);
  assert.ok(!JSON.stringify(retained.allTests()[0].results[0]).includes(canary));
  assert.equal(retained.allTests()[0].outcome(), 'unexpected');
});
test('CROSS-C6: late unattributed worker failures retain STOP after protected test ends', async () => {
  const x = await configured(); x.reporter.onTestEnd(x.t, x.result);
  x.reporter.onError({ message: 'EACCES ' + canary, cause: { message: reply } }, { workerIndex: 2 });
  assert.match(JSON.stringify(x.calls.at(-1).args[0]), /STOP/);
  assert.ok(!JSON.stringify(x.calls.at(-1).args[0]).includes(canary));
});
test('CROSS-C7: unexpected path/image/trace attachment fails reporting and is never opened or copied', async () => {
  const x = await configured(); x.result.attachments.push({ name: 'trace', contentType: 'application/zip', path: '/forbidden/trace.zip' });
  x.reporter.onTestEnd(x.t, x.result);
  const result = await x.reporter.onEnd({ status: 'passed' }); assert.equal(result.status, 'failed');
  assert.ok(!serialized(x.calls).includes('/forbidden/trace.zip'));
});
test('CROSS-C8: runtime attachment is counts/hash JSON; a real log needle is still an assertion failure input', async () => {
  const { h } = await load(), f = fixture(h);
  const info = { file: f.t.location.file, title: f.t.title, project: { name: 'no-model' }, retry: 0 };
  h.registerCrossPrivacy(info, { sourceRevision: 'a'.repeat(40), specSha256: 'b'.repeat(64), fixtureIdentitySha256: 'c'.repeat(64),
    needles: [canary, reply, '[smoke] Private history request', '[smoke] Private history response'] });
  const attachment = h.crossPrivacyRuntimeAttachment(info, Buffer.from('prefix ' + canary));
  const parsed = JSON.parse(attachment.body.toString());
  assert.equal(parsed.needles[0].count, 1); assert.equal(parsed.bytes, Buffer.byteLength('prefix ' + canary));
  assert.ok(!attachment.body.toString().includes(canary));
  assert.equal(h.crossPrivacyRuntimeAttachment({ ...info, title: 'ordinary' }, Buffer.from(canary)), null);
});
test('CROSS-C9: cycles and unsupported diagnostic values terminate with safe fixed diagnostics', async () => {
  const { h } = await load(), error = { message: canary }; error.cause = error;
  assert.ok(!JSON.stringify(h.crossPrivacyError(error, 'timeout')).includes(canary));
  assert.match(JSON.stringify(h.crossPrivacyError(error, 'timeout')), /cycle|bounded/);
});
test('CROSS-C10: failed/interrupted/timedOut statuses and exact error cardinality are never upgraded', async () => {
  for (const status of ['failed', 'interrupted', 'timedOut']) {
    const x = await configured(); x.result.status = status;
    x.result.errors.push({ message: canary }, { message: reply });
    x.reporter.onTestEnd(x.t, x.result);
    assert.equal(x.calls.at(-1).args[1].status, status); assert.equal(x.calls.at(-1).args[1].errors.length, 2);
    assert.equal((await x.reporter.onEnd({ status })).status, status);
  }
});

test('CROSS-C11: wrong case, capture override and extra raw reporter refuse before use or instrumentation', async () => {
  const { h } = await load(); let actions = 0;
  const info = { file: '/owned/' + h.CROSS_PRIVACY_FILE, title: h.CROSS_PRIVACY_TITLE,
    project: { name: 'no-model', timeout: 390000 }, config: { reporter: [['/owned/helpers/cross-01-privacy-reporter.ts']] },
    setTimeout() { actions++; } };
  const args = { playwright: { _instrumentation: { addListener() { actions++; } } }, ...h.CROSS_PRIVACY_CAPTURE, _combinedContextOptions: {} };
  for (const [a, i] of [[args, { ...info, title: 'ordinary' }], [{ ...args, trace: 'on' }, info],
    [args, { ...info, config: { reporter: [['list'], ['json']] } }]])
    await assert.rejects(h.crossPrivacyArtifactSetup(a, async () => { actions++; }, i), /CROSS-01/);
  assert.equal(actions, 0);
});

test('CROSS-C12: protected file load errors are sanitized before onTestBegin; ordinary load error identity remains', async () => {
  const x = await load(), reporter = new x.Reporter({ configDir: '/owned' });
  await reporter.preprocess({});
  for (const error of [
    { message: canary, snippet: reply, location: { file: '/owned/' + x.h.CROSS_PRIVACY_FILE, line: 17, column: 1 } },
    { message: 'Cannot load "' + x.h.CROSS_PRIVACY_FILE + '": ' + canary },
    { value: '/owned/' + x.h.CROSS_PRIVACY_FILE + ':17:1 ' + canary },
    { message: canary, stack: 'at /owned/' + x.h.CROSS_PRIVACY_FILE + ':17:1' },
  ]) {
    reporter.onError(error);
    assert.ok(!JSON.stringify(x.calls.at(-1).args[0]).includes(canary));
  }
  const ordinary = { message: 'ordinary failure', location: { file: '/owned/other.spec.ts' } };
  reporter.onError(ordinary); assert.equal(x.calls.at(-1).args[0], ordinary);
  const lookalike = { message: 'not-' + x.h.CROSS_PRIVACY_FILE + '.backup ' + canary };
  reporter.onError(lookalike); assert.equal(x.calls.at(-1).args[0], lookalike);
});

test('CROSS-C13: actual feature audit still rejects the raw unexpected line while persisting only counts/hash', async () => {
  const { h } = await load(), tree = ts.createSourceFile('feature-test.ts', sources.audit, ts.ScriptTarget.Latest, true);
  let body;
  const visit = node => {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'audit' && ts.isArrayLiteralExpression(node.initializer)) body = node.initializer.elements[0].getText(tree);
    ts.forEachChild(node, visit);
  }; visit(tree); assert.ok(body);
  const callbacks = [], raw = Buffer.from('[api_server] [ERROR] ' + canary + '\n');
  const info = { file: '/owned/' + h.CROSS_PRIVACY_FILE, title: h.CROSS_PRIVACY_TITLE, project: { name: 'no-model' }, retry: 0,
    async attach(name, value) { callbacks.push({ name, ...value }); } };
  h.registerCrossPrivacy(info, { sourceRevision: 'a'.repeat(40), specSha256: 'b'.repeat(64), fixtureIdentitySha256: 'c'.repeat(64),
    needles: [canary, reply, '[smoke] Private history request', '[smoke] Private history response'] });
  let unroute = 0, ready = 0;
  const globals = { Buffer, path, Map, Set, AbortSignal: { timeout: () => undefined }, expectedRevision: 'a'.repeat(40), ENGINE: 'inert',
    readFileSync: () => JSON.stringify({ schemaVersion: 1, sourceRevision: 'a'.repeat(40) }), statSync: () => ({ size: 0 }),
    fetch: async () => ({ status: 200, json: async () => ({ healthy: true, version: '0.0.0-rhythm-' + 'a'.repeat(40) }) }),
    waitForApiEngineReadiness: async () => { ready++; }, waitForSignedIn: async () => {}, PACKAGED_LOG_PATH: 'inert',
    readHermesAuditLog: () => ({ bytes: raw }), crossPrivacyRuntimeAttachment: h.crossPrivacyRuntimeAttachment,
    hermesSignOutErrorOffsets: () => new Set(), ownedEngineRestart: false, hermesStartSupersededAtSignOut: false, hermesSignOutSpans: [],
    ENGINE_RESTART_LINES: [], HERMES_SIGN_OUT_SUPERSEDED: /never/,
    expect(value, message) { return { toBe: expected => assert.equal(value, expected, message),
      toEqual: expected => assert.deepEqual(JSON.parse(JSON.stringify(value)), JSON.parse(JSON.stringify(expected)), message),
      toMatchObject: expected => { for (const [key, item] of Object.entries(expected)) assert.equal(value[key], item, message); } }; },
  };
  for (const key of ['deletedOwnSessions', 'deletedOwnTasks', 'expiredOwnedApprovalIds', 'absentPrivateArtifactIds', 'stalePrivateProfileIds',
    'retiredProposalApprovals', 'inconclusiveReviewerCycles', 'failedOwnedScheduledRuns', 'deniedColonyChannels', 'colonyOwnershipDenials', 'ownedApiErrorLines']) globals[key] = new Map();
  const code = ts.transpileModule('(' + body + ')', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const audit = vm.runInNewContext(code, globals);
  await assert.rejects(audit({ page: {}, packaged: { appPath: '/inert', pageErrors: [], page: { async unrouteAll() { unroute++; } } } }, async () => {}, info),
    error => error.message.includes('unexpected app errors') && error.actual[0].includes(canary));
  assert.equal(ready, 1); assert.equal(unroute, 1); assert.equal(callbacks.length, 1);
  assert.equal(JSON.parse(callbacks[0].body).needles[0].count, 1); assert.ok(!callbacks[0].body.toString().includes(canary));
});

test('CROSS-C14: ordinary audit attachment and ordinary failed result remain unchanged', async () => {
  const x = await configured(), f = fixture(x.h, true);
  f.result.status = 'failed'; f.result.errors.push({ message: 'ordinary failure' });
  f.result.attachments.push({ name: 'runtime-output', body: Buffer.from('ordinary diagnostic'), contentType: 'text/plain' });
  x.reporter.onTestEnd(f.t, f.result);
  assert.equal(x.calls.at(-1).args[1], f.result); assert.equal(x.calls.at(-1).args[0], f.t);
});

test('CROSS-C15: actual log inventory propagates permission refusal and refuses incomplete depth', async () => {
  const tree = ts.createSourceFile('privacy.spec.ts', sources.spec, ts.ScriptTarget.Latest, true);
  const node = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'logFiles');
  assert.ok(node);
  const code = ts.transpileModule(node.getText(tree) + '\nlogFiles;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const codeName of ['EACCES', 'EPERM', 'EIO']) {
    const failure = Object.assign(new Error('controlled refusal'), { code: codeName });
    const read = vm.runInNewContext(code, { path, readdir: async () => { throw failure; } });
    await assert.rejects(read('/inert'), error => error === failure);
  }
  const absent = vm.runInNewContext(code, { path, readdir: async () => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); } });
  assert.equal((await absent('/inert')).length, 0);
  // Regression caught: ordinary plugin dependency trees reached depth 14, so a
  // depth-8 guard failed before discovering every log even without a privacy leak.
  for (const maximumDepth of [14, 32]) {
    const directories = ['/inert'];
    for (let depth = 1; depth <= maximumDepth; depth++)
      directories.push(path.join(directories.at(-1), depth === maximumDepth ? 'logs' : 'nested'));
    const entries = new Map(directories.map((directory, index) => [directory, index < maximumDepth
      ? [{ name: path.basename(directories[index + 1]), isDirectory: () => true, isFile: () => false }]
      : [{ name: 'engine.log', isDirectory: () => false, isFile: () => true }]]));
    entries.get('/inert').push({ name: 'logs', isDirectory: () => true, isFile: () => false });
    entries.set('/inert/logs', [{ name: 'shallow.log', isDirectory: () => false, isFile: () => true }]);
    const visited = [];
    const complete = vm.runInNewContext(code, { path, readdir: async (directory, options) => {
      assert.equal(options.withFileTypes, true); assert.ok(entries.has(directory));
      visited.push(directory); return entries.get(directory);
    } });
    assert.deepEqual(Array.from(await complete('/inert')).sort(),
      ['/inert/logs/shallow.log', path.join(directories.at(-1), 'engine.log')].sort());
    assert.deepEqual(visited, [...directories, '/inert/logs']);
  }
  const attempted = [];
  const deep = vm.runInNewContext(code, { path, readdir: async directory => {
    const depth = path.relative('/inert', directory).split(path.sep).filter(Boolean).length;
    assert.ok(depth <= 32, 'depth 33 must refuse before reading that directory');
    attempted.push(directory);
    return [{ name: depth === 32 ? 'logs' : 'nested', isDirectory: () => true, isFile: () => false }];
  } });
  await assert.rejects(deep('/inert'), /inventory depth limit/);
  assert.equal(attempted.length, 33); // root through depth 32, with no silent truncation.
  assert.equal(attempted.at(-1), path.join('/inert', ...Array(32).fill('nested')));
});

test('CROSS-C16: pre-begin stderr uses exact file attribution and preserves ordinary associated output', async () => {
  const x = await load(), reporter = new x.Reporter({ configDir: '/owned' });
  await reporter.preprocess({});
  const privateChunk = Buffer.from('/owned/' + x.h.CROSS_PRIVACY_FILE + ':18:2 EPERM ' + canary);
  reporter.onStdErr(privateChunk);
  assert.match(x.calls.at(-1).args[0], /STOP/); assert.ok(!x.calls.at(-1).args[0].includes(canary));
  const ordinary = Buffer.from('other.spec.ts ordinary diagnostic');
  reporter.onStdErr(ordinary); assert.equal(x.calls.at(-1).args[0], ordinary);
  const f = fixture(x.h, true);
  reporter.onStdErr(privateChunk, f.t, f.result); assert.equal(x.calls.at(-1).args[0], privateChunk);
});
