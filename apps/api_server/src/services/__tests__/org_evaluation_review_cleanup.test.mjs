import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// Execute the entire real reviewer module with a closed import map. Never import
// product repositories, relay, runtime, env, DB, provider or engine modules.
// Every filesystem mutation and lifecycle operation below is an inert boundary.
const ts = createRequire(import.meta.url)('typescript');
const sourcePath = new URL('../org_evaluation_review_runner.ts', import.meta.url);
const source = readFileSync(sourcePath, 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
} }).outputText;

function loadReviewer(control = {}) {
  const root = '/private/tmp/rhythm-org-evaluation-sealed';
  const calls = [];
  const evidence = [];
  const outcomes = [];
  const statuses = [];
  let rootPresent = false;
  let ranCoordinator = false;
  let sessionCounter = 0;
  const owner = control.revisionRequest ? 17 : null;
  const targetRef = 'agent_config:sealed-target';
  const forbidden = name => () => { throw new Error(`Unexpected sealed boundary: ${name}`); };
  const info = () => ({ dev: 5, ino: 99, uid: 123, mode: 0o40700,
    isDirectory: () => true, isSymbolicLink: () => false,
    ...(ranCoordinator ? control.finalIdentity : control.initialIdentity),
  });
  const rootArgument = path => assert.equal(path, root);
  const runtime = {
    createOrgEvaluationRuntimeAdapter(options) {
      assert.equal(options.workerBaseRoot, root);
      assert.equal(options.engineBinary, '/inert/engine');
      calls.push('runtime-created');
      if (control.runtimeError) throw control.runtimeError;
      return {};
    },
    assertEvaluationLifecyclesClosed(path) {
      rootArgument(path); calls.push('lifecycle');
      if (control.lifecycleError) throw control.lifecycleError;
    },
  };
  const repositories = {
    AgentConfigsRepository: class {
      getById() { return { modelProvider: 'anthropic', modelId: 'claude-sealed' }; }
    },
    AgentOrgProposalsRepository: class {
      createAsync = forbidden('publish proposal');
      async findByIdForOwnerAsync(id, requestedOwner) {
        assert.equal(id, 'proposal-original'); assert.equal(requestedOwner, owner);
        return { id, status: 'revision-requested', targetRef, kind: 'refine-config' };
      }
    },
    AgentSessionsRepository: class {
      insert() { calls.push('insert-session'); return { id: `session-${++sessionCounter}` }; }
      updateStatus(id, status) { calls.push(`status:${status}`); statuses.push({ id, status }); }
      updatePreview() { calls.push('preview'); }
    },
    OrgEvaluationRepository: class {
      async listJobsAsync() { return []; }
      async getJobAsync(id) {
        assert.equal(id, 'evaluation-original');
        return { id, ownerUserId: owner, status: 'qualified', qualifiedProposalId: 'proposal-original',
          targetRef, originalHash: '0'.repeat(64), inputJson: JSON.stringify({ problem: { evidence: [
            { sessionId: 'sealed-session-a', messageId: 'sealed-message-a', quote: 'First sealed observation.' },
            { sessionId: 'sealed-session-b', messageId: 'sealed-message-b', quote: 'Second sealed observation.' },
          ] } }) };
      }
    },
    OrgProposalRevisionRepository: class {
      constructor() { assert.equal(control.revisionRequest, true); }
      async claimPendingAsync(requestedOwner) {
        assert.equal(requestedOwner, owner);
        return { id: 'request-sealed', leaseId: 'lease-sealed', proposalId: 'proposal-original',
          evaluationId: 'evaluation-original', targetRef, reviewerNote: 'Exact sealed revision.' };
      }
      async completeLeaseFromDurableOutcomeAsync() { return false; }
      async completeLeaseAsync(input) {
        assert.equal(input.requestId, 'request-sealed');
        assert.equal(input.replacementProposalId, 'proposal-replacement');
        calls.push('lease-complete'); return true;
      }
      async releaseLeaseAsync() { calls.push('lease-release'); }
      renewLeaseAsync = forbidden('unscheduled lease heartbeat');
    },
  };
  const imports = {
    'node:crypto': { createHash, randomInt: forbidden('allocate engine port') },
    'node:path': { dirname },
    'node:fs': {
      mkdtempSync(prefix) {
        assert.equal(prefix, '/private/tmp/rhythm-org-evaluation-');
        ranCoordinator = false; rootPresent = true; calls.push('allocate'); return root;
      },
      lstatSync(path) { rootArgument(path); calls.push('root-stat'); return info(); },
      realpathSync(path) {
        rootArgument(path); return ranCoordinator
          ? control.finalRealpath ?? root : control.initialRealpath ?? root;
      },
      rmSync(path, options) {
        rootArgument(path); calls.push('remove');
        assert.equal(options.recursive, true);
        // Deliberately let the old force:true call finish. RED must expose root
        // removal on uncertain custody, not a mock assertion thrown by rmSync.
        control.lastRemoveOptions = options;
        if (control.removeError) throw control.removeError;
        rootPresent = false;
      },
    },
    '../repositories/agent_configs_repository': repositories,
    '../repositories/agent_org_proposals_repository': repositories,
    '../repositories/agent_sessions_repository': repositories,
    '../repositories/org_evaluation_repository': repositories,
    '../repositories/org_proposal_revision_repository': {
      ...repositories, ORG_PROPOSAL_REVISION_LEASE_MS: 180_000,
    },
    '../models/agent_session': { asOpenCodeAgentId: value => value, asRhythmProfileId: value => value },
    '../models/org_evaluation': { ORG_EVALUATION_PROPOSAL_KINDS: ['refine-skill', 'refine-config'] },
    './org_evaluation_coordinator': { OrgEvaluationCoordinator: class {
      async run(input) {
        assert.equal(input.ownerUserId, owner);
        assert.equal(input.settings.tokenLimit, 100_000);
        assert.equal(input.settings.candidateCount, 2);
        calls.push('coordinator'); ranCoordinator = true;
        if (control.primaryError) throw control.primaryError;
        return control.result ?? {
          cycle: { id: 'cycle-sealed', status: 'qualified' }, evaluations: [],
          proposals: control.revisionRequest ? [{ id: 'proposal-replacement' }] : [],
        };
      }
    } },
    './org_evaluation_fixture': { captureOrgEvaluationTargetAsync: forbidden('capture target') },
    './org_evaluation_provider_relay': { getOrgEvaluationProviderRelay: () => ({
      createLease: forbidden('create model lease'), getObservedToolCatalog: forbidden('tool catalog'),
      finishLease: forbidden('finish model lease'), describeLeaseFailure: forbidden('lease failure'),
      runBoundedText: forbidden('model turn'),
    }) },
    './org_evaluation_settings': { getOrgEvaluationSettingsAsync: async () => ({
      lookbackDays: 7, tokenLimit: 100_000, candidateCount: 2,
    }) },
    './org_reviewer_service': { OrgReviewerService: class {
      assertServerEvaluationProfile() { if (control.beforeAllocationError) throw control.beforeAllocationError; }
      async assertServerEvaluationTask() {}
      async evaluationContext() { return { batches: [] }; }
      async evaluationTarget(requestedTarget, requestedOwner) {
        assert.equal(requestedTarget, targetRef); assert.equal(requestedOwner, owner);
        return { targetRef, targetRevision: 4, targetStateHash: '1'.repeat(64), state: {} };
      }
      verifyEvaluationEvidence = forbidden('verify evidence');
    } },
    './org_reviewer_seed': { ORG_REVIEWER_PROFILE_ID: 'sealed-reviewer' },
    './run_outcome_service': { recordTerminalOutcome: async outcome => {
      calls.push(`terminal:${outcome.terminalStatus}`); outcomes.push(outcome);
    } },
    './org_evaluation_engine_binary': { resolveEvaluationEngineBinary: () => '/inert/engine' },
    './org_evaluation_tool_inputs': { listOrgEvaluationToolArtifacts: () => [] },
    './org_evaluation_runtime': runtime,
  };
  const module = { exports: {} };
  const context = {
    module, exports: module.exports, Buffer, Error, AggregateError,
    process: { cwd: () => '/inert/reviewer', getuid: () => 123,
      env: control.withoutLifecycleDirectory ? {} : { RHYTHM_EVALUATION_LIFECYCLE_DIR: '/inert/lifecycles' } },
    setInterval() { calls.push('heartbeat-registered'); return { unref() {} }; },
    clearInterval() { calls.push('heartbeat-cleared'); },
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unlisted runtime import: ${name}`);
      return imports[name];
    },
    console: { info(label, json) {
      assert.equal(label, 'Org Reviewer worker cleanup evidence'); calls.push('evidence');
      if (control.evidenceError) throw control.evidenceError;
      evidence.push(JSON.parse(json));
    } },
  };
  vm.runInNewContext(compiled, context, { filename: sourcePath.pathname, timeout: 1000 });
  return {
    root, control, calls, evidence, outcomes, statuses,
    rootPresent: () => rootPresent,
    run: () => module.exports.runOrgEvaluationReview({ ownerUserId: owner, taskTitle: 'sealed evaluation' }),
  };
}

function inconclusive(message) {
  return { cycle: { id: 'cycle-sealed', status: 'inconclusive', failureReason: message },
    evaluations: [], proposals: [] };
}

function cleanupRefusal(error) {
  assert.equal(error.evaluationCleanupUncertain, true);
  assert.ok(error instanceof AggregateError);
  assert.ok(error.errors.length > 0);
  return true;
}

test('confirmed closure checks exact ownership and captures evidence before removal', async () => {
  const fixture = loadReviewer();
  assert.equal((await fixture.run()).status, 'done');
  assert.equal(fixture.rootPresent(), false);
  assert.equal(fixture.control.lastRemoveOptions.force, false);
  const remove = fixture.calls.indexOf('remove');
  assert.ok(fixture.calls.indexOf('evidence') < remove);
  assert.ok(fixture.calls.lastIndexOf('lifecycle') < remove);
  assert.ok(remove < fixture.calls.indexOf('status:closed'));
  assert.ok(remove < fixture.calls.indexOf('terminal:completed'));
  assert.equal(fixture.calls.filter(call => call === 'lifecycle').length, 1);
  assert.equal(fixture.calls.filter(call => call === 'remove').length, 1);
  assert.equal(fixture.evidence.length, 1);
  assert.deepEqual(fixture.evidence[0], {
    phase: 'before-owned-root-removal',
    workerRootHash: createHash('sha256').update(fixture.root).digest('hex'),
    ownershipChecked: true, lifecycleGuardChecked: true, lifecycleCustodyEnabled: true,
  });
  assert.equal(JSON.stringify(fixture.evidence).includes(fixture.root), false);
});

test('coordinator-converted cleanup failure cannot delete pending worker custody', async () => {
  const lifecycleError = new Error('sealed pending worker lifecycle');
  const fixture = loadReviewer({ result: inconclusive('sealed runtime disposal refused'), lifecycleError });
  await assert.rejects(fixture.run(), error => {
    cleanupRefusal(error);
    assert.equal(error.errors[0].message, 'sealed runtime disposal refused');
    assert.equal(error.errors[1], lifecycleError);
    return true;
  });
  assert.equal(fixture.rootPresent(), true);
  assert.ok(!fixture.calls.includes('remove'));
});

test('qualified cycle with an inconclusive child cannot record completion or remove pending custody', async () => {
  const fixture = loadReviewer({ lifecycleError: new Error('sealed pending child'), result: {
    cycle: { id: 'cycle-sealed', status: 'qualified' },
    evaluations: [{ status: 'inconclusive', failureReason: 'sealed cleanup failure' }], proposals: [],
  } });
  await assert.rejects(fixture.run(), cleanupRefusal);
  assert.equal(fixture.rootPresent(), true);
  assert.ok(!fixture.statuses.some(row => row.status === 'closed'));
  assert.ok(!fixture.outcomes.some(row => row.terminalStatus === 'completed'));
  assert.equal(fixture.statuses.at(-1).status, 'error');
});

test('primary exception and cleanup exception both retain identity', async () => {
  const primaryError = new Error('sealed evaluator failure');
  const lifecycleError = new Error('sealed cleanup failure');
  const fixture = loadReviewer({ primaryError, lifecycleError });
  await assert.rejects(fixture.run(), error => {
    cleanupRefusal(error);
    assert.equal(error.errors[0], primaryError); assert.equal(error.errors[1], lifecycleError);
    return true;
  });
  assert.equal(fixture.rootPresent(), true);
});

test('confirmed cleanup preserves the existing returned evaluation error', async () => {
  const fixture = loadReviewer({ primaryError: new Error('sealed original evaluation error') });
  const result = await fixture.run();
  assert.equal(result.status, 'error'); assert.equal(result.error, 'sealed original evaluation error');
  assert.equal(fixture.rootPresent(), false);
});

test('failure before root allocation performs no root cleanup', async () => {
  const fixture = loadReviewer({ beforeAllocationError: new Error('sealed profile rejection') });
  const result = await fixture.run();
  assert.equal(result.status, 'error'); assert.equal(result.error, 'sealed profile rejection');
  assert.ok(!fixture.calls.includes('allocate')); assert.ok(!fixture.calls.includes('remove'));
});

test('failed evidence capture retains closed worker files instead of deleting them', async () => {
  const evidenceError = new Error('sealed evidence sink failure');
  const fixture = loadReviewer({ evidenceError });
  await assert.rejects(fixture.run(), error => {
    cleanupRefusal(error); assert.ok(error.errors.includes(evidenceError)); return true;
  });
  assert.equal(fixture.rootPresent(), true); assert.ok(!fixture.calls.includes('remove'));
});

test('revision lease completion and successful session outcome follow the sole cleanup attempt', async () => {
  const fixture = loadReviewer({ revisionRequest: true });
  assert.equal((await fixture.run()).status, 'done');
  assert.equal(fixture.rootPresent(), false);
  assert.ok(fixture.calls.indexOf('remove') < fixture.calls.indexOf('lease-complete'));
  assert.ok(fixture.calls.indexOf('lease-complete') < fixture.calls.indexOf('status:closed'));
  assert.ok(fixture.calls.indexOf('status:closed') < fixture.calls.indexOf('terminal:completed'));
  assert.equal(fixture.calls.filter(call => call === 'remove').length, 1);
});

for (const [name, failure, expectedCounts] of [
  ['root identity', { finalIdentity: { ino: 100 } }, { stat: 2, lifecycle: 0, evidence: 0, remove: 0 }],
  ['lifecycle custody', { lifecycleError: new Error('sealed pending lifecycle') }, { stat: 2, lifecycle: 1, evidence: 0, remove: 0 }],
  ['evidence capture', { evidenceError: new Error('sealed evidence refusal') }, { stat: 2, lifecycle: 1, evidence: 1, remove: 0 }],
  ['removal', { removeError: new Error('sealed removal refusal') }, { stat: 2, lifecycle: 1, evidence: 1, remove: 1 }],
]) {
  test(`${name} failure is stored once and cannot complete a revision or retry cleanup`, async () => {
    const fixture = loadReviewer({ revisionRequest: true, ...failure });
    await assert.rejects(fixture.run(), error => {
      cleanupRefusal(error); assert.equal(error.errors.length, 1); return true;
    });
    assert.equal(fixture.rootPresent(), true);
    assert.equal(fixture.calls.filter(call => call === 'root-stat').length, expectedCounts.stat);
    for (const name of ['lifecycle', 'evidence', 'remove'])
      assert.equal(fixture.calls.filter(call => call === name).length, expectedCounts[name]);
    assert.ok(!fixture.calls.includes('lease-complete'));
    assert.ok(!fixture.calls.includes('status:closed'));
    assert.ok(!fixture.calls.includes('terminal:completed'));
    assert.equal(fixture.calls.filter(call => call === 'lease-release').length, 1);
    assert.equal(fixture.statuses.at(-1).status, 'error');
  });
}

for (const [name, identity] of [
  ['inode', { ino: 100 }], ['device', { dev: 6 }], ['owner', { uid: 124 }],
  ['private mode', { mode: 0o40755 }], ['symlink', { isSymbolicLink: () => true }],
  ['directory type', { isDirectory: () => false }],
]) {
  test(`changed root ${name} retains files and prevents recursive removal`, async () => {
    const fixture = loadReviewer({ finalIdentity: identity });
    await assert.rejects(fixture.run(), cleanupRefusal);
    assert.equal(fixture.rootPresent(), true); assert.ok(!fixture.calls.includes('remove'));
  });
}

test('changed canonical path retains files', async () => {
  const fixture = loadReviewer({ finalRealpath: '/private/tmp/foreign-sealed-root' });
  await assert.rejects(fixture.run(), cleanupRefusal);
  assert.equal(fixture.rootPresent(), true); assert.ok(!fixture.calls.includes('remove'));
});

test('failure to establish initial root identity cannot later authorize removal', async () => {
  const fixture = loadReviewer({ initialIdentity: { uid: 124 } });
  await assert.rejects(fixture.run(), cleanupRefusal);
  assert.equal(fixture.rootPresent(), true);
  assert.ok(!fixture.calls.includes('runtime-created')); assert.ok(!fixture.calls.includes('remove'));
});

test('runtime construction failure still performs confirmed bounded cleanup', async () => {
  const fixture = loadReviewer({ runtimeError: new Error('sealed runtime construction failure') });
  const result = await fixture.run();
  assert.equal(result.status, 'error'); assert.equal(result.error, 'sealed runtime construction failure');
  assert.equal(fixture.rootPresent(), false);
});

test('recursive removal failure is reported without masking the primary error', async () => {
  const primaryError = new Error('sealed primary failure');
  const removeError = new Error('sealed removal refused');
  const fixture = loadReviewer({ primaryError, removeError });
  await assert.rejects(fixture.run(), error => {
    cleanupRefusal(error);
    assert.equal(error.errors[0], primaryError); assert.equal(error.errors[1], removeError); return true;
  });
  assert.equal(fixture.rootPresent(), true);
});

test('cleanup refusal always releases the reviewer concurrency gate', async () => {
  const control = { lifecycleError: new Error('sealed pending lifecycle') };
  const fixture = loadReviewer(control);
  await assert.rejects(fixture.run(), cleanupRefusal);
  control.lifecycleError = undefined;
  const retry = await fixture.run();
  assert.equal(retry.status, 'done'); assert.equal(retry.sessionId, 'session-2');
});

test('ordinary environment retains the legacy lifecycle opt-out without a false custody claim', async () => {
  const fixture = loadReviewer({ withoutLifecycleDirectory: true });
  assert.equal((await fixture.run()).status, 'done');
  assert.equal(fixture.rootPresent(), false);
  assert.equal(fixture.evidence[0].lifecycleCustodyEnabled, false);
});
