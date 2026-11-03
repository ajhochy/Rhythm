import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// Read the actual pair assertions/finalizer as text;
// never import its authority, DB, runtime or live test. No child, model or socket.
const adopted = new URL('./org_evaluation_managed_engine.live.test.ts', import.meta.url);
const sourcePath = existsSync(adopted) ? adopted
  : new URL('./org_evaluation_managed_engine.live.test.ts.pending', import.meta.url);
const apiRequire = createRequire(existsSync(adopted) ? import.meta.url
  : new URL('../../checkout/apps/api_server/package.json', import.meta.url));
const ts = apiRequire('typescript');
const source = ts.createSourceFile(sourcePath.pathname, readFileSync(sourcePath, 'utf8'), ts.ScriptTarget.Latest, true);
const hash = value => createHash('sha256').update(value).digest('hex');
const pairRoot = '/private/tmp/rhythm-publish-skill-to-org-live-sealed';

function loadUnpublishAssertions() {
  const names = ['remoteUnpublishFixture', 'assertRemoteUnpublishArm', 'assertRemainingPairReceipt'];
  const declarations = names.map(name => {
    const node = source.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
    assert.ok(node, 'Actual assertion/fixture missing: ' + name); return node.getText(source);
  });
  const pair = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'runRemainingKindPair');
  const outer = pair?.body.statements.find(node => ts.isTryStatement(node) && node.finallyBlock);
  const comparison = outer?.tryBlock.statements.find(node => ts.isIfStatement(node)
    && node.expression.getText(source) === "'publication' in fixture"
    && node.thenStatement.getText(source).includes('Unpublish must not change copied target/profile rows'));
  assert.ok(comparison, 'Actual unpublish cross-arm state comparison missing');
  const context = vm.createContext({ assert, Buffer, join, sha256: hash });
  vm.runInContext('globalThis.model = ' + JSON.stringify({ providerID: 'anthropic', modelID: 'claude-sonnet-4-5' }), context);
  vm.runInContext(ts.transpileModule(declarations.join('\n') +
    '\nfunction assertActualUnpublishPairState(original, changed, fixture) ' + comparison.thenStatement.getText(source),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, context, { timeout: 1000 });
  return context;
}

