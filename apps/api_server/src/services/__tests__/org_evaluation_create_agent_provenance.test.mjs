import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// Sealed source test: evaluate the actual execute function and optional pure evidence
// module, with all DB/file/engine/guard boundaries mocked. Never import a runtime module,
// start an engine, read a credential or bind a port. These fixtures are unit evidence only.
const ts = createRequire(import.meta.url)('typescript');
const sourcePath = new URL('../org_evaluation_worker.ts', import.meta.url);
const evidencePath = new URL('../org_evaluation_create_agent_effects.ts', import.meta.url);
const hash = value => createHash('sha256').update(value).digest('hex');
const model = { providerID: 'anthropic', modelID: 'claude-unit-fixture' };
const guards = { hostReadDenied: true, hostWriteDenied: true, networkDenied: true,
  parentApiDenied: true, processSignalDenied: true };

function compileFunction(name) {
  const source = ts.createSourceFile(sourcePath.pathname, readFileSync(sourcePath, 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(declaration, 'Actual worker function missing: ' + name);
  return ts.transpileModule(declaration.getText(source), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText;
}

function loadEvidenceModule() {
  // Before adoption the missing helper is deliberately not an import failure: the actual
  // existing worker must reach its old success, so the rejection assertions provide RED.
  if (!existsSync(evidencePath)) return {};
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(evidencePath, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, require(name) {
    assert.equal(name, 'node:crypto', 'Unmocked evidence-module import'); return { createHash };
  } }, { timeout: 1000 });
  return exports;
}

function loadCreateAgentWorker({ actualAgent = 'new-profile', baseline = false,
  messageRole = 'assistant', missingAgent = false, wrongSession = false, wrongMessage = false,
  missingPartId = false, duplicateAnswer = false, projectionMissing = false,
  kind = 'create-agent' } = {}) {
  const selectedId = baseline ? 'baseline-profile' : 'new-profile';
  const output = '["unfinished"]';
  const part = { id: 'part-answer', type: 'text', text: output,
    sessionID: wrongSession ? 'foreign-session' : 'ses-unit',
    messageID: wrongMessage ? 'foreign-message' : 'msg-unit' };
  if (missingPartId) delete part.id;
  const message = { info: { id: 'msg-unit', role: messageRole, agent: actualAgent }, parts: [part] };
  if (missingAgent) delete message.info.agent;
  const history = duplicateAnswer ? [message, structuredClone(message)] : [message];
  const policy = { id: selectedId, label: 'Unit profile', systemPrompt: 'List unfinished tasks.',
    allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: null,
    allowedDelegatesJson: '[]', isManager: 0, modelProvider: null, modelId: null };
  const calls = []; let closed = 0;
  const engine = { initialize: async () => {}, reloadConfig: async () => true,
    createSession: async () => ({ id: 'ses-unit' }),
    prompt: async (_id, _prompt, _model, _cwd, options) => { calls.push(options.agent); return { parts: [part] }; } };
  const modules = {
    '../database/db': { setDb() {} },
    './opencode_client_service': { OpencodeClientService: class { constructor() { return engine; } } },
    './agent_profile_scope': { resolveProfileScope: async () => ({ model, allowedSkillsJson: '[]',
      mcpRoleConfig: { role: 'unit', mcpServers: {} } }) },
  };
  const exports = {};
  const evidence = loadEvidenceModule();
  const context = { exports, Buffer, join, sha256: hash, Date,
    process: { pid: 123, env: { HOME: '/unit/home', RHYTHM_OPENCODE_BIN: '/unit/engine' } },
    require(name) { assert.ok(Object.hasOwn(modules, name), 'Unmocked runtime import: ' + name); return modules[name]; },
    assertEvaluationNotInterrupted() {}, workerBoundary() {}, validationHeldoutFor: () => null,
    materializeOrgEvaluationCandidateAsync: async () => {}, checkNegativeGuards: async () => guards,
    Database: class { prepare() { return { get: id => ({ ...policy, id }), all: () => [] }; } close() {} },
    evaluationEngineLifecycle: () => ({ close: async () => { closed++; } }),
    effectiveManifestForRequestAsync: async () => ({ manifestHash: 'fixed-manifest', manifestJson: '{}' }),
    isExternalAdoptionSkillArm: () => false,
    validationHeldoutRoleConfig: value => value, externalAdoptionTaskPrompt: () => 'Unit task',
    strictEngineHistoryAsync: async () => history, toolEventsFromHistory: () => [],
    fixtureToolEventsFromLedger: () => [], projectedDelegationGraph: () => null,
    scoredAnswerFromHistory: () => ({ answer: { turnId: 'ses-unit', partIndex: 0, outputHash: hash(output) }, order: 0 }),
    assertCreateAgentTargetAbsent: () => ({ kind: 'target-absent', source: 'worker-db',
      subject: 'new-profile', evidenceHash: 'a'.repeat(64) }),
    createAgentTargetProfileId: () => 'new-profile', projectedProfilePath: id => '/unit/home/.config/opencode/agents/' + id + '.md',
    existsSync: () => !projectionMissing,
    lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
    readFileSync: value => Buffer.from(value === '/unit/engine' ? 'unit-engine' : 'unit-projection'),
    canonicalRows: rows => JSON.stringify(rows), emitSelectedRouteAttestation() {},
    ...evidence };
  vm.runInNewContext(compileFunction('selectedEvaluationProfileId') + '\n' +
    compileFunction('executeOrgEvaluationTaskAsync'), context, { timeout: 1000 });
  const request = { kind, baseline, profileIds: ['baseline-profile'], targetRef: 'agent_config:new-profile',
    executionModel: model, model, task: { key: 'unit-task', prompt: 'Unit task' },
    workerRoot: '/unit', workspacePath: '/unit/workspace', expectedManifestHash: 'fixed-manifest' };
  return { run: () => exports.executeOrgEvaluationTaskAsync(request), calls, closed: () => closed };
}

for (const option of [{ missingAgent: true }, { actualAgent: 'baseline-profile' },
  { actualAgent: 'foreign-profile' }]) {
  test('create-agent rejects missing or wrong actual serving agent: ' + JSON.stringify(option), async () => {
    // Regression: correct-looking output and a projected target formerly passed with no actual agent binding.
    const f = loadCreateAgentWorker(option);
    await assert.rejects(f.run(), /serving profile/); assert.equal(f.closed(), 1);
  });
}

for (const option of [{ messageRole: 'user' }, { wrongSession: true }, { wrongMessage: true },
  { missingPartId: true }, { duplicateAnswer: true }, { projectionMissing: true }]) {
  test('create-agent rejects unbound history/projection: ' + JSON.stringify(option), async () => {
    const f = loadCreateAgentWorker(option);
    await assert.rejects(f.run(), /serving profile/); assert.equal(f.closed(), 1);
  });
}

for (const baseline of [true, false]) {
  test('create-agent joins actual message, selected policy and projected bytes: ' + (baseline ? 'original' : 'variant'), async () => {
    const profileId = baseline ? 'baseline-profile' : 'new-profile';
    const f = loadCreateAgentWorker({ baseline, actualAgent: profileId });
    const result = await f.run(); assert.deepEqual(f.calls, [profileId]); assert.equal(f.closed(), 1);
    const events = result.observedEffects;
    const policy = events.find(event => event.kind === 'create-agent-profile-policy' && event.subject === profileId);
    assert.ok(policy);
    const served = events.filter(event => event.kind === 'create-agent-profile-served');
    assert.equal(served.length, 1); assert.equal(served[0].subject, 'msg-unit');
    assert.equal(served[0].evidenceHash, hash(JSON.stringify({ schemaVersion: 1,
      profileId, sessionId: 'ses-unit', messageId: 'msg-unit', profilePolicyHash: policy.evidenceHash,
      projectedFileHash: hash('unit-projection'), outputHash: hash('["unfinished"]') })));
  });
}

test('existing non-creation execution does not require the new create-agent evidence', async () => {
  const f = loadCreateAgentWorker({ kind: 'refine-config', actualAgent: null });
  const result = await f.run(); assert.equal(result.output, '["unfinished"]'); assert.equal(f.closed(), 1);
  assert.ok(!result.observedEffects.some(event => event.kind.startsWith('create-agent-')));
});