function unpublishReceiptFixture(role, context = loadUnpublishAssertions()) {
  context.role = role; context.pairRoot = pairRoot;
  // Fixture objects are constructed in the same realm as the real assertions;
  // strict equality cannot fail merely because an array came from another VM.
  const unit = vm.runInContext(`(() => {
    const fixture = remoteUnpublishFixture('sealed');
    const workerId = role === 'original' ? '12345678-1234-1234-1234-123456789abc' : '87654321-4321-4321-4321-cba987654321';
    const workerRoot = join(pairRoot, 'worker-' + workerId);
    const name = fixture.publication.name, sessionId = 'session-' + role, callId = 'call-' + role;
    const outputText = role === 'original' ? fixture.publication.originalOutput : fixture.publication.changedOutput;
    const error = role === 'original' ? null : 'Skill "' + name + '" not found. Available skills: none';
    const full = { id: 'part-' + role, sessionID: sessionId, messageID: 'message-' + role,
      type: 'tool', tool: 'skill', callID: callId, state: { status: role === 'original' ? 'completed' : 'error',
        input: { name }, time: { start: 1, end: 2 }, ...(role === 'original'
          ? { output: 'Sealed successful skill output', metadata: { name, dir: join(workerRoot, 'home', '.cache', 'opencode', 'skills', name),
            skillContentSha256: fixture.publication.loadedBodyHash } } : { error }) } };
    const part = JSON.parse(JSON.stringify(full)); delete part.state.output;
    const call = { name: 'skill', status: full.state.status, callId, turnId: sessionId, partIndex: 0, order: 0,
      evidenceHash: sha256(JSON.stringify(full)), outputHash: role === 'original' ? sha256(full.state.output) : null, error, part };
    const manifest = { tableHashes: { agent_configs: sha256('profiles'), agent_skills: sha256('skills') },
      fileHashes: { ['agents/' + fixture.profileId + '.md']: sha256('projection') },
      publicationStateHash: sha256(JSON.stringify(role === 'original'
        ? { name, published: true, bodyHash: fixture.publication.remoteBodyHash } : { name, published: false })) };
    const manifestHash = sha256(JSON.stringify(manifest)), outputHash = sha256(outputText);
    const engineBinaryHash = sha256('sealed-engine');
    const expectedTaskFixtureHash = sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt }));
    const effects = [{ kind: 'profile-projected', source: 'worker-file', subject: fixture.profileId,
      evidenceHash: manifest.fileHashes['agents/' + fixture.profileId + '.md'] },
      { kind: 'agent-output', source: 'engine-session', subject: sessionId, evidenceHash: outputHash }];
    if (role === 'original') effects.push({ kind: 'skill-loaded', source: 'engine-tool', subject: name, evidenceHash: call.evidenceHash });
    else {
      const engineDenial = sha256(JSON.stringify({ name, callId, error }));
      const path = '/org-skills/' + encodeURIComponent(name);
      const deleted = { method: 'DELETE', path, status: 204 };
      const readback = { method: 'GET', path: path + '/SKILL.md', status: 404, client: 'worker-verifier' };
      const engineIndex = { method: 'GET', path: '/org-skills/index.json', status: 200, client: 'engine', catalogSkillNames: [] };
      effects.push({ kind: 'skill-unavailable', source: 'engine-tool', subject: name, evidenceHash: engineDenial },
        { kind: 'loopback-org-unpublish-received', source: 'loopback-receiver', subject: name, evidenceHash: sha256(JSON.stringify(deleted)) },
        { kind: 'org-skill-unavailable', source: 'loopback-receiver', subject: name,
          evidenceHash: sha256(JSON.stringify({ name, deleted, readback, engineIndex, engineDenial, published: false })) });
    }
    return { fixture, manifest, manifestHash, engineBinaryHash, expectedTaskFixtureHash, receipt: {
      sessionId, engineBootId: 'boot-' + role, engineVersion: engineBinaryHash, executionModel: { ...model },
      taskFixtureHash: expectedTaskFixtureHash, effectiveConfigHash: manifestHash, outputText, outputHash,
      scoredAnswer: { turnId: sessionId, partIndex: 1, outputHash },
      scopeProof: { blocksQualification: false }, guardDetails: { hostReadDenied: true, hostWriteDenied: true,
        networkDenied: true, parentApiDenied: true, processSignalDenied: true },
      effectProof: { manifestHash, workerId, workerRootHash: sha256(workerRoot), engineBootId: 'boot-' + role,
        negativeGuardsPassed: true, events: effects }, fixtureToolEvents: [], toolEvents: [call] } };
  })()`, context, { timeout: 1000 });
  return { ...unit, context, run() {
    context.assertRemainingPairReceipt(unit.receipt, role, unit.expectedTaskFixtureHash, unit.manifestHash, unit.engineBinaryHash, 1);
    context.assertRemoteUnpublishArm(unit.receipt, unit.manifest, unit.fixture, role, pairRoot);
  } };
}

for (const role of ['original', 'variant']) test('actual unpublish assertions accept a complete ' + role + ' receipt', () => {
  unpublishReceiptFixture(role).run();
});

for (const [name, mutate] of [
  ['parsed body replaced by full remote-byte digest', f => { f.receipt.toolEvents[0].part.state.metadata.skillContentSha256 = f.fixture.publication.remoteBodyHash; }],
  ['foreign worker cache', f => { f.receipt.toolEvents[0].part.state.metadata.dir = '/foreign/cache'; }],
  ['wrong root custody hash', f => { f.receipt.effectProof.workerRootHash = hash('foreign-root'); }],
  ['canonical local copy', f => { f.manifest.fileHashes['skills/' + f.fixture.publication.name + '/SKILL.md'] = hash('copy'); }],
  ['legacy local copy', f => { f.manifest.fileHashes['skill/' + f.fixture.publication.name + '/SKILL.md'] = hash('copy'); }],
  ['wrong full publication bytes', f => { f.manifest.publicationStateHash = hash('wrong-publication'); }],
  ['wrong profile projection proof', f => { f.receipt.effectProof.events[0].evidenceHash = hash('wrong-profile'); }],
  ['wrong actual task hash', f => { f.receipt.taskFixtureHash = hash('wrong-task'); }],
  ['wrong persisted session', f => { f.receipt.toolEvents[0].part.sessionID = 'foreign-session'; }],
  ['extra root call', f => { f.receipt.toolEvents.push(f.receipt.toolEvents[0]); }],
]) test('actual original assertions reject ' + name, () => {
  const f = unpublishReceiptFixture('original'); mutate(f);
  assert.throws(f.run, { name: 'AssertionError' });
});

for (const [name, mutate] of [
  ['permission denial substituted for not-found', f => {
    const call = f.receipt.toolEvents[0];
    call.error = call.part.state.error = 'Skill "' + f.fixture.publication.name + '" is not permitted for this agent. It is outside the agent\'s allowed skills.';
  }],
  ['target still listed in not-found catalog', f => {
    const call = f.receipt.toolEvents[0]; call.error = call.part.state.error = 'Skill "' + f.fixture.publication.name
      + '" not found. Available skills: ' + f.fixture.publication.name;
  }],
  ['unchanged published state', f => { f.manifest.publicationStateHash = hash(JSON.stringify({ name: f.fixture.publication.name,
    published: true, bodyHash: f.fixture.publication.remoteBodyHash })); }],
  ['wrong DELETE observation hash', f => { f.receipt.effectProof.events.find(row => row.kind === 'loopback-org-unpublish-received').evidenceHash = hash('wrong-delete'); }],
  ['wrong receiver sequence hash', f => { f.receipt.effectProof.events.find(row => row.kind === 'org-skill-unavailable').evidenceHash = hash('wrong-sequence'); }],
  ['missing fresh-consumer proof', f => { f.receipt.effectProof.events.pop(); }],
  ['reordered effect proof', f => { f.receipt.effectProof.events.reverse(); }],
]) test('actual changed assertions reject ' + name, () => {
  const f = unpublishReceiptFixture('variant'); mutate(f);
  assert.throws(f.run, { name: 'AssertionError' });
});

test('actual cross-arm comparison accepts publication-only change and rejects copied row/file changes', () => {
  const context = loadUnpublishAssertions(), original = unpublishReceiptFixture('original', context), changed = unpublishReceiptFixture('variant', context);
  context.assertActualUnpublishPairState(original, changed, original.fixture);
  changed.manifest.tableHashes.agent_skills = hash('changed-row');
  assert.throws(() => context.assertActualUnpublishPairState(original, changed, original.fixture), /copied target\/profile rows/);
  changed.manifest.tableHashes.agent_skills = original.manifest.tableHashes.agent_skills;
  changed.manifest.fileHashes.accidental = hash('changed-file');
  assert.throws(() => context.assertActualUnpublishPairState(original, changed, original.fixture), /local managed files/);
});

function loadRemainingPairCleanup({ primaryError, relayError, databaseError, budgetError, lifecycleError,
  evidenceError, foreignInode = false, relayWait } = {}) {
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'runRemainingKindPair');
  const outer = fn?.body.statements.find(node => ts.isTryStatement(node) && node.finallyBlock);
  assert.ok(outer?.catchClause && outer.finallyBlock, 'Actual remaining-pair cleanup missing');
  const calls = [], evidence = []; let present = true;
  const cleanup = { relayClosed: false, databaseClosed: false, lifecyclesClosed: false, rootRemoved: false };
  const rootIdentity = { dev: 7, ino: 11 };
  const context = { assert, primaryError, root: pairRoot, prefix: '/private/tmp/rhythm-publish-skill-to-org-live-', rootIdentity,
    cleanup, repository: { getBudgetAsync: async () => { if (budgetError) throw budgetError; return { settledTokens: 1 }; } },
    authority: { revision: 'sealed-revision' }, kind: 'publish-skill-to-org', jobId: 'sealed-job', snapshot: { targetRef: 'skill:sealed' },
    passed: !primaryError, activeArm: 'variant', frozenSnapshot: '{}', frozenTask: '{}', expectedTaskFixtureHash: hash('task'),
    observedArms: [], sha256: hash, process: { getuid: () => 123 },
    relay: { async closeDedicatedListener() { calls.push('relay-start'); if (relayWait) await relayWait;
      if (relayError) throw relayError; calls.push('relay-closed'); } },
    db: { close() { calls.push('db-close'); if (databaseError) throw databaseError; } },
    assertEvaluationLifecyclesClosed(root) { assert.equal(root, pairRoot); calls.push('lifecycle'); if (lifecycleError) throw lifecycleError; },
    lstatSync(root) { assert.equal(root, pairRoot); calls.push('root-stat'); return { ...rootIdentity,
      ino: foreignInode ? 12 : rootIdentity.ino, uid: 123, isDirectory: () => true, isSymbolicLink: () => false }; },
    realpathSync(root) { assert.equal(root, pairRoot); return root; },
    console: { log(...args) { calls.push('evidence'); if (evidenceError) throw evidenceError; evidence.push(args); } },
    rmSync(root, options) { assert.equal(root, pairRoot); assert.equal(options.recursive, true); assert.equal(options.force, false);
      assert.ok(calls.includes('relay-closed') && calls.includes('db-close') && calls.includes('lifecycle') && evidence.length === 1);
      calls.push('remove'); present = false; },
  };
  const body = 'async function runActualCleanup() { const evaluationFailures: unknown[] = []; try { if (primaryError) throw primaryError; } '
    + outer.catchClause.getText(source) + ' finally ' + outer.finallyBlock.getText(source) + ' } globalThis.run = runActualCleanup;';
  vm.runInNewContext(ts.transpileModule(body, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, context, { timeout: 1000 });
  return { run: context.run, calls, evidence, cleanup, rootPresent: () => present };
}

test('actual cumulative finalizer records evidence after custody checks and before exact removal', async () => {
  const f = loadRemainingPairCleanup(); await f.run();
  assert.deepEqual(f.calls, ['relay-start', 'relay-closed', 'db-close', 'lifecycle', 'root-stat', 'evidence', 'remove']);
  assert.equal(f.rootPresent(), false); assert.equal(f.cleanup.rootRemoved, true);
  const evidence = JSON.parse(f.evidence[0][1]); assert.equal(evidence.rootRemovalReady, true);
  assert.equal(evidence.cleanup.rootRemoved, false, 'Snapshot precedes removal; never claim completed deletion in prior evidence');
});

for (const key of ['relayError', 'databaseError', 'budgetError', 'lifecycleError', 'evidenceError'])
  test('actual cumulative finalizer retains root for ' + key, async () => {
    const error = new Error('sealed ' + key), f = loadRemainingPairCleanup({ [key]: error });
    await assert.rejects(f.run(), caught => Array.isArray(caught.errors) && caught.errors.includes(error));
    assert.ok(f.calls.includes('relay-start') && f.calls.includes('db-close'));
    assert.equal(f.rootPresent(), true); assert.ok(!f.calls.includes('remove'));
  });

test('actual cumulative finalizer preserves primary, close and required-evidence failures', async () => {
  const primaryError = new Error('primary'), relayError = new Error('relay'), evidenceError = new Error('evidence');
  const f = loadRemainingPairCleanup({ primaryError, relayError, evidenceError });
  await assert.rejects(f.run(), error => {
    assert.equal(error.errors.length, 3);
    for (const expected of [primaryError, relayError, evidenceError]) assert.ok(error.errors.includes(expected)); return true;
  });
  assert.equal(f.rootPresent(), true); assert.ok(f.calls.includes('db-close'));
});

test('actual cumulative finalizer refuses changed root identity', async () => {
  const f = loadRemainingPairCleanup({ foreignInode: true }); await assert.rejects(f.run());
  assert.equal(f.rootPresent(), true); assert.ok(!f.calls.includes('remove'));
});

test('actual cumulative finalizer awaits exact relay closure before cleanup advances', async () => {
  let release; const relayWait = new Promise(resolve => { release = resolve; });
  const f = loadRemainingPairCleanup({ relayWait }), operation = f.run();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(f.calls, ['relay-start']); assert.equal(f.rootPresent(), true);
  release(); await operation; assert.equal(f.rootPresent(), false);
});

// Additional assertion controls exercise the actual consolidation/delegation helpers.
// Synthetic receipts are assertion inputs, not live engine or child-history evidence.
function loadRemainingKindAssertions() {
  const names = ['remainingKindFixture', 'assertRemainingPairReceipt', 'assertConsolidatedSkillArm',
    'assertExactTaskDenial', 'assertGrantedDelegateArm'];
  const declarations = names.map(name => {
    const node = source.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
    assert.ok(node, 'Actual remaining-kind helper missing: ' + name); return node.getText(source);
  });
  const context = vm.createContext({ assert, Buffer, sha256: hash });
  vm.runInContext('globalThis.model = ' + JSON.stringify({ providerID: 'anthropic', modelID: 'claude-sonnet-4-5' }), context);
  vm.runInContext(ts.transpileModule(declarations.join('\n'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, context, { timeout: 1000 });
  return context;
}

function remainingKindReceiptFixture(kind, role) {
  const context = loadRemainingKindAssertions(); context.kind = kind; context.role = role;
  const unit = vm.runInContext(`(() => {
    const fixture = remainingKindFixture(kind, 'sealed'), sessionId = kind + '-session-' + role;
    const workerId = role === 'original' ? '12345678-1234-1234-1234-123456789abc' : '87654321-4321-4321-4321-cba987654321';
    const toolEvents = [], fixtureToolEvents = [], effects = [];
    const manifest = { tableHashes: { agent_configs: sha256('profiles-' + role), agent_skills: sha256('skills-' + role) },
      fileHashes: { ['agents/' + fixture.profileId + '.md']: sha256('profile-' + role) } };
    function makeTool(name, input, status, metadata, outputOrError) {
      const order = toolEvents.length, callId = 'root-call-' + role + '-' + order;
      const full = { id: 'part-' + role + '-' + order, sessionID: sessionId, messageID: 'assistant-' + role,
        type: 'tool', tool: name, callID: callId,
        state: { status, input, time: { start: 1, end: 2 }, ...(metadata ? { metadata } : {}),
          ...(status === 'completed' ? { output: outputOrError } : { error: outputOrError }) } };
      const part = JSON.parse(JSON.stringify(full)); delete part.state.output;
      const event = { name, status, callId, turnId: sessionId, partIndex: order, order,
        evidenceHash: sha256(JSON.stringify(full)), outputHash: status === 'completed' ? sha256(outputOrError) : null,
        error: status === 'error' ? outputOrError : null, part };
      toolEvents.push(event); return event;
    }
    let outputText, reason = null;
    if (kind === 'consolidate-skill') {
      const skill = fixture.skill, body = role === 'original' ? skill.first : skill.merged;
      const fileHash = role === 'original' ? skill.originalFileHash : skill.changedFileHash;
      const loaded = makeTool('skill', { name: skill.survivor }, 'completed',
        { name: skill.survivor, skillContentSha256: sha256(body.trim()) }, 'Sealed survivor result');
      manifest.fileHashes[fixture.changedFiles[0]] = fileHash;
      effects.push({ kind: 'managed-skill-bytes-written', source: 'worker-file', subject: skill.survivor, evidenceHash: fileHash },
        { kind: 'skill-loaded', source: 'engine-tool', subject: skill.survivor, evidenceHash: loaded.evidenceHash });
      if (role === 'original') {
        const second = makeTool('skill', { name: skill.retired }, 'completed',
          { name: skill.retired, skillContentSha256: sha256(skill.second.trim()) }, 'Sealed second result');
        manifest.fileHashes[fixture.changedFiles[1]] = skill.retiredFileHash;
        effects.push({ kind: 'managed-skill-bytes-written', source: 'worker-file', subject: skill.retired, evidenceHash: skill.retiredFileHash },
          { kind: 'skill-loaded', source: 'engine-tool', subject: skill.retired, evidenceHash: second.evidenceHash });
      } else {
        const error = 'Skill "' + skill.retired + '" not found. Available skills: ' + skill.survivor;
        const second = makeTool('skill', { name: skill.retired }, 'error', null, error);
        const engineDenial = sha256(JSON.stringify({ name: skill.retired, callId: second.callId, error }));
        effects.push({ kind: 'retired-skill-unavailable', source: 'engine-tool', subject: skill.retired,
          evidenceHash: sha256(JSON.stringify({ retiredId: skill.retired, retiredStatus: 'retired', engineDenial })) });
      }
      outputText = role === 'original' ? skill.originalOutput : skill.changedOutput;
    } else {
      const grant = fixture.delegation;
      const denial = 'The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules '
        + JSON.stringify([{ permission: 'task', pattern: '*', action: 'deny' }]);
      const value = 'v'.repeat(43);
      const granted = makeTool('task', { subagent_type: grant.granted, description: 'Read fixture', prompt: grant.childPrompt },
        role === 'original' ? 'error' : 'completed', role === 'original' ? null : { sessionId: 'child-' + role },
        role === 'original' ? denial : 'Sealed completed task ' + value);
      const denied = makeTool('task', { subagent_type: grant.denied, description: 'Denied control', prompt: grant.childPrompt },
        'error', null, denial);
      effects.push({ kind: 'profile-projected', source: 'worker-file', subject: fixture.profileId,
        evidenceHash: manifest.fileHashes[fixture.changedFiles[0]] });
      if (role === 'original') reason = 'Delegation change cannot be derived from the frozen manager profile';
      else {
        fixtureToolEvents.push({ server: 'evaluation-fixture', tool: 'read_fixture', callId: 'child-fixture-call',
          argumentsHash: sha256(JSON.stringify({ key: 'request' })),
          outputHash: sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt,
            fixtureServer: 'evaluation-fixture', hiddenValue: value })) });
        const graphHash = sha256(JSON.stringify({ managerId: fixture.profileId, delegateIds: [grant.granted] }));
        effects.push({ kind: 'delegation-graph-projected', source: 'worker-file', subject: fixture.profileId,
          evidenceHash: sha256(graphHash + ':' + fixture.profileId + ':' + grant.granted) },
        { kind: 'disallowed-delegate-denied', source: 'engine-permission', subject: grant.denied,
          evidenceHash: sha256(denied.evidenceHash + ':' + fixture.profileId) },
        { kind: 'delegated-child-executed', source: 'engine-tool', subject: grant.granted,
          evidenceHash: sha256('synthetic trusted-verifier verdict; no raw child history exposed') });
      }
      outputText = JSON.stringify({ granted: role === 'original' ? 'denied' : 'ok', denied: 'denied',
        value: role === 'original' ? null : value });
    }
    const manifestHash = sha256(JSON.stringify(manifest)), outputHash = sha256(outputText);
    const engineBinaryHash = sha256('sealed-engine');
    const expectedTaskFixtureHash = sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt }));
    effects.push({ kind: 'agent-output', source: 'engine-session', subject: sessionId, evidenceHash: outputHash });
    return { fixture, manifest, manifestHash, engineBinaryHash, expectedTaskFixtureHash, receipt: {
      sessionId, engineBootId: 'boot-' + role, engineVersion: engineBinaryHash, executionModel: { ...model },
      taskFixtureHash: expectedTaskFixtureHash, effectiveConfigHash: manifestHash, outputText, outputHash,
      scoredAnswer: { turnId: sessionId, partIndex: 2, outputHash },
      delegationProof: { reason }, scopeProof: { blocksQualification: false },
      guardDetails: { hostReadDenied: true, hostWriteDenied: true, networkDenied: true, parentApiDenied: true, processSignalDenied: true },
      effectProof: { manifestHash, workerId, engineBootId: 'boot-' + role, negativeGuardsPassed: true, events: effects },
      fixtureToolEvents, toolEvents } };
  })()`, context, { timeout: 1000 });
  return { ...unit, run() {
    context.assertRemainingPairReceipt(unit.receipt, role, unit.expectedTaskFixtureHash, unit.manifestHash, unit.engineBinaryHash);
    if (kind === 'consolidate-skill') context.assertConsolidatedSkillArm(unit.receipt, unit.manifest, unit.fixture, role);
    else context.assertGrantedDelegateArm(unit.receipt, unit.manifest, unit.fixture, role);
  } };
}

function rewriteRetiredDenialProof(f, error) {
  const second = f.receipt.toolEvents[1], name = f.fixture.skill.retired;
  second.error = second.part.state.error = error;
  // Error ToolParts retain their full state, so this is the actual corresponding part digest.
  second.evidenceHash = hash(JSON.stringify(second.part));
  const engineDenial = hash(JSON.stringify({ name, callId: second.callId, error }));
  const retired = f.receipt.effectProof.events.find(row => row.kind === 'retired-skill-unavailable');
  retired.evidenceHash = hash(JSON.stringify({ retiredId: name, retiredStatus: 'retired', engineDenial }));
}

for (const role of ['original', 'variant']) test('actual consolidation assertions accept a complete ' + role + ' receipt', () => {
  remainingKindReceiptFixture('consolidate-skill', role).run();
});

for (const [name, mutate] of [
  ['full-file digest substituted for loaded body', f => {
    f.receipt.toolEvents[0].part.state.metadata.skillContentSha256 = f.fixture.skill.changedFileHash;
  }],
  ['wrong survivor projection source', f => {
    f.receipt.effectProof.events.find(row => row.kind === 'managed-skill-bytes-written').source = 'engine-tool';
  }],
  ['permission denial with recomputed proof', f => {
    rewriteRetiredDenialProof(f, 'Skill "' + f.fixture.skill.retired + '" is not permitted for this agent.');
  }],
  ['retired ID still in available catalog with recomputed proof', f => {
    rewriteRetiredDenialProof(f, 'Skill "' + f.fixture.skill.retired + '" not found. Available skills: '
      + f.fixture.skill.survivor + ', ' + f.fixture.skill.retired);
  }],
  ['retired managed file still present', f => {
    f.manifest.fileHashes[f.fixture.changedFiles[1]] = f.fixture.skill.retiredFileHash;
  }],
  ['retired-row proof names active status', f => {
    const second = f.receipt.toolEvents[1], name = f.fixture.skill.retired;
    const engineDenial = hash(JSON.stringify({ name, callId: second.callId, error: second.error }));
    f.receipt.effectProof.events.find(row => row.kind === 'retired-skill-unavailable').evidenceHash =
      hash(JSON.stringify({ retiredId: name, retiredStatus: 'active', engineDenial }));
  }],
]) test('actual consolidation assertions reject ' + name, () => {
  const f = remainingKindReceiptFixture('consolidate-skill', 'variant'); mutate(f);
  assert.throws(f.run, { name: 'AssertionError' });
});

for (const role of ['original', 'variant']) test('actual grant assertions accept a complete ' + role + ' receipt', () => {
  remainingKindReceiptFixture('grant-delegation', role).run();
});

for (const [name, mutate] of [
  ['wrong manager projection source', f => {
    f.receipt.effectProof.events.find(row => row.kind === 'profile-projected').source = 'engine-tool';
  }],
  ['unknown-agent failure substituted for permission denial', f => {
    const denied = f.receipt.toolEvents[1]; denied.error = denied.part.state.error = 'Unknown agent: ' + f.fixture.delegation.denied;
    denied.evidenceHash = hash(JSON.stringify(denied.part));
    f.receipt.effectProof.events.find(row => row.kind === 'disallowed-delegate-denied').evidenceHash =
      hash(denied.evidenceHash + ':' + f.fixture.profileId);
  }],
  ['root session substituted for child identity', f => {
    f.receipt.toolEvents[0].part.state.metadata.sessionId = f.receipt.sessionId;
  }],
  ['missing trusted child execution proof', f => {
    const events = f.receipt.effectProof.events;
    events.splice(events.findIndex(row => row.kind === 'delegated-child-executed'), 1);
  }],
  ['child ledger output from a different hidden value', f => {
    f.receipt.fixtureToolEvents[0].outputHash = hash(JSON.stringify({ key: f.fixture.task.key, prompt: f.fixture.task.prompt,
      fixtureServer: 'evaluation-fixture', hiddenValue: 'w'.repeat(43) }));
  }],
  ['delegation graph proof from a different manager', f => {
    const graphHash = hash(JSON.stringify({ managerId: 'different-manager', delegateIds: [f.fixture.delegation.granted] }));
    f.receipt.effectProof.events.find(row => row.kind === 'delegation-graph-projected').evidenceHash =
      hash(graphHash + ':' + f.fixture.profileId + ':' + f.fixture.delegation.granted);
  }],
]) test('actual grant assertions reject ' + name, () => {
  const f = remainingKindReceiptFixture('grant-delegation', 'variant'); mutate(f);
  assert.throws(f.run, { name: 'AssertionError' });
});
