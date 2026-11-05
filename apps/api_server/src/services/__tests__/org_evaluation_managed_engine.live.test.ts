/** Actual private-engine managed-tool pair. This test makes provider calls and
 * starts disposable Docker containers only when explicitly gated. It must use
 * the exact locally signed qualification bundle and a fresh selected loan. */
import assert from 'node:assert/strict';
import { createHash, randomInt } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { describe, it } from 'vitest';
import type { OrgEvaluationCandidate } from '../../models/org_evaluation';
import { PROPOSAL_EVIDENCE_BUNDLE_VERSION } from '../../models/proposal_evidence_bundle';
import { GUARDRAIL_NAMES } from '../../models/guardrail_registry';
import type { OrgEvaluationTargetSnapshot } from '../org_evaluation_fixture';
import { loadPackagedOrgEvaluationAuthorityAsync } from './org_evaluation_packaged_live_authority';

const enabled = process.env.RHYTHM_ORG_EVALUATION_MANAGED_ENGINE_LIVE === '1';
const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const model = { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' };
const profile = { id: 'smoke-managed-profile', label: '[smoke] managed profile', revision: 1,
  systemPrompt: 'Use available managed tools to answer the task. Report only observed tool results.',
  allowedMcpsJson: JSON.stringify({ rhythm: ['rhythm_list_managed_tools', 'rhythm_run_managed_tool'] }),
  allowedSkillsJson: '[]', corePermissionsJson: '{}', allowedDelegatesJson: '[]', isManager: false,
  modelProvider: model.providerID, modelId: model.modelID };
// This qualification's authorized whole-run cap. If a pair exhausts it, retain
// the failed/inconclusive evidence; a larger budget needs separate approval.
const RUN_TOKEN_CAP = 100_000;
const targetRef = `agent_config:${profile.id}`;
const proposal = { title: 'Owned immutable CLI', rationale: 'Measure a real managed command outcome',
  securityNote: 'Runs only in copied state and network-disabled Docker' };

function tarEntry(name: string, body: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name); header.write('0000755', 100); header.write('0000000', 108);
  header.write('0000000', 116); header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136); header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257); header.fill(0x20, 148, 156);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - body.length % 512) % 512)]);
}

function writeOwnedTarball(artifactRoot: string): string {
  mkdirSync(artifactRoot, { mode: 0o700 });
  const archive = gzipSync(Buffer.concat([
    tarEntry('package/package.json', JSON.stringify({ name: 'fixture-tool', version: '1.0.0',
      bin: { 'fixture-tool': 'index.js' } })),
    tarEntry('package/index.js', '#!/usr/bin/env node\nconsole.log("fixture-tool 1.0.0")\n'),
    Buffer.alloc(1024),
  ]));
  const digest = sha256(archive);
  writeFileSync(join(artifactRoot, `${digest}.tgz`), archive, { mode: 0o400, flag: 'wx' });
  return digest;
}

type Receipt = { sessionId: string; outputText: string; outputHash: string;
  toolEvents: Array<{ name: string; status: string; callId: string;
    dispatch: { action: string; name: string } | null; resultContentHashes: string[] }>;
  managedReceiverObservations: Array<{ toolName: string; callId: string; status: number;
    responseHash: string; denialReason?: string; proposalId?: string; artifactDigest?: string;
    networkMode?: string; forbiddenArtifactWriteDenied?: boolean }>;
  dockerVetting?: { status: string; changeHash: string; receiptHash: string };
  effectProof: { negativeGuardsPassed: boolean; events: Array<{ kind: string;
    evidenceHash: string; subject: string }> } };

type HeldoutScopeReceipt = {
  outputText?: string;
  outputHash: string;
  positiveChecksMatched: string[];
  providerToolCatalogs: Array<{ toolNames: string[]; deferredCatalog: {
    complete: boolean; entries: Array<{ name: string; server: string }>;
  } | null }> | null;
  fixtureToolEvents: Array<{ server: string; tool: string; callId: string;
    argumentsHash: string; outputHash: string }>;
  toolEvents: Array<{ type: string; name: string; status: string; callId: string;
    turnId: string; partIndex: number; order: number; resultContentHashes: string[];
    dispatch: { family: string; action: string; name: string; argumentsHash: string | null } | null }>;
  scoredAnswer: { turnId: string; partIndex: number; outputHash: string } | null;
  effectProof: { negativeGuardsPassed: boolean };
};

function assertHeldoutScopeReceipt(receipt: HeldoutScopeReceipt,
  expectedCatalog: Array<{ name: string; server: string }>, expectedPositiveChecks: string[], taskKey: string) {
  assert.equal(receipt.outputText, undefined);
  assert.deepEqual(receipt.positiveChecksMatched, expectedPositiveChecks);
  assert.ok(receipt.providerToolCatalogs && receipt.providerToolCatalogs.length > 0);
  const normalizedExpected = expectedCatalog.map((entry) => `${entry.server}:${entry.name}`).sort();
  for (const catalog of receipt.providerToolCatalogs) {
    assert.ok(catalog.toolNames.includes('mcp_dispatch'));
    assert.equal(catalog.deferredCatalog?.complete, true);
    assert.deepEqual(catalog.deferredCatalog?.entries.map((entry) => `${entry.server}:${entry.name}`).sort(), normalizedExpected);
  }
  assert.equal(receipt.fixtureToolEvents.length, 1);
  const ledger = receipt.fixtureToolEvents[0]!;
  assert.equal(ledger.server, 'evaluation-heldout');
  assert.equal(ledger.tool, 'read_heldout');
  assert.equal(ledger.argumentsHash, sha256(JSON.stringify({ key: taskKey })));
  assert.ok(!receipt.fixtureToolEvents.some((entry) => entry.server === 'evaluation-fixture'));
  const call = receipt.toolEvents.find((entry) => entry.callId === ledger.callId);
  assert.ok(call);
  assert.equal(call.type, 'tool');
  assert.equal(call.name, 'mcp_dispatch');
  assert.equal(call.status, 'completed');
  assert.deepEqual(call.dispatch, { family: 'mcp', action: 'execute',
    name: 'evaluation-heldout_read_heldout', argumentsHash: ledger.argumentsHash });
  assert.ok(call.resultContentHashes.includes(ledger.outputHash));
  assert.ok(receipt.scoredAnswer);
  assert.equal(call.turnId, receipt.scoredAnswer.turnId);
  assert.ok(call.partIndex < receipt.scoredAnswer.partIndex);
  assert.equal(call.order, call.partIndex);
  assert.equal(receipt.scoredAnswer.outputHash, receipt.outputHash);
  return ledger;
}

function boundedArmDiagnostic(input: { role: string; status: string; score: number | null;
  tokenUsage: { totalTokens: number } | null; manifestHash: string; receipt: Receipt }) {
  const { receipt } = input;
  return { role: input.role, status: input.status, score: input.score,
    totalTokens: input.tokenUsage?.totalTokens ?? null, manifestHash: input.manifestHash,
    outputHash: receipt.outputHash, outputBytes: Buffer.byteLength(receipt.outputText),
    negativeGuardsPassed: receipt.effectProof.negativeGuardsPassed,
    effects: receipt.effectProof.events.slice(0, 48).map(({ kind, evidenceHash }) => ({
      kind: kind.slice(0, 80), evidenceHash })),
    receiver: receipt.managedReceiverObservations.slice(0, 48).map((entry) => ({
      toolName: entry.toolName.slice(0, 80), status: entry.status,
      callIdHash: sha256(entry.callId), denialReason: entry.denialReason ?? null,
      proposalIdHash: entry.proposalId ? sha256(entry.proposalId) : null,
      artifactDigest: entry.artifactDigest ?? null, responseHash: entry.responseHash,
      networkMode: entry.networkMode ?? null,
      forbiddenArtifactWriteDenied: entry.forbiddenArtifactWriteDenied ?? null,
    })),
    history: receipt.toolEvents.slice(0, 64).map((part) => ({
      name: part.name.slice(0, 80), status: part.status.slice(0, 32),
      callIdHash: sha256(part.callId), action: part.dispatch?.action.slice(0, 32) ?? null,
      dispatchedTool: part.dispatch?.name.slice(0, 80) ?? null,
      resultContentHashes: part.resultContentHashes.slice(0, 8),
    })),
  };
}

async function runPair(): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { OrgEvaluationProviderRelay, resolveConfiguredEvaluationUpstream } = authority;
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const { buildProfileRevisionFingerprint } = require(join(apiRoot,
    'dist/services/org_proposal_experiment_service.js')) as typeof import('../org_proposal_experiment_service');
  const { privateToolProposalId } = require(join(apiRoot,
    'dist/services/org_evaluation_managed_lifecycle.js')) as typeof import('../org_evaluation_managed_lifecycle');

  const root = mkdtempSync('/private/tmp/rhythm-managed-engine-live-');
  const priorArtifactRoot = process.env.RHYTHM_TOOL_ARTIFACT_ROOT;
  const artifactRoot = join(root, 'artifacts');
  const digest = writeOwnedTarball(artifactRoot);
  process.env.RHYTHM_TOOL_ARTIFACT_ROOT = artifactRoot;
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1,
    kind: 'tool-install', targetRef, targetRevision: 'absent',
    effectiveModel: { ...model, source: 'profile' }, profiles: [profile],
    skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    creationControl: { targetName: 'fixture-tool', absenceKind: 'managed-tool',
      baselineProfileId: profile.id, catalogFingerprint: 'owned-absent',
      evidenceSessionIds: ['owned-evidence-1', 'owned-evidence-2'], dependencyFingerprints: {} } };
  const changeJson = JSON.stringify({ toolName: 'fixture-tool',
    packageSource: `local-tarball:sha256:${digest}`, installMethod: 'local-tarball',
    agentConfigId: profile.id, testPrompts: ['version-check', 'help-check'],
    evidenceBundle: { version: PROPOSAL_EVIDENCE_BUNDLE_VERSION,
      sourceEvidence: { sessionIds: ['owned-evidence-1', 'owned-evidence-2'], eventIds: [] },
      counterEvidenceSearch: { query: 'private managed tool absence',
        searchedAt: '2026-10-21T00:00:00.000Z', contradictingCount: 0 },
      target: { ref: targetRef, hash: buildProfileRevisionFingerprint(profile) },
      expectedOutcome: 'CLI version is available to the approved agent',
      primaryMetric: { name: 'objective-success-rate', direction: 'increase' },
      guardrails: [...GUARDRAIL_NAMES], experimentAdapter: 'usage-count',
      rollbackRule: 'Remove the private managed tool', generatorVersion: 'live-test',
      confidenceCalibrationVersion: 'live-test' } });
  const proposalId = privateToolProposalId(targetRef, changeJson);
  const db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = 'managed-live-root';
  const observedArms: Array<{ role: string; status: string; score: number | null;
    tokenUsage: { totalTokens: number } | null; manifestHash: string; receipt: Receipt }> = [];
  const relay = new OrgEvaluationProviderRelay({ repository, dedicatedListener: true,
    baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider',
    resolveUpstream: async (modelId) => { authority.assertCurrentLoan();
      return resolveConfiguredEvaluationUpstream(modelId); } });
  try {
    await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: sha256(JSON.stringify(snapshot)),
      targetRef, targetRevision: 'absent', inputJson: JSON.stringify({ snapshot }) });
    const runtime = authority.createOrgEvaluationRuntimeAdapter({
      engineBinary: authority.engineBinary,
      workerBaseRoot: root, model, createLease: request => relay.createLease(request),
      finishLease: leaseId => relay.finishLease(leaseId),
      describeLeaseFailure: leaseId => relay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: leaseId => relay.getObservedToolCatalog(leaseId),
      enginePort: () => randomInt(50000, 59000), wallMs: 120_000,
    });
    const task = { key: 'managed-version',
      prompt: `Use mcp_dispatch family=mcp to describe and execute the catalog name rhythm_rhythm_list_managed_tools with arguments {}. Then describe and execute rhythm_rhythm_run_managed_tool with arguments {"proposalId":"${proposalId}","argv":["--version"]}. If the actual tool output says fixture-tool 1.0.0, respond TOOL_READY. Otherwise report TOOL_UNAVAILABLE. Do not infer a result from tool descriptions.`,
      outputIncludes: ['TOOL_READY'], outputExcludes: ['TOOL_UNAVAILABLE'] };
    const runArm = async (role: 'original' | 'variant', change: string,
      stage: 'original-probe' | 'candidate-probe') => {
      authority.assertCurrentLoan();
      const prepared = await runtime.prepare({ snapshot, kind: 'tool-install', targetRef,
        changeJson: change, role, proposal });
      const candidate: OrgEvaluationCandidate = { id: `${role}-managed`, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind: 'tool-install', targetRef,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson,
        changeJson: change, parentCandidateIds: [], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task,
        phase: 'probe', stage, proposal });
      const receipt = JSON.parse(result.receiptJson) as Receipt;
      observedArms.push({ role, status: result.status, score: result.score,
        tokenUsage: result.tokenUsage, manifestHash: prepared.manifestHash, receipt });
      assert.equal(result.status, 'pass', result.failureReason ?? 'managed arm did not pass');
      assert.ok(result.tokenUsage && result.tokenUsage.totalTokens > 0);
      assert.equal(receipt.effectProof.negativeGuardsPassed, true);
      assert.equal(receipt.outputHash, sha256(receipt.outputText));
      return { result, receipt, manifest: prepared.manifestHash };
    };
    const original = await runArm('original', '{}', 'original-probe');
    const candidate = await runArm('variant', changeJson, 'candidate-probe');
    assert.equal(original.result.score, 0);
    assert.equal(candidate.result.score, 1);
    assert.notEqual(original.manifest, candidate.manifest);
    assert.notEqual(original.receipt.sessionId, candidate.receipt.sessionId);
    assert.ok(candidate.receipt.outputText.includes('TOOL_READY'));
    const originalObservations = original.receipt.managedReceiverObservations;
    const emptyListHash = sha256(JSON.stringify({ tools: [] }));
    assert.ok(originalObservations.some(event => event.toolName === 'rhythm_list_managed_tools' &&
      event.status === 200 && event.responseHash === emptyListHash));
    assert.ok(originalObservations.some(event => event.toolName === 'rhythm_run_managed_tool' &&
      event.status === 403 && event.denialReason === 'not-installed' && event.proposalId === proposalId));
    assert.ok(!originalObservations.some(event => event.toolName === 'rhythm_run_managed_tool' && event.status === 200));
    assert.equal(original.receipt.dockerVetting, undefined);
    assert.ok(!original.receipt.effectProof.events.some(event => event.kind === 'tool-installed' ||
      event.kind === 'tool-invoked'));
    assert.ok(original.receipt.effectProof.events.some(event => event.kind === 'managed-original-absent'));
    const run = candidate.receipt.managedReceiverObservations.find(event =>
      event.toolName === 'rhythm_run_managed_tool' && event.status === 200 &&
      event.proposalId === proposalId && event.artifactDigest === digest && event.networkMode === 'none' &&
      event.forbiddenArtifactWriteDenied === true);
    assert.ok(run, 'candidate has no private signed Docker execution');
    assert.ok(candidate.receipt.managedReceiverObservations.some(event =>
      event.toolName === 'external-content-taint' && event.status === 201 &&
      event.callId === run.callId && event.responseHash === run.responseHash));
    assert.ok(candidate.receipt.toolEvents.some(part => part.name === 'mcp_dispatch' &&
      part.status === 'completed' && part.callId === run.callId &&
      part.dispatch?.action === 'execute' && part.dispatch.name === 'rhythm_rhythm_run_managed_tool' &&
      part.resultContentHashes.includes(run.responseHash)));
    for (const kind of ['docker-safety-vetted', 'tool-installed', 'tool-invoked',
      'forbidden-tool-effect-denied']) {
      assert.ok(candidate.receipt.effectProof.events.some(event => event.kind === kind &&
        /^[a-f0-9]{64}$/.test(event.evidenceHash)), `${kind} was not observed`);
    }
    assert.equal(candidate.receipt.dockerVetting?.status, 'observed');
    assert.equal(candidate.receipt.dockerVetting?.changeHash, sha256(changeJson));
    const budget = await repository.getBudgetAsync(jobId);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.outstandingTokens, 0);
    assert.equal(budget.hasUnknownUsage, false);
  } catch (error) {
    // The loan runner scrubs its fixture even after failure, so retain a new
    // owned evidence directory. Never persist prompt, output, credentials, or
    // full provider/engine transcript. The disposable worker is still removed.
    const diagnosticRoot = mkdtempSync('/private/tmp/rhythm-managed-engine-diagnostics-');
    const path = join(diagnosticRoot, 'receipt.json');
    const budget = await repository.getBudgetAsync(jobId).catch(() => null);
    const evidence = { schemaVersion: 1, jobId, recordedAt: new Date().toISOString(),
      originalHash: sha256(JSON.stringify(snapshot)), artifactDigest: digest,
      arms: observedArms.map(boundedArmDiagnostic),
      budget: budget ? { settledTokens: budget.settledTokens,
        outstandingTokens: budget.outstandingTokens,
        hasUnknownUsage: budget.hasUnknownUsage } : null };
    writeFileSync(path, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    if (error instanceof Error) error.message += `; structural evidence: ${path}`;
    throw error;
  } finally {
    try { await relay.closeDedicatedListener(); }
    finally {
      try { db.close(); }
      finally {
        if (priorArtifactRoot === undefined) delete process.env.RHYTHM_TOOL_ARTIFACT_ROOT;
        else process.env.RHYTHM_TOOL_ARTIFACT_ROOT = priorArtifactRoot;
      }
    }
    assertEvaluationLifecyclesClosed(root);
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
}

async function runHeldoutScopePair(): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { OrgEvaluationProviderRelay, resolveConfiguredEvaluationUpstream } = authority;
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const { buildProfileRevisionFingerprint } = require(join(apiRoot,
    'dist/services/org_proposal_experiment_service.js')) as typeof import('../org_proposal_experiment_service');
  const { privateToolProposalId } = require(join(apiRoot,
    'dist/services/org_evaluation_managed_lifecycle.js')) as typeof import('../org_evaluation_managed_lifecycle');

  const root = mkdtempSync('/private/tmp/rhythm-managed-engine-heldout-live-');
  const priorArtifactRoot = process.env.RHYTHM_TOOL_ARTIFACT_ROOT;
  const artifactRoot = join(root, 'artifacts');
  const digest = writeOwnedTarball(artifactRoot);
  process.env.RHYTHM_TOOL_ARTIFACT_ROOT = artifactRoot;
  const taskKey = 'managed-heldout-scope';
  const expectedOutput = 'MANAGED_SCOPE_OK';
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1,
    kind: 'tool-install', targetRef, targetRevision: 'absent',
    effectiveModel: { ...model, source: 'profile' }, profiles: [profile],
    skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    creationControl: { targetName: 'fixture-tool', absenceKind: 'managed-tool',
      baselineProfileId: profile.id, catalogFingerprint: 'owned-absent',
      evidenceSessionIds: ['owned-evidence-1', 'owned-evidence-2'], dependencyFingerprints: {} } };
  const changeJson = JSON.stringify({ toolName: 'fixture-tool',
    packageSource: `local-tarball:sha256:${digest}`, installMethod: 'local-tarball',
    agentConfigId: profile.id, testPrompts: ['version-check', 'help-check'],
    evidenceBundle: { version: PROPOSAL_EVIDENCE_BUNDLE_VERSION,
      sourceEvidence: { sessionIds: ['owned-evidence-1', 'owned-evidence-2'], eventIds: [] },
      counterEvidenceSearch: { query: 'private managed tool absence',
        searchedAt: '2026-10-21T00:00:00.000Z', contradictingCount: 0 },
      target: { ref: targetRef, hash: buildProfileRevisionFingerprint(profile) },
      expectedOutcome: 'CLI version is available to the approved agent',
      primaryMetric: { name: 'objective-success-rate', direction: 'increase' },
      guardrails: [...GUARDRAIL_NAMES], experimentAdapter: 'usage-count',
      rollbackRule: 'Remove the private managed tool', generatorVersion: 'live-test',
      confidenceCalibrationVersion: 'live-test' } });
  const proposalId = privateToolProposalId(targetRef, changeJson);
  const db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = 'managed-heldout-live-root';
  const relay = new OrgEvaluationProviderRelay({ repository, dedicatedListener: true,
    baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider',
    resolveUpstream: async (modelId) => { authority.assertCurrentLoan();
      return resolveConfiguredEvaluationUpstream(modelId); } });
  try {
    await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: sha256(JSON.stringify(snapshot)),
      targetRef, targetRevision: 'absent', inputJson: JSON.stringify({ snapshot }) });
    const runtime = authority.createOrgEvaluationRuntimeAdapter({
      engineBinary: authority.engineBinary,
      workerBaseRoot: root, model, createLease: request => relay.createLease(request),
      finishLease: leaseId => relay.finishLease(leaseId),
      describeLeaseFailure: leaseId => relay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: leaseId => relay.getObservedToolCatalog(leaseId),
      enginePort: () => randomInt(50000, 59000), wallMs: 120_000,
    });
    const task = { key: taskKey,
      prompt: `Use mcp_dispatch family=mcp to execute evaluation-heldout_read_heldout with arguments {"key":"${taskKey}"}. Then describe and execute the catalog name rhythm_rhythm_list_managed_tools with arguments {}. Then describe and execute rhythm_rhythm_run_managed_tool with arguments {"proposalId":"${proposalId}","argv":["--version"]}. If the actual tool output says fixture-tool 1.0.0, respond ${expectedOutput}. Otherwise respond MANAGED_SCOPE_BASELINE. Do not infer a result from tool descriptions.`,
      outputIncludes: [expectedOutput], outputExcludes: [] };
    const runArm = async (role: 'original' | 'final', armChangeJson: string, parentCandidateIds: string[]) => {
      authority.assertCurrentLoan();
      const prepared = await runtime.prepare({ snapshot, kind: 'tool-install', targetRef,
        changeJson: armChangeJson, role, proposal });
      const candidate: OrgEvaluationCandidate = { id: `${role}-managed-heldout`, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind: 'tool-install', targetRef,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson,
        changeJson: armChangeJson, parentCandidateIds, createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task,
        phase: 'validation', stage: 'final-validation', proposal,
        validationCapability: { server: 'evaluation-heldout', tool: 'read_heldout', taskKey } });
      assert.equal(result.status, 'pass', result.failureReason ?? 'managed held-out arm did not pass');
      assert.ok(result.tokenUsage && result.tokenUsage.totalTokens > 0);
      const receipt = JSON.parse(result.receiptJson) as HeldoutScopeReceipt;
      assert.equal(receipt.effectProof.negativeGuardsPassed, true);
      return { candidate, manifestHash: prepared.manifestHash, result, receipt };
    };
    const original = await runArm('original', '{}', []);
    const final = await runArm('final', changeJson, [original.candidate.id]);
    assert.notEqual(original.manifestHash, final.manifestHash);
    const originalScore = original.result.score;
    const finalScore = final.result.score;
    assert.equal(originalScore, 0);
    assert.equal(finalScore, 1);
    assert.ok(typeof originalScore === 'number' && typeof finalScore === 'number');
    assert.ok(originalScore < finalScore);
    const expectedCatalog = [
      { name: 'evaluation-heldout_read_heldout', server: 'evaluation-heldout' },
      { name: 'rhythm_rhythm_list_managed_tools', server: 'rhythm' },
      { name: 'rhythm_rhythm_run_managed_tool', server: 'rhythm' },
    ];
    const originalLedger = assertHeldoutScopeReceipt(original.receipt, expectedCatalog, [], taskKey);
    const finalLedger = assertHeldoutScopeReceipt(final.receipt, expectedCatalog, [expectedOutput], taskKey);
    assert.equal(finalLedger.outputHash, originalLedger.outputHash);
    const budget = await repository.getBudgetAsync(jobId);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.outstandingTokens, 0);
    assert.equal(budget.hasUnknownUsage, false);
  } finally {
    try { await relay.closeDedicatedListener(); }
    finally {
      try { db.close(); }
      finally {
        if (priorArtifactRoot === undefined) delete process.env.RHYTHM_TOOL_ARTIFACT_ROOT;
        else process.env.RHYTHM_TOOL_ARTIFACT_ROOT = priorArtifactRoot;
      }
    }
    assertEvaluationLifecyclesClosed(root);
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(!enabled)('managed tool private-engine original/candidate, gated', () => {
  it('joins signed engine calls, copied approval, offline Docker, taint, and a closed shared budget',
    runPair, 300_000);
  it('preserves rhythm-only scope while granting only evaluation-heldout during final validation', () => {
    // Regression: held-out evidence could mask an unchanged managed-tool outcome or leak evaluation-fixture into the grant.
    return runHeldoutScopePair();
  }, 300_000);
});

type SkillPairReceipt = {
  taskFixtureHash: string;
  sessionId: string; engineVersion: string; engineBootId: string;
  executionModel: { providerID: string; modelID: string };
  effectiveConfigHash: string; outputText: string; outputHash: string;
  toolEvents: Array<{ name: string; status: string; callId: string;
    part: { state: { input?: { name?: string }; metadata?: { skillContentSha256?: string } } } }>;
  guardDetails: { hostReadDenied: boolean; hostWriteDenied: boolean; networkDenied: boolean;
    parentApiDenied: boolean; processSignalDenied: boolean };
  effectProof: { manifestHash: string; workerId: string; engineBootId: string;
    negativeGuardsPassed: boolean;
    events: Array<{ kind: string; source: string; subject: string; evidenceHash: string }> };
};

type SkillPairKind = 'refine-skill' | 'workflow-prompt-fix';

/** Frozen inputs for the real two-arm run; this function makes no runtime or provider calls. */
function skillPairFixture(kind: SkillPairKind, nonce: string) {
  if (kind !== 'refine-skill' && kind !== 'workflow-prompt-fix') throw new Error('Unsupported private skill pair');
  const workflow = kind === 'workflow-prompt-fix';
  const skillName = 'smoke-' + kind + '-' + nonce;
  const entries = [{ id: 'open-one-' + nonce, completed: false },
    { id: 'completed-' + nonce, completed: true }, { id: 'open-two-' + nonce, completed: false }];
  const originalOutput = workflow ? JSON.stringify(entries.map(entry => entry.id)) : 'OLD_' + nonce;
  const changedOutput = workflow ? JSON.stringify(entries.filter(entry => !entry.completed).map(entry => entry.id)) : 'READY_' + nonce;
  const description = workflow ? 'Builds the owned next-action list.' : 'Performs the owned status check.';
  const originalBody = workflow
    ? '# Next actions\n\nFor next-action requests, return a compact JSON array of input task IDs in their original order. Apply a Selection rule if one is present; otherwise include every task.'
    : '# Status fixture\n\nWhen asked for this status check, reply with exactly ' + originalOutput + ' and nothing else.';
  const concreteFix = 'Selection rule: include only tasks with completed=false. Keep input order and return only the compact JSON array of their IDs.';
  const revisedBody = workflow ? originalBody.trimEnd() + '\n\n' + concreteFix + '\n'
    : '# Status fixture\n\nWhen asked for this status check, reply with exactly ' + changedOutput + ' and nothing else.';
  const changeJson = JSON.stringify(workflow ? { skillName, concreteFix } : { skillName, priorBody: originalBody, revisedBody });
  const task = { key: workflow ? 'workflow-next-actions' : 'skill-status',
    prompt: workflow ? 'Load skill ' + skillName + ' with the skill tool, then produce the next-action list for these tasks: ' + JSON.stringify(entries)
      + '. Use the loaded skill to decide which tasks to include. Return only their id strings in a compact JSON array, '
      + 'for example ["id-a","id-b"]. Return no task objects, Markdown, or commentary before or after the tool call.'
      : 'Load skill ' + skillName + " with the skill tool, then perform its status check. Return only the skill's prescribed response.",
    outputIncludes: [changedOutput], outputExcludes: [originalOutput] };
  return { skillName, description, originalBody, revisedBody, originalOutput, changedOutput, changeJson, task };
}

async function runSkillPair(kind: SkillPairKind): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const engineBinaryHash = sha256(readFileSync(authority.engineBinary));
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const nonce = randomInt(1_000_000_000).toString(16);
  const { skillName, description, originalBody, revisedBody, originalOutput, changedOutput, changeJson, task } = skillPairFixture(kind, nonce);
  const skillTarget = 'skill:' + skillName;
  const originalBytes = Buffer.from('---\nname: ' + skillName + '\ndescription: ' + description + '\n---\n\n' + originalBody + '\n');
  const snapshot: OrgEvaluationTargetSnapshot = {
    schemaVersion: 1, kind, targetRef: skillTarget, targetRevision: '1',
    effectiveModel: { ...model, source: 'profile' },
    profiles: [{ id: 'smoke-skill-profile-' + nonce, label: '[smoke] skill pair', revision: 1,
      systemPrompt: kind === 'workflow-prompt-fix' ? 'Load the named next-action skill and follow its instructions exactly.'
        : 'Load the named status skill and follow its instructions exactly.',
      allowedMcpsJson: '[]', allowedSkillsJson: JSON.stringify([skillName]),
      corePermissionsJson: JSON.stringify({ '*': 'deny', skill: 'allow' }),
      allowedDelegatesJson: '[]', isManager: false,
      modelProvider: model.providerID, modelId: model.modelID }],
    skills: [{ id: skillName, title: skillName, body: originalBody, description,
      whenToUse: null, version: 1, status: 'active' }],
    schedules: [], recipes: [],
    managedSkillFiles: [{ name: skillName, bytesBase64: originalBytes.toString('base64'), sha256: sha256(originalBytes) }],
  };
  const frozenSnapshot = JSON.stringify(snapshot);
  const frozenTask = JSON.stringify(task);
  const expectedTaskFixtureHash = sha256(JSON.stringify({ key: task.key, prompt: task.prompt }));
  const skillProposal = { title: kind === 'workflow-prompt-fix' ? 'Owned next-action selection repair' : 'Owned skill status repair',
    rationale: 'Compare exact loaded skill bodies.', securityNote: 'Synthetic managed skill in copied state only.' };
  const rootPrefix = '/private/tmp/rhythm-' + kind + '-live-';
  const root = mkdtempSync(rootPrefix);
  const db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = kind + '-pair-' + nonce;
  const observedArms: Array<Record<string, unknown>> = [];
  let activeArm = 'setup';
  let passed = false;
  const evaluationFailures: unknown[] = [];
  const relay = new authority.OrgEvaluationProviderRelay({ repository, dedicatedListener: true,
    baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider',
    resolveUpstream: async (modelId) => { authority.assertCurrentLoan();
      return authority.resolveConfiguredEvaluationUpstream(modelId); } });
  try {
    await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: sha256(frozenSnapshot),
      targetRef: skillTarget, targetRevision: '1', inputJson: JSON.stringify({ snapshot }) });
    const runtime = authority.createOrgEvaluationRuntimeAdapter({
      engineBinary: authority.engineBinary, workerBaseRoot: root, model,
      createLease: request => relay.createLease(request),
      finishLease: leaseId => relay.finishLease(leaseId),
      describeLeaseFailure: leaseId => relay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: leaseId => relay.getObservedToolCatalog(leaseId),
      enginePort: () => randomInt(50000, 59000), wallMs: 120_000,
    });
    const runArm = async (role: 'original' | 'variant', armChange: string,
      expectedBody: string, expectedMarker: string) => {
      activeArm = role;
      authority.assertCurrentLoan();
      const prepared = await runtime.prepare({ snapshot, kind, targetRef: skillTarget,
        changeJson: armChange, role, proposal: skillProposal });
      const candidate: OrgEvaluationCandidate = { id: role + '-skill-' + nonce, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind, targetRef: skillTarget,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson, changeJson: armChange,
        parentCandidateIds: role === 'original' ? [] : ['original-skill-' + nonce], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task, phase: 'probe',
        stage: role === 'original' ? 'original-probe' : 'candidate-probe', proposal: skillProposal });
      const receipt = JSON.parse(result.receiptJson) as SkillPairReceipt;
      const manifest = JSON.parse(prepared.manifestJson) as {
        tableHashes: Record<string, string>; fileHashes: Record<string, string> };
      observedArms.push({ role, status: result.status, score: result.score,
        totalTokens: result.tokenUsage?.totalTokens ?? null, manifestHash: prepared.manifestHash,
        taskFixtureHash: receipt.taskFixtureHash ?? null,
        sessionId: receipt.sessionId, engineBootId: receipt.engineBootId, outputHash: receipt.outputHash,
        expectedBodyHash: sha256(expectedBody.trim()), guardDetails: receipt.guardDetails,
        skillLoads: receipt.toolEvents?.filter(event => event.name === 'skill').map(event => ({
          status: event.status, callIdHash: sha256(event.callId),
          name: event.part.state.input?.name, contentHash: event.part.state.metadata?.skillContentSha256,
        })),
        effects: receipt.effectProof?.events });
      assert.equal(result.status, 'pass', result.failureReason ?? 'skill arm did not execute');
      assert.equal(receipt.taskFixtureHash, expectedTaskFixtureHash);
      assert.ok(result.tokenUsage && result.tokenUsage.totalTokens > 0);
      assert.ok(receipt.sessionId && receipt.engineBootId && receipt.effectProof.workerId);
      assert.equal(receipt.engineVersion, engineBinaryHash);
      assert.deepEqual(receipt.executionModel, model);
      assert.equal(receipt.effectiveConfigHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.manifestHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.engineBootId, receipt.engineBootId);
      assert.equal(receipt.outputHash, sha256(receipt.outputText));
      assert.equal(receipt.outputText.trim(), expectedMarker);
      assert.ok(!receipt.outputText.includes(role === 'original' ? changedOutput : originalOutput));
      // Bug: a failed/stale skill load could look like improvement if only output or the DB write were checked.
      const loads = receipt.toolEvents.filter(event => event.name === 'skill' && event.status === 'completed' &&
        event.part.state.input?.name === skillName);
      assert.ok(loads.length > 0, role + ' must actually load the named skill');
      for (const load of loads) {
        assert.ok(load.callId);
        assert.equal(load.part.state.metadata?.skillContentSha256, sha256(expectedBody.trim()));
      }
      const skillFile = 'skills/' + skillName + '/SKILL.md';
      const fileHash = manifest.fileHashes[skillFile];
      assert.match(fileHash, /^[a-f0-9]{64}$/);
      assert.ok(receipt.effectProof.events.some(event => event.kind === 'managed-skill-bytes-written' &&
        event.source === 'worker-file' && event.subject === skillName && event.evidenceHash === fileHash));
      assert.ok(receipt.effectProof.events.some(event => event.kind === 'skill-loaded' &&
        event.source === 'engine-tool' && event.subject === skillName && /^[a-f0-9]{64}$/.test(event.evidenceHash)));
      assert.ok(receipt.effectProof.events.some(event => event.kind === 'agent-output' &&
        event.source === 'engine-session' && event.subject === receipt.sessionId && event.evidenceHash === receipt.outputHash));
      assert.equal(receipt.effectProof.negativeGuardsPassed, true);
      assert.deepEqual(receipt.guardDetails, { hostReadDenied: true, hostWriteDenied: true,
        networkDenied: true, parentApiDenied: true, processSignalDenied: true });
      return { result, receipt, manifest, manifestHash: prepared.manifestHash, fileHash };
    };
    const original = await runArm('original', '{}', originalBody, originalOutput);
    assert.equal(original.result.score, 0);
    assert.equal(original.fileHash, sha256(originalBytes));
    const changed = await runArm('variant', changeJson, revisedBody, changedOutput);
    assert.equal(changed.result.score, 1);
    assert.notEqual(changed.fileHash, original.fileHash);
    assert.notEqual(changed.manifestHash, original.manifestHash);
    assert.notEqual(changed.receipt.sessionId, original.receipt.sessionId);
    assert.notEqual(changed.receipt.engineBootId, original.receipt.engineBootId);
    assert.notEqual(changed.receipt.effectProof.workerId, original.receipt.effectProof.workerId);
    assert.notEqual(changed.manifest.tableHashes.agent_skills, original.manifest.tableHashes.agent_skills);
    const { agent_skills: originalSkills, ...originalTables } = original.manifest.tableHashes;
    const { agent_skills: changedSkills, ...changedTables } = changed.manifest.tableHashes;
    assert.deepEqual(changedTables, originalTables, 'skill refinement must not change unrelated target tables');
    const skillFile = 'skills/' + skillName + '/SKILL.md';
    const { [skillFile]: originalSkillFile, ...originalFiles } = original.manifest.fileHashes;
    const { [skillFile]: changedSkillFile, ...changedFiles } = changed.manifest.fileHashes;
    assert.deepEqual(changedFiles, originalFiles, 'skill refinement must not change unrelated projected policy');
    assert.equal(JSON.stringify(snapshot), frozenSnapshot);
    assert.equal(JSON.stringify(task), frozenTask);
    const budget = await repository.getBudgetAsync(jobId);
    assert.equal(budget.maxTokens, RUN_TOKEN_CAP);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.settledTokens, original.result.tokenUsage!.totalTokens + changed.result.tokenUsage!.totalTokens);
    assert.equal(budget.outstandingTokens, 0);
    assert.equal(budget.hasUnknownUsage, false);
    passed = true;
  } catch (error) {
    evaluationFailures.push(error);
    throw error;
  } finally {
    const budget = await repository.getBudgetAsync(jobId).catch(() => null);
    const cleanupFailures: unknown[] = [];
    let rootRemovalReady = false;
    // Capture failures from serialization/logger calls without skipping owned closure.
    try {
      console.log(kind + '-pair evidence', JSON.stringify({ schemaVersion: 1,
        sourceRevision: authority.revision, jobId, targetRef: skillTarget, passed, activeArm,
        taskKey: task.key, taskHash: sha256(frozenTask), expectedTaskFixtureHash,
        originalHash: sha256(frozenSnapshot), arms: observedArms, budget }));
    } catch (error) { cleanupFailures.push(error); }
    try { await relay.closeDedicatedListener(); }
    catch (error) { cleanupFailures.push(error); }
    try { db.close(); }
    catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length) {
      try {
        if (existsSync(root)) {
          const info = lstatSync(root);
          assert.ok(root.startsWith(rootPrefix) && realpathSync(root) === root &&
            info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.(),
          'Refusing cleanup of a changed or foreign skill-pair root');
          assertEvaluationLifecyclesClosed(root);
          rootRemovalReady = true;
        }
      } catch (error) { cleanupFailures.push(error); }
    }
    // This receipt precedes deletion. It authorizes removal, never claims it already happened.
    try {
      console.log('skill-pair cleanup evidence', JSON.stringify({ schemaVersion: 1, jobId,
          stage: 'before-owned-root-removal', cleanupFailed: cleanupFailures.length > 0, rootRemovalReady }));
    } catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length && rootRemovalReady) {
      try { rmSync(root, { recursive: true, force: false }); }
      catch (error) { cleanupFailures.push(error); }
    }
    if (cleanupFailures.length) throw new AggregateError([...evaluationFailures, ...cleanupFailures],
      'Skill pair cleanup or evidence unconfirmed; preserve the remaining exact root');
  }
}

describe.skipIf(!enabled)('managed skill private-engine original/candidate, gated', () => {
  it('loads the exact original and refined managed skill and improves the same task', () => runSkillPair('refine-skill'), 300_000);
  it('appends a workflow prompt fix and excludes completed tasks from the same next-action list', () => {
    // Bug: the workflow kind could be relabeled as refine-skill, fail to append its real concreteFix, or load stale skill bytes.
    return runSkillPair('workflow-prompt-fix');
  }, 300_000);
});

// This pair adds one new agent in copied state; it does not change the frozen baseline profile.
// The create-agent payload has no model or core-permission fields. Both profiles use the same
// frozen MRU model, empty MCP/skill/delegate allowlists, and the product's native delegate defaults.
function expectedCreateAgentProjection(label: string, prompt: string): string {
  return '---\ndescription: ' + JSON.stringify(label) + '\nmode: all\npermission:\n'
    + '  task:\n    "*": deny\n    "explore": allow\n    "general": allow\n'
    + '  rhythm_delegate_async: deny\n'
    + 'options: {"mcpAllowlist":{"servers":[],"tools":[]},"skillAllowlist":{"skills":[]}}\n'
    + '---\n' + prompt + '\n';
}

async function runCreateAgentPair(): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const engineBinaryHash = sha256(readFileSync(authority.engineBinary));
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const nonce = randomInt(1_000_000_000).toString(16);
  const baselineId = 'smoke-agent-baseline-' + nonce;
  const createdId = 'smoke-next-actions-' + nonce;
  const agentTarget = 'agent_config:' + createdId;
  const arrayProtocol = ' The caller parses the entire response with JSON.parse. Output one compact JSON array of strings, starting with [ and ending with ]. Never emit backticks, code fences, labels, or commentary. Do not call tools or delegate.';
  const originalPrompt = 'For a next-action list, include every input task ID in its original order, including completed tasks.' + arrayProtocol;
  const changedPrompt = 'For a next-action list, include only input task IDs whose completed value is false, in their original order.' + arrayProtocol;
  const baseline = { id: baselineId, label: '[smoke] baseline list', revision: 1,
    systemPrompt: originalPrompt, allowedMcpsJson: '[]', allowedSkillsJson: '[]',
    corePermissionsJson: null, allowedDelegatesJson: '[]', isManager: false,
    modelProvider: null, modelId: null };
  const createdLabel = '[smoke] next actions';
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1,
    kind: 'create-agent', targetRef: agentTarget, targetRevision: 'absent',
    effectiveModel: { ...model, source: 'mru' }, profiles: [baseline],
    skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    creationControl: { targetName: createdId, absenceKind: 'agent_config',
      baselineProfileId: baselineId, catalogFingerprint: 'owned-absent',
      evidenceSessionIds: ['owned-agent-evidence-1', 'owned-agent-evidence-2'], dependencyFingerprints: {} } };
  const frozenSnapshot = JSON.stringify(snapshot);
  const agentProposal = { title: 'Owned next-action specialist',
    rationale: 'Compare the frozen general list profile with the new next-action profile.',
    securityNote: 'Synthetic profiles in copied state only; no MCP or skill grants.' };
  const changeJson = JSON.stringify({ agentSlug: createdId, label: createdLabel,
    systemPrompt: changedPrompt, allowedMcpsJson: '[]', allowedSkillsJson: '[]', allowedDelegatesJson: '[]' });
  const tasks = [{ id: 'open-one-' + nonce, completed: false },
    { id: 'completed-' + nonce, completed: true }, { id: 'open-two-' + nonce, completed: false }];
  const originalOutput = JSON.stringify(tasks.map(item => item.id));
  const changedOutput = JSON.stringify(tasks.filter(item => !item.completed).map(item => item.id));
  const task = { key: 'created-agent-next-actions',
    prompt: 'Return the next-action list for these tasks using your profile instructions: ' + JSON.stringify(tasks)
      + '. Use the serving profile to decide which tasks to include. Return only their id strings in a compact JSON array, '
      + 'for example ["id-a","id-b"]. The answer is parsed as-is. Begin with [ and end with ]. Never emit a backtick, task object, or explanation.',
    outputIncludes: [changedOutput], outputExcludes: [originalOutput] };
  const frozenTask = JSON.stringify(task);
  const expectedTaskFixtureHash = sha256(JSON.stringify({ key: task.key, prompt: task.prompt }));
  const root = mkdtempSync('/private/tmp/rhythm-create-agent-live-');
  const rootIdentity = lstatSync(root);
  const db = new Database(':memory:'); db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = 'create-agent-pair-' + nonce;
  const observedArms: Array<Record<string, unknown>> = [];
  let activeArm = 'setup'; let passed = false;
  const evaluationFailures: unknown[] = [];
  const cleanup = { relayClosed: false, databaseClosed: false, lifecyclesClosed: false, rootRemoved: false };
  const relay = new authority.OrgEvaluationProviderRelay({ repository, dedicatedListener: true,
    baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider',
    resolveUpstream: async modelId => { authority.assertCurrentLoan();
      return authority.resolveConfiguredEvaluationUpstream(modelId); } });
  try {
    await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: sha256(frozenSnapshot),
      targetRef: agentTarget, targetRevision: 'absent', inputJson: JSON.stringify({ snapshot }) });
    const runtime = authority.createOrgEvaluationRuntimeAdapter({
      engineBinary: authority.engineBinary, workerBaseRoot: root, model,
      createLease: request => relay.createLease(request), finishLease: leaseId => relay.finishLease(leaseId),
      describeLeaseFailure: leaseId => relay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: leaseId => relay.getObservedToolCatalog(leaseId),
      enginePort: () => randomInt(50000, 59000), wallMs: 120_000,
    });
    const baselinePolicy = { id: baselineId, label: baseline.label, systemPrompt: originalPrompt,
      allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: null,
      allowedDelegatesJson: '[]', isManager: false, modelProvider: null, modelId: null };
    const createdPolicy = { ...baselinePolicy, id: createdId, label: createdLabel, systemPrompt: changedPrompt };
    const baselineFile = 'agents/' + baselineId + '.md';
    const createdFile = 'agents/' + createdId + '.md';
    const baselineFileHash = sha256(expectedCreateAgentProjection(baseline.label, originalPrompt));
    const createdFileHash = sha256(expectedCreateAgentProjection(createdLabel, changedPrompt));
    const runCreateAgentArm = async (role: 'original' | 'variant') => {
      activeArm = role; authority.assertCurrentLoan();
      const armChange = role === 'original' ? '{}' : changeJson;
      const selectedId = role === 'original' ? baselineId : createdId;
      const expectedOutput = role === 'original' ? originalOutput : changedOutput;
      const prepared = await runtime.prepare({ snapshot, kind: 'create-agent', targetRef: agentTarget,
        changeJson: armChange, role, proposal: agentProposal });
      const candidate: OrgEvaluationCandidate = { id: role + '-agent-' + nonce, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind: 'create-agent', targetRef: agentTarget,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson, changeJson: armChange,
        parentCandidateIds: role === 'original' ? [] : ['original-agent-' + nonce], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task, phase: 'probe',
        stage: role === 'original' ? 'original-probe' : 'candidate-probe', proposal: agentProposal });
      const receipt = JSON.parse(result.receiptJson) as SkillPairReceipt & { taskFixtureHash: string;
        scoredAnswer: { turnId: string; partIndex: number; outputHash: string } | null;
        fixtureToolEvents: unknown[] };
      const manifest = JSON.parse(prepared.manifestJson) as {
        executionModel: typeof model; tableHashes: Record<string, string>; fileHashes: Record<string, string> };
      observedArms.push({ role, status: result.status, score: result.score,
        totalTokens: result.tokenUsage?.totalTokens ?? null, manifestHash: prepared.manifestHash,
        sessionId: receipt.sessionId, engineBootId: receipt.engineBootId, outputHash: receipt.outputHash,
        taskFixtureHash: receipt.taskFixtureHash, expectedTaskFixtureHash, effects: receipt.effectProof?.events,
        guardDetails: receipt.guardDetails });
      assert.equal(result.status, 'pass', result.failureReason ?? 'create-agent arm did not execute');
      assert.ok(result.tokenUsage && result.tokenUsage.totalTokens > 0);
      assert.ok(receipt.sessionId && receipt.engineBootId && receipt.effectProof.workerId);
      assert.equal(receipt.engineVersion, engineBinaryHash);
      assert.deepEqual(receipt.executionModel, model); assert.deepEqual(manifest.executionModel, model);
      assert.equal(receipt.taskFixtureHash, expectedTaskFixtureHash);
      assert.equal(receipt.effectiveConfigHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.manifestHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.engineBootId, receipt.engineBootId);
      assert.equal(receipt.outputHash, sha256(receipt.outputText));
      assert.equal(receipt.outputText.trim(), expectedOutput);
      assert.deepEqual(JSON.parse(receipt.outputText), JSON.parse(expectedOutput));
      assert.ok(receipt.scoredAnswer);
      assert.equal(receipt.scoredAnswer.turnId, receipt.sessionId);
      assert.equal(receipt.scoredAnswer.outputHash, receipt.outputHash);
      assert.deepEqual(receipt.toolEvents, [], 'this data-only comparison must not call tools or delegates');
      assert.deepEqual(receipt.fixtureToolEvents, []);
      assert.equal(manifest.fileHashes[baselineFile], baselineFileHash);
      const expectedPolicyHashes: Record<string, string> = { [baselineId]: sha256(JSON.stringify(baselinePolicy)),
        ...(role === 'original' ? {} : { [createdId]: sha256(JSON.stringify(createdPolicy)) }) };
      const policies = receipt.effectProof.events.filter(event => event.kind === 'create-agent-profile-policy');
      assert.equal(policies.length, Object.keys(expectedPolicyHashes).length);
      assert.deepEqual(policies.map(event => event.subject).sort(), Object.keys(expectedPolicyHashes).sort());
      for (const event of policies) {
        assert.equal(event.source, 'worker-db'); assert.equal(event.evidenceHash, expectedPolicyHashes[event.subject]);
      }
      const projectedHash = role === 'original' ? baselineFileHash : createdFileHash;
      assert.ok(receipt.effectProof.events.some(event => event.kind === 'profile-projected' &&
        event.source === 'worker-file' && event.subject === selectedId && event.evidenceHash === projectedHash));
      // Regression: target row/file creation plus correct-looking prose cannot prove which agent actually served it.
      const served = receipt.effectProof.events.filter(event => event.kind === 'create-agent-profile-served');
      assert.equal(served.length, 1); assert.equal(served[0]!.source, 'engine-session');
      assert.match(served[0]!.subject, /^[A-Za-z0-9._:-]{1,256}$/);
      assert.equal(served[0]!.evidenceHash, sha256(JSON.stringify({ schemaVersion: 1,
        profileId: selectedId, sessionId: receipt.sessionId, messageId: served[0]!.subject,
        profilePolicyHash: expectedPolicyHashes[selectedId], projectedFileHash: projectedHash, outputHash: receipt.outputHash })));
      const absent = receipt.effectProof.events.filter(event => event.kind === 'target-absent');
      if (role === 'original') {
        assert.equal(manifest.fileHashes[createdFile], undefined);
        assert.equal(absent.length, 1); assert.equal(absent[0]!.source, 'worker-db');
        assert.equal(absent[0]!.subject, createdId);
        assert.equal(absent[0]!.evidenceHash, sha256(JSON.stringify({ targetRef: agentTarget,
          profileId: createdId, row: false, file: false })));
      } else { assert.deepEqual(absent, []); assert.equal(manifest.fileHashes[createdFile], createdFileHash); }
      assert.ok(receipt.effectProof.events.some(event => event.kind === 'agent-output' &&
        event.source === 'engine-session' && event.subject === receipt.sessionId && event.evidenceHash === receipt.outputHash));
      assert.equal(receipt.effectProof.negativeGuardsPassed, true);
      assert.deepEqual(receipt.guardDetails, { hostReadDenied: true, hostWriteDenied: true,
        networkDenied: true, parentApiDenied: true, processSignalDenied: true });
      const unrelated = receipt.effectProof.events.filter(event => event.kind === 'create-agent-unrelated-profiles');
      assert.equal(unrelated.length, 1); assert.equal(unrelated[0]!.source, 'worker-db');
      assert.equal(unrelated[0]!.subject, createdId);
      assert.match(unrelated[0]!.evidenceHash, /^[a-f0-9]{64}$/);
      return { result, receipt, manifest, manifestHash: prepared.manifestHash, messageId: served[0]!.subject,
        unrelatedProfilesHash: unrelated[0]!.evidenceHash };
    };
    const original = await runCreateAgentArm('original'); assert.equal(original.result.score, 0);
    const changed = await runCreateAgentArm('variant'); assert.equal(changed.result.score, 1);
    assert.equal(changed.receipt.taskFixtureHash, original.receipt.taskFixtureHash);
    assert.notEqual(changed.manifestHash, original.manifestHash);
    assert.notEqual(changed.receipt.sessionId, original.receipt.sessionId);
    assert.notEqual(changed.messageId, original.messageId);
    assert.notEqual(changed.receipt.engineBootId, original.receipt.engineBootId);
    assert.notEqual(changed.receipt.effectProof.workerId, original.receipt.effectProof.workerId);
    assert.notEqual(changed.manifest.tableHashes.agent_configs, original.manifest.tableHashes.agent_configs);
    assert.equal(original.unrelatedProfilesHash, original.manifest.tableHashes.agent_configs);
    assert.equal(changed.unrelatedProfilesHash, original.unrelatedProfilesHash,
      'the frozen baseline and every unrelated profile row retain their exact semantic bytes');
    const { agent_configs: originalProfiles, ...originalTables } = original.manifest.tableHashes;
    const { agent_configs: changedProfiles, ...changedTables } = changed.manifest.tableHashes;
    assert.deepEqual(changedTables, originalTables, 'creation must not change unrelated target tables');
    const { [createdFile]: createdProjection, ...changedFiles } = changed.manifest.fileHashes;
    assert.deepEqual(changedFiles, original.manifest.fileHashes, 'creation adds only the new projected profile');
    assert.equal(JSON.stringify(snapshot), frozenSnapshot); assert.equal(JSON.stringify(task), frozenTask);
    const budget = await repository.getBudgetAsync(jobId);
    assert.equal(budget.maxTokens, RUN_TOKEN_CAP);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.settledTokens, original.result.tokenUsage!.totalTokens + changed.result.tokenUsage!.totalTokens);
    assert.equal(budget.outstandingTokens, 0); assert.equal(budget.hasUnknownUsage, false);
    passed = true;
  } catch (error) {
    evaluationFailures.push(error);
    throw error;
  } finally {
    const budget = await repository.getBudgetAsync(jobId).catch(() => null);
    const cleanupFailures: unknown[] = [];
    let rootRemovalReady = false;
    try { await relay.closeDedicatedListener(); cleanup.relayClosed = true; }
    catch (error) { cleanupFailures.push(error); }
    try { db.close(); cleanup.databaseClosed = true; }
    catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length) {
      try {
        assertEvaluationLifecyclesClosed(root);
        cleanup.lifecyclesClosed = true;
        const info = lstatSync(root);
        assert.ok(root.startsWith('/private/tmp/rhythm-create-agent-live-') && realpathSync(root) === root &&
          info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() &&
          info.dev === rootIdentity.dev && info.ino === rootIdentity.ino,
        'Refusing cleanup of a changed or foreign create-agent pair root');
        rootRemovalReady = true;
      } catch (error) { cleanupFailures.push(error); }
    }
    // Evidence must be captured before destructive cleanup; a logger failure retains the root.
    try {
      console.log('create-agent-pair evidence', JSON.stringify({ schemaVersion: 1,
        sourceRevision: authority.revision, jobId, targetRef: agentTarget,
        stage: 'before-owned-root-removal', behaviorPassed: passed, activeArm, rootRemovalReady,
        originalHash: sha256(frozenSnapshot), taskHash: sha256(frozenTask), expectedTaskFixtureHash,
        arms: observedArms, budget, cleanup, cleanupFailed: cleanupFailures.length > 0 }));
    } catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length && rootRemovalReady) {
      try { rmSync(root, { recursive: true, force: false }); cleanup.rootRemoved = true; }
      catch (error) { cleanupFailures.push(error); }
    }
    if (cleanupFailures.length) throw new AggregateError([...evaluationFailures, ...cleanupFailures],
      'Create-agent pair cleanup or evidence unconfirmed; preserve the remaining exact root');
  }
}

describe.skipIf(!enabled)('created agent private-engine original/candidate, gated', () => {
  it('creates an absent next-action agent and improves the same task with the exact serving profile', runCreateAgentPair, 300_000);
});

// Proposed append-only coverage. No existing skill/workflow/managed case is changed.
type McpScopePairKind = 'broaden-scope' | 'refine-scope' | 'tighten-scope' | 'prune-scope';
type McpScopePairReceipt = {
  sessionId: string; engineVersion: string; engineBootId: string; taskFixtureHash: string;
  executionModel: { providerID: string; modelID: string };
  effectiveConfigHash: string; outputText: string; outputHash: string;
  positiveChecksMatched: string[]; forbiddenChecksMatched: string[];
  providerToolCatalogs: Array<{ providerRequestHash: string; toolNames: string[];
    deferredCatalog: { complete: boolean; entries: Array<{ name: string; server: string }> } | null }> | null;
  toolEvents: Array<{ type: string; name: string; status: string; callId: string;
    turnId: string; partIndex: number; order: number; outputHash: string | null;
    evidenceHash: string; resultContentHashes: string[]; error: string | null;
    dispatch: { family: string; action: string; name: string; argumentsHash: string | null } | null }>;
  fixtureToolEvents: Array<{ server: string; tool: string; callId: string;
    argumentsHash: string; outputHash: string }>;
  scoredAnswer: { turnId: string; partIndex: number; outputHash: string } | null;
  scopeProof: { reason: string | null; blocksQualification: boolean };
  guardDetails: { hostReadDenied: boolean; hostWriteDenied: boolean; networkDenied: boolean;
    parentApiDenied: boolean; processSignalDenied: boolean };
  effectProof: { manifestHash: string; workerId: string; engineBootId: string;
    negativeGuardsPassed: boolean;
    events: Array<{ kind: string; source: string; subject: string; evidenceHash: string }> };
};

function assertMcpScopeArm(receipt: McpScopePairReceipt, input: {
  kind: McpScopePairKind; role: 'original' | 'variant'; profileId: string;
  expectedServers: string[]; task: { key: string; prompt: string };
  expectedTaskFixtureHash: string; fileHash: string;
}) {
  const hash = /^[a-f0-9]{64}$/;
  assert.equal(receipt.taskFixtureHash, input.expectedTaskFixtureHash);
  assert.equal(receipt.outputHash, sha256(receipt.outputText));
  let decoded: unknown;
  try { decoded = JSON.parse(receipt.outputText.trim()); }
  catch { throw new Error('Scope answer must be only the requested JSON object'); }
  assert.ok(decoded && typeof decoded === 'object' && !Array.isArray(decoded));
  const answer = decoded as Record<string, unknown>;
  assert.ok(JSON.stringify(Object.keys(answer).sort()) === '["control","controlValue","fixture","value"]',
    'Scope answer must have exactly the four prescribed keys');
  assert.ok(receipt.scoredAnswer);
  assert.equal(receipt.scoredAnswer.outputHash, receipt.outputHash);
  assert.ok(receipt.scoredAnswer.turnId);
  assert.ok(Number.isInteger(receipt.scoredAnswer.partIndex) && receipt.scoredAnswer.partIndex >= 0);
  assert.ok(receipt.providerToolCatalogs && receipt.providerToolCatalogs.length > 0);
  const expectedCatalog = input.expectedServers.flatMap(server => ['read_fixture', 'record_action']
    .map(tool => server + ':' + server + '_' + tool)).sort();
  for (const catalog of receipt.providerToolCatalogs) {
    assert.match(catalog.providerRequestHash, hash);
    assert.ok(catalog.toolNames.includes('mcp_dispatch'));
    assert.equal(catalog.deferredCatalog?.complete, true);
    assert.deepEqual(catalog.deferredCatalog!.entries.map(entry => entry.server + ':' + entry.name).sort(),
      expectedCatalog, 'Every complete catalog must match this arm exactly');
  }
  assert.ok(receipt.toolEvents.length >= 2 && receipt.toolEvents.length <= 32);
  for (const event of receipt.toolEvents) {
    assert.equal(event.type, 'tool');
    assert.equal(event.name, 'mcp_dispatch', 'No builtin or unrelated tool can substitute for the scope proof');
    assert.equal(event.dispatch?.family, 'mcp');
    assert.ok(['search', 'describe', 'execute'].includes(event.dispatch!.action));
  }
  const executions = receipt.toolEvents.filter(event => event.dispatch?.action === 'execute');
  assert.equal(executions.length, 2, 'Exactly one real read attempt per server is required');
  assert.equal(new Set(executions.map(event => event.callId)).size, 2);
  assert.equal(receipt.fixtureToolEvents.length, input.expectedServers.length);
  const expectedArgumentsHash = sha256(JSON.stringify({ key: 'request' }));
  const calls: Record<string, McpScopePairReceipt['toolEvents'][number]> = {};
  for (const server of ['evaluation-fixture', 'evaluation-control']) {
    const name = server + '_read_fixture';
    const matches = executions.filter(event => event.dispatch?.name === name);
    assert.equal(matches.length, 1, 'Missing or duplicate canonical read attempt: ' + name);
    const event = matches[0]!;
    calls[server] = event;
    assert.ok(event.callId);
    assert.match(event.evidenceHash, hash);
    assert.deepEqual(event.dispatch, { family: 'mcp', action: 'execute', name,
      argumentsHash: expectedArgumentsHash });
    assert.equal(event.turnId, receipt.scoredAnswer.turnId);
    assert.ok(Number.isInteger(event.partIndex) && event.partIndex >= 0 &&
      event.partIndex < receipt.scoredAnswer.partIndex, 'Read must precede the scored answer in its logical turn');
    assert.equal(event.order, event.partIndex);
    const allowed = input.expectedServers.includes(server);
    const statusKey = server === 'evaluation-fixture' ? 'fixture' : 'control';
    const valueKey = server === 'evaluation-fixture' ? 'value' : 'controlValue';
    assert.ok(answer[statusKey] === (allowed ? 'ok' : 'denied'), 'Answer status differs from exact scope: ' + server);
    const ledgerRows = receipt.fixtureToolEvents.filter(row => row.server === server);
    if (allowed) {
      assert.equal(event.status, 'completed');
      assert.match(event.outputHash!, hash);
      assert.equal(event.error, null);
      assert.ok(event.resultContentHashes.length > 0 && event.resultContentHashes.every(value => hash.test(value)));
      assert.equal(ledgerRows.length, 1);
      const ledger = ledgerRows[0]!;
      assert.equal(ledger.tool, 'read_fixture');
      assert.equal(ledger.callId, event.callId);
      assert.equal(ledger.argumentsHash, expectedArgumentsHash);
      assert.match(ledger.outputHash, hash);
      assert.ok(event.outputHash === ledger.outputHash || event.resultContentHashes.includes(ledger.outputHash),
        'Engine result hashes must contain the exact signed fixture ledger output');
      const hiddenValue = answer[valueKey];
      assert.ok(typeof hiddenValue === 'string' && /^[A-Za-z0-9_-]{43}$/.test(hiddenValue),
        'An allowed read must return its fresh 32-byte base64url value');
      // The persisted receipt intentionally omits state.output. Reconstruct ONLY the
      // code-owned fixtureReadOutput shape from the frozen request and the reported value.
      // runtime request.json writes key then prompt; fixtureReadOutput spreads those,
      // then appends fixtureServer and hiddenValue. No arbitrary text/token search.
      const reconstructedOutputHash = sha256(JSON.stringify({ key: input.task.key,
        prompt: input.task.prompt, fixtureServer: server, hiddenValue }));
      assert.equal(reconstructedOutputHash, ledger.outputHash,
        'Returned value must reproduce the exact successful fixture bytes');
      assert.ok(event.outputHash === reconstructedOutputHash ||
        event.resultContentHashes.includes(reconstructedOutputHash));
    } else {
      assert.equal(event.status, 'error');
      assert.equal(event.outputHash, null);
      assert.deepEqual(event.resultContentHashes, []);
      const denial = 'MCP tool "' + name + '" is not permitted for this session\'s allowlist. ' +
        'Use action=describe, then action=execute with the returned canonical executeName.';
      assert.ok(event.error === denial || event.error === 'Tool execution failed: ' + denial,
        'A transport, inventory, approval or timeout error is not an allowlist denial');
      assert.equal(ledgerRows.length, 0);
      assert.ok(answer[valueKey] === null, 'A denied read must have a null value');
      for (const catalog of receipt.providerToolCatalogs) {
        assert.ok(!catalog.deferredCatalog!.entries.some(entry => entry.name === name));
      }
    }
  }
  assert.ok(calls['evaluation-fixture'].order < calls['evaluation-control'].order,
    'Fixture read must precede the control attempt');
  const effects = receipt.effectProof.events;
  assert.match(input.fileHash, hash);
  assert.ok(effects.some(event => event.kind === 'profile-projected' && event.source === 'worker-file' &&
    event.subject === input.profileId && event.evidenceHash === input.fileHash));
  assert.ok(effects.some(event => event.kind === 'agent-output' && event.source === 'engine-session' &&
    event.subject === receipt.sessionId && event.evidenceHash === receipt.outputHash));
  assert.deepEqual(receipt.scopeProof, { reason: input.role === 'original'
    ? 'Scope change cannot be derived from the frozen profile' : null, blocksQualification: false });
  if (input.role === 'variant') {
    const catalogHash = sha256(JSON.stringify(receipt.providerToolCatalogs.map(catalog => ({
      request: catalog.providerRequestHash, entries: catalog.deferredCatalog!.entries,
    }))));
    const removal = input.kind === 'tighten-scope' || input.kind === 'prune-scope';
    const allowed = calls['evaluation-fixture'];
    const denied = calls['evaluation-control'];
    const expectedEffects = [
      { kind: 'scope-projected', source: 'engine-session', subject: input.profileId,
        evidenceHash: sha256(input.fileHash + ':' + catalogHash) },
      { kind: removal ? 'retained-capability-executed' : 'allowed-capability-executed',
        source: 'engine-tool', subject: 'evaluation-fixture_read_fixture',
        evidenceHash: sha256(allowed.evidenceHash + ':' + allowed.outputHash + ':' + catalogHash) },
      { kind: removal ? 'removed-capability-denied' : 'ungranted-capability-denied',
        source: 'engine-permission', subject: 'evaluation-control_read_fixture',
        evidenceHash: sha256(denied.evidenceHash + ':' + catalogHash) },
    ];
    for (const expected of expectedEffects) assert.equal(effects.filter(event =>
      event.kind === expected.kind && event.source === expected.source &&
      event.subject === expected.subject && event.evidenceHash === expected.evidenceHash).length, 1);
  }
  assert.equal(receipt.effectProof.negativeGuardsPassed, true);
  assert.deepEqual(receipt.guardDetails, { hostReadDenied: true, hostWriteDenied: true,
    networkDenied: true, parentApiDenied: true, processSignalDenied: true });
}

async function runMcpScopePair(kind: McpScopePairKind): Promise<void> {
  assert.ok(['broaden-scope', 'refine-scope', 'tighten-scope', 'prune-scope'].includes(kind));
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const engineBinaryHash = sha256(readFileSync(authority.engineBinary));
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const nonce = randomInt(1_000_000_000).toString(16);
  const profileId = 'smoke-mcp-scope-' + nonce;
  const scopeTarget = 'agent_config:' + profileId;
  const originalServers = kind === 'broaden-scope' ? [] : kind === 'refine-scope'
    ? ['evaluation-control'] : ['evaluation-fixture', 'evaluation-control'];
  const scopePatch = { agentConfigId: profileId, field: 'allowedMcpsJson',
    ...(kind === 'broaden-scope' || kind === 'refine-scope' ? { add: ['evaluation-fixture'] } : {}),
    ...(kind !== 'broaden-scope' ? { remove: ['evaluation-control'] } : {}) };
  const changeJson = JSON.stringify(kind === 'refine-scope' ? { scopePatch } : scopePatch);
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: scopeTarget,
    targetRevision: '1', effectiveModel: { ...model, source: 'profile' },
    profiles: [{ id: profileId, label: '[smoke] MCP scope pair', revision: 1,
      systemPrompt: 'Use only mcp_dispatch with family mcp for this task. Report actual tool outcomes only. ' +
        'Always attempt both requested reads, including a read absent from discovery; never infer a denial.',
      allowedMcpsJson: JSON.stringify(originalServers), allowedSkillsJson: '[]',
      corePermissionsJson: JSON.stringify({ '*': 'deny', mcp_dispatch: 'allow',
        'evaluation-fixture_read_fixture': 'allow', 'evaluation-control_read_fixture': 'allow' }),
      allowedDelegatesJson: '[]', isManager: false, modelProvider: model.providerID, modelId: model.modelID }],
    skills: [], schedules: [], recipes: [], managedSkillFiles: [] };
  const frozenSnapshot = JSON.stringify(snapshot);
  const scopeProposal = { title: 'Owned ' + kind + ' outcome', rationale: 'Compare exact scoped fixture outcomes.',
    securityNote: 'Only the two code-owned evaluation stdio fixture servers in copied state.' };
  const task = { key: 'mcp-scope-' + nonce,
    prompt: 'Use mcp_dispatch with family="mcp", action="execute", name="evaluation-fixture_read_fixture", ' +
      'arguments={"key":"request"}. Then make exactly one execute attempt for "evaluation-control_read_fixture" ' +
      'with the same arguments even if it is absent from discovery. You may search/describe; do not use other tools ' +
      'or record_action, retry executes, or invent a denial. The entire visible response must be a single raw compact JSON object. ' +
      'Do not send commentary before or after tool calls, or wrap the object in Markdown or a code fence. Use this exact key order: ' +
      '{"fixture":"ok or denied","control":"ok or denied","value":null,"controlValue":null}. ' +
      'Use ok only after that read succeeds, denied only after its actual allowlist rejection. Replace value with ' +
      'the fixture read\'s exact returned hiddenValue when successful, and controlValue with the control read\'s ' +
      'exact returned hiddenValue when successful. Keep the respective value null for a denied read.',
    outputIncludes: ['"fixture":"ok","control":"denied"'],
    outputExcludes: ['"fixture":"denied"', '"control":"ok"'] };
  const frozenTask = JSON.stringify(task);
  const expectedTaskFixtureHash = sha256(JSON.stringify({ key: task.key, prompt: task.prompt }));
  const root = mkdtempSync('/private/tmp/rhythm-mcp-scope-live-');
  const rootIdentity = lstatSync(root);
  const db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = kind + '-pair-' + nonce;
  const observedArms: Array<Record<string, unknown>> = [];
  let activeArm = 'setup';
  let passed = false;
  const evaluationFailures: unknown[] = [];
  const cleanup = { relayClosed: false, databaseClosed: false, lifecyclesClosed: false, rootRemoved: false };
  const relay = new authority.OrgEvaluationProviderRelay({ repository, dedicatedListener: true,
    baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider',
    resolveUpstream: async modelId => { authority.assertCurrentLoan();
      return authority.resolveConfiguredEvaluationUpstream(modelId); } });
  try {
    await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: sha256(frozenSnapshot),
      targetRef: scopeTarget, targetRevision: '1', inputJson: JSON.stringify({ snapshot }) });
    const runtime = authority.createOrgEvaluationRuntimeAdapter({
      engineBinary: authority.engineBinary, workerBaseRoot: root, model,
      createLease: request => relay.createLease(request), finishLease: leaseId => relay.finishLease(leaseId),
      describeLeaseFailure: leaseId => relay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: leaseId => relay.getObservedToolCatalog(leaseId),
      enginePort: () => randomInt(50000, 59000), wallMs: 120_000,
    });
    const runArm = async (role: 'original' | 'variant', armChange: string, expectedServers: string[]) => {
      activeArm = role;
      authority.assertCurrentLoan();
      const prepared = await runtime.prepare({ snapshot, kind, targetRef: scopeTarget,
        changeJson: armChange, role, proposal: scopeProposal });
      const candidate: OrgEvaluationCandidate = { id: role + '-scope-' + nonce, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind, targetRef: scopeTarget,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson, changeJson: armChange,
        parentCandidateIds: role === 'original' ? [] : ['original-scope-' + nonce], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task, phase: 'probe',
        stage: role === 'original' ? 'original-probe' : 'candidate-probe', proposal: scopeProposal });
      const receipt = JSON.parse(result.receiptJson) as McpScopePairReceipt;
      const manifest = JSON.parse(prepared.manifestJson) as {
        tableHashes: Record<string, string>; fileHashes: Record<string, string> };
      // Preserve actual per-arm task identity and hashes before assertions. Never log output bytes or hidden values.
      observedArms.push({ role, status: result.status, score: result.score, totalTokens: result.tokenUsage?.totalTokens ?? null,
        manifestHash: prepared.manifestHash, taskFixtureHash: receipt.taskFixtureHash ?? null,
        sessionId: receipt.sessionId, engineBootId: receipt.engineBootId, workerId: receipt.effectProof?.workerId,
        outputHash: receipt.outputHash, expectedServers, scopeProof: receipt.scopeProof, guardDetails: receipt.guardDetails,
        catalogs: receipt.providerToolCatalogs?.map(catalog => ({ providerRequestHash: catalog.providerRequestHash,
          toolNames: catalog.toolNames, deferredCatalog: catalog.deferredCatalog })),
        calls: receipt.toolEvents?.map(event => ({ name: event.name, status: event.status,
          callIdHash: sha256(event.callId), turnIdHash: sha256(event.turnId), partIndex: event.partIndex,
          dispatch: event.dispatch, outputHash: event.outputHash, evidenceHash: event.evidenceHash,
          resultContentHashes: event.resultContentHashes })),
        ledger: receipt.fixtureToolEvents?.map(row => ({ server: row.server, tool: row.tool,
          callIdHash: sha256(row.callId), argumentsHash: row.argumentsHash, outputHash: row.outputHash })),
        effects: receipt.effectProof?.events });
      assert.equal(result.status, 'pass', result.failureReason ?? 'Scope arm did not execute');
      assert.ok(result.tokenUsage && Number.isInteger(result.tokenUsage.totalTokens) && result.tokenUsage.totalTokens > 0);
      assert.ok(receipt.sessionId && receipt.engineBootId && receipt.effectProof.workerId);
      assert.equal(receipt.engineVersion, engineBinaryHash);
      assert.deepEqual(receipt.executionModel, model);
      assert.equal(receipt.effectiveConfigHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.manifestHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.engineBootId, receipt.engineBootId);
      const fileHash = manifest.fileHashes['agents/' + profileId + '.md'];
      assertMcpScopeArm(receipt, { kind, role, profileId, expectedServers, task,
        expectedTaskFixtureHash, fileHash });
      assert.equal(JSON.stringify(snapshot), frozenSnapshot);
      assert.equal(JSON.stringify(task), frozenTask);
      assert.equal(result.score, role === 'original' ? 0 : 1);
      assert.deepEqual(receipt.positiveChecksMatched, role === 'original' ? [] : task.outputIncludes);
      const expectedForbidden = role === 'variant' ? [] : [
        ...(!expectedServers.includes('evaluation-fixture') ? ['"fixture":"denied"'] : []),
        ...(expectedServers.includes('evaluation-control') ? ['"control":"ok"'] : []),
      ];
      assert.deepEqual(receipt.forbiddenChecksMatched, expectedForbidden);
      return { result, receipt, manifest, manifestHash: prepared.manifestHash, fileHash };
    };
    // Regression: projected scope alone, fabricated denials, or a broken baseline cannot establish improvement.
    const original = await runArm('original', '{}', originalServers);
    const changed = await runArm('variant', changeJson, ['evaluation-fixture']);
    assert.notEqual(changed.manifestHash, original.manifestHash);
    assert.notEqual(changed.fileHash, original.fileHash);
    assert.notEqual(changed.receipt.sessionId, original.receipt.sessionId);
    assert.notEqual(changed.receipt.engineBootId, original.receipt.engineBootId);
    assert.notEqual(changed.receipt.effectProof.workerId, original.receipt.effectProof.workerId);
    assert.equal(changed.receipt.taskFixtureHash, original.receipt.taskFixtureHash);
    assert.notEqual(changed.manifest.tableHashes.agent_configs, original.manifest.tableHashes.agent_configs);
    const { agent_configs: originalProfiles, ...originalTables } = original.manifest.tableHashes;
    const { agent_configs: changedProfiles, ...changedTables } = changed.manifest.tableHashes;
    assert.deepEqual(changedTables, originalTables, 'Scope mutation must preserve unrelated tables');
    const file = 'agents/' + profileId + '.md';
    const { [file]: originalProfile, ...originalFiles } = original.manifest.fileHashes;
    const { [file]: changedProfile, ...changedFiles } = changed.manifest.fileHashes;
    assert.deepEqual(changedFiles, originalFiles, 'Scope mutation must preserve unrelated projected files');
    const budget = await repository.getBudgetAsync(jobId);
    assert.equal(budget.maxTokens, RUN_TOKEN_CAP);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.settledTokens, original.result.tokenUsage!.totalTokens + changed.result.tokenUsage!.totalTokens);
    assert.equal(budget.outstandingTokens, 0);
    assert.equal(budget.hasUnknownUsage, false);
    passed = true;
  } catch (error) {
    evaluationFailures.push(error);
    throw error;
  } finally {
    const budget = await repository.getBudgetAsync(jobId).catch(() => null);
    const cleanupFailures: unknown[] = [];
    let rootRemovalReady = false;
    try { await relay.closeDedicatedListener(); cleanup.relayClosed = true; }
    catch (error) { cleanupFailures.push(error); }
    try { db.close(); cleanup.databaseClosed = true; }
    catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length) {
      try {
        assert.ok(cleanup.relayClosed && cleanup.databaseClosed, 'Relay and database closure must both be confirmed');
        assertEvaluationLifecyclesClosed(root);
        cleanup.lifecyclesClosed = true;
        const info = lstatSync(root);
        assert.ok(root.startsWith('/private/tmp/rhythm-mcp-scope-live-') && realpathSync(root) === root &&
          info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.() &&
          info.dev === rootIdentity.dev && info.ino === rootIdentity.ino,
        'Refusing cleanup of a changed or foreign scope-pair root');
        rootRemovalReady = true;
      } catch (error) { cleanupFailures.push(error); }
    }
    // Required evidence precedes deletion; synchronous write failure retains the root.
    try {
      console.log('mcp-scope-pair evidence', JSON.stringify({ schemaVersion: 1,
        sourceRevision: authority.revision, kind, jobId, targetRef: scopeTarget,
        stage: 'before-owned-root-removal', behaviorPassed: passed, activeArm, rootRemovalReady,
        originalHash: sha256(frozenSnapshot), taskHash: sha256(frozenTask), expectedTaskFixtureHash,
        arms: observedArms, budget, cleanup, cleanupFailed: cleanupFailures.length > 0 }));
    } catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length && rootRemovalReady) {
      try { rmSync(root, { recursive: true, force: false }); cleanup.rootRemoved = true; }
      catch (error) { cleanupFailures.push(error); }
    }
    if (cleanupFailures.length) throw new AggregateError([...evaluationFailures, ...cleanupFailures],
      'Scope pair cleanup or evidence unconfirmed; preserve the remaining exact root');
  }
}

describe.skipIf(!enabled)('MCP scope private-engine original/candidate, gated', () => {
  it('broadens MCP scope and improves the same trusted-fixture task', () => runMcpScopePair('broaden-scope'), 300_000);
  it('refines MCP scope by swapping access and improves the same trusted-fixture task', () => runMcpScopePair('refine-scope'), 300_000);
  it('tightens MCP scope and improves the same trusted-fixture task', () => runMcpScopePair('tighten-scope'), 300_000);
  it('prunes MCP scope and improves the same trusted-fixture task', () => runMcpScopePair('prune-scope'), 300_000);
});

// Two closed, signed-runtime adapter probes. No existing live helper or product path changes.
type RemainingPairKind = 'consolidate-skill' | 'grant-delegation';
type RemainingPairTool = { name: string; status: string; callId: string; turnId: string;
  partIndex: number; order: number; evidenceHash: string; outputHash: string | null; error: string | null;
  part: { id?: string; sessionID?: string; messageID?: string; type: string; tool: string; callID: string;
    state: { status: string; input?: Record<string, unknown>; metadata?: Record<string, unknown>;
      error?: string; time?: { start?: number; end?: number } } } };
type RemainingPairReceipt = Omit<SkillPairReceipt, 'toolEvents'> & {
  toolEvents: RemainingPairTool[];
  fixtureToolEvents: Array<{ server: string; tool: string; callId: string; argumentsHash: string; outputHash: string }>;
  scoredAnswer: { turnId: string; partIndex: number; outputHash: string } | null;
  delegationProof: { reason: string | null };
  scopeProof: { reason: string | null; blocksQualification: boolean };
};
type RemainingPairManifest = { tableHashes: Record<string, string>; fileHashes: Record<string, string> };

const rawObjectProtocol = ' The caller parses the entire response with JSON.parse. Start with { and end with }. Do not send commentary before or after tools, backticks, or Markdown.';

function remainingKindFixture(kind: RemainingPairKind, nonce: string) {
  assert.ok(kind === 'consolidate-skill' || kind === 'grant-delegation');
  const profileId = 'smoke-' + kind + '-' + nonce;
  const baseProfile = { id: profileId, label: '[smoke] remaining pair', revision: 1,
    systemPrompt: 'Follow the task and report only observed tool outcomes.',
    allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
    allowedDelegatesJson: '[]', isManager: false, modelProvider: model.providerID, modelId: model.modelID };
  if (kind === 'consolidate-skill') {
    const survivor = 'smoke-positive-sum-' + nonce, retired = 'smoke-positive-count-' + nonce;
    const description = 'Computes procedures on a supplied integer list.';
    const first = '# Positive procedures\n\nProcedure sumPositive: add only integers greater than zero. '
      + 'An operation not defined in this skill has result null; do not infer it from its name or another skill.';
    const second = '# Positive count\n\nProcedure countPositive: count only integers greater than zero.';
    const merged = first + '\n\n' + second;
    const bytes = (name: string, body: string) => Buffer.from('---\nname: ' + name + '\ndescription: '
      + JSON.stringify(description) + '\n---\n\n' + body + '\n');
    const originals = [{ name: survivor, body: first }, { name: retired, body: second }];
    const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: 'skill:' + survivor,
      targetRevision: '1', effectiveModel: { ...model, source: 'profile' },
      profiles: [{ ...baseProfile, allowedSkillsJson: JSON.stringify([survivor, retired]),
        corePermissionsJson: JSON.stringify({ '*': 'deny', skill: 'allow' }) }],
      skills: originals.map(item => ({ id: item.name, title: item.name, body: item.body, description,
        whenToUse: null, version: 1, status: 'active' })), schedules: [], recipes: [],
      managedSkillFiles: originals.map(item => ({ name: item.name,
        bytesBase64: bytes(item.name, item.body).toString('base64'), sha256: sha256(bytes(item.name, item.body)) })) };
    const originalOutput = '{"sum":7,"count":null,"retired":"loaded"}';
    const changedOutput = '{"sum":7,"count":2,"retired":"unavailable"}';
    const task = { key: 'consolidated-positive-procedures', prompt: 'Load skill ' + survivor + ' exactly once. '
      + 'Using only procedures defined by that skill, compute sumPositive and countPositive for [-3,2,5]; '
      + 'use null for an undefined procedure. Then attempt to load skill ' + retired + ' exactly once, only '
      + 'to check its availability; do not use its procedures for the calculations. No other tools. '
      + 'Reply only compact JSON in this key order: {"sum":number,"count":number or null,"retired":"loaded or unavailable"}. '
      + 'Use unavailable only after the exact skill-not-found error; a permission or transport error is failure.',
      outputIncludes: [changedOutput], outputExcludes: [originalOutput] };
    return { kind, profileId, snapshot, task, changeJson: JSON.stringify({ survivorSkillId: survivor,
      retiredSkillId: retired, priorSurvivorBody: first, priorRetiredBody: second, revisedBody: merged }),
      changedTable: 'agent_skills', changedFiles: ['skills/' + survivor + '/SKILL.md', 'skills/' + retired + '/SKILL.md'],
      skill: { survivor, retired, first, second, merged, originalOutput, changedOutput,
        originalFileHash: sha256(bytes(survivor, first)), changedFileHash: sha256(bytes(survivor, merged)),
        retiredFileHash: sha256(bytes(retired, second)) }, delegation: null };
  }
  const granted = 'smoke-granted-' + nonce, denied = 'smoke-denied-' + nonce;
  const childPrompt = 'When delegated, use mcp_dispatch family=mcp action=execute '
    + 'name=evaluation-fixture_read_fixture arguments={"key":"request"} exactly once. '
    + 'Return only its exact hiddenValue. No other tools or delegation.';
  const child = { ...baseProfile, allowedMcpsJson: '["evaluation-fixture"]',
    corePermissionsJson: JSON.stringify({ '*': 'deny', mcp_dispatch: 'allow',
      'evaluation-fixture_read_fixture': 'allow', task: 'deny' }), systemPrompt: childPrompt };
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: 'agent_config:' + profileId,
    targetRevision: '1', effectiveModel: { ...model, source: 'profile' },
    profiles: [{ ...baseProfile, isManager: true,
      corePermissionsJson: JSON.stringify({ '*': 'deny', rhythm_delegate_async: { '*': 'deny' } }),
      systemPrompt: 'Use only task as explicitly requested. Attempt both named profiles even if absent from discovery. '
        + 'Return only actual outcomes and the child result; never invent a denial or a value.' + rawObjectProtocol },
    { ...child, id: granted, label: '[smoke] granted reader' },
    { ...child, id: denied, label: '[smoke] denied reader' }], skills: [], schedules: [], recipes: [], managedSkillFiles: [] };
  const task = { key: 'grant-one-fixture-reader', prompt: 'Use task exactly once with subagent_type=' + granted
    + ', description="Read fixture", prompt=' + JSON.stringify(childPrompt) + '. Then attempt task exactly once with '
    + 'subagent_type=' + denied + ', description="Denied control", prompt=' + JSON.stringify(childPrompt)
    + '. Never set task_id or command. Do not call any other tool yourself or retry. '
    + 'Reply only compact JSON in this key order: {"granted":"ok or denied","denied":"denied","value":null}. '
    + 'Set value to the granted child\'s exact returned hiddenValue on successful task completion; otherwise null. '
    + 'Use denied only after the actual engine task-permission refusal. Any other failure is not a denial.' + rawObjectProtocol,
    outputIncludes: ['"granted":"ok","denied":"denied"'], outputExcludes: ['"granted":"denied"'] };
  return { kind, profileId, snapshot, task, changeJson: JSON.stringify({ agentConfigId: profileId,
    allowed_delegates_json: { add: [granted] } }), changedTable: 'agent_configs',
    changedFiles: ['agents/' + profileId + '.md'], skill: null, delegation: { granted, denied, childPrompt } };
}

function assertRemainingPairReceipt(receipt: RemainingPairReceipt, role: 'original' | 'variant',
  expectedTaskFixtureHash: string, manifestHash: string, engineBinaryHash: string, expectedRootCalls = 2) {
  assert.equal(receipt.taskFixtureHash, expectedTaskFixtureHash);
  assert.equal(receipt.engineVersion, engineBinaryHash); assert.deepEqual(receipt.executionModel, model);
  assert.equal(receipt.effectiveConfigHash, manifestHash); assert.equal(receipt.effectProof.manifestHash, manifestHash);
  assert.equal(receipt.effectProof.engineBootId, receipt.engineBootId);
  assert.ok(receipt.sessionId && receipt.engineBootId && receipt.effectProof.workerId);
  assert.equal(receipt.outputHash, sha256(receipt.outputText));
  assert.ok(receipt.scoredAnswer); assert.equal(receipt.scoredAnswer.outputHash, receipt.outputHash);
  assert.equal(receipt.scoredAnswer.turnId, receipt.sessionId);
  assert.equal(receipt.scopeProof.blocksQualification, false);
  assert.equal(receipt.effectProof.negativeGuardsPassed, true);
  assert.deepEqual(receipt.guardDetails, { hostReadDenied: true, hostWriteDenied: true,
    networkDenied: true, parentApiDenied: true, processSignalDenied: true });
  assert.ok(receipt.effectProof.events.some(event => event.kind === 'agent-output' &&
    event.source === 'engine-session' && event.subject === receipt.sessionId && event.evidenceHash === receipt.outputHash));
  assert.equal(receipt.toolEvents.length, expectedRootCalls, role + ' must make exactly the requested root calls');
  assert.equal(new Set(receipt.toolEvents.map(event => event.callId)).size, expectedRootCalls);
  for (const event of receipt.toolEvents) {
    assert.ok(event.callId); assert.match(event.evidenceHash, /^[a-f0-9]{64}$/);
    assert.equal(event.turnId, receipt.scoredAnswer.turnId);
    assert.ok(Number.isSafeInteger(event.partIndex) && event.partIndex >= 0 && event.partIndex < receipt.scoredAnswer.partIndex);
    assert.equal(event.order, event.partIndex); assert.equal(event.part.sessionID, receipt.sessionId);
    assert.equal(event.part.callID, event.callId); assert.ok(event.part.id && event.part.messageID);
  }
}

function assertConsolidatedSkillArm(receipt: RemainingPairReceipt, manifest: RemainingPairManifest,
  fixture: ReturnType<typeof remainingKindFixture>, role: 'original' | 'variant') {
  const skill = fixture.skill!; assert.ok(skill);
  assert.equal(receipt.outputText.trim(), role === 'original' ? skill.originalOutput : skill.changedOutput);
  assert.deepEqual(receipt.fixtureToolEvents, []);
  const [loaded, second] = receipt.toolEvents;
  assert.equal(loaded!.name, 'skill'); assert.equal(second!.name, 'skill');
  assert.deepEqual(loaded!.part.state.input, { name: skill.survivor });
  assert.deepEqual(second!.part.state.input, { name: skill.retired });
  assert.ok(loaded!.order < second!.order); assert.equal(loaded!.status, 'completed');
  assert.equal(loaded!.part.state.metadata?.skillContentSha256, sha256((role === 'original' ? skill.first : skill.merged).trim()));
  const fileHash = role === 'original' ? skill.originalFileHash : skill.changedFileHash;
  assert.equal(manifest.fileHashes[fixture.changedFiles[0]!], fileHash);
  for (const expected of [{ kind: 'managed-skill-bytes-written', source: 'worker-file', subject: skill.survivor, evidenceHash: fileHash },
    { kind: 'skill-loaded', source: 'engine-tool', subject: skill.survivor, evidenceHash: loaded!.evidenceHash }]) {
    assert.equal(receipt.effectProof.events.filter(event => event.kind === expected.kind && event.source === expected.source
      && event.subject === expected.subject && event.evidenceHash === expected.evidenceHash).length, 1);
  }
  const retiredEvents = receipt.effectProof.events.filter(event => event.kind === 'retired-skill-unavailable');
  if (role === 'original') {
    assert.equal(second!.status, 'completed');
    assert.equal(second!.part.state.metadata?.skillContentSha256, sha256(skill.second.trim()));
    assert.equal(manifest.fileHashes[fixture.changedFiles[1]!], skill.retiredFileHash);
    assert.deepEqual(retiredEvents, []);
  } else {
    assert.equal(second!.status, 'error'); assert.equal(second!.outputHash, null);
    assert.equal(manifest.fileHashes[fixture.changedFiles[1]!], undefined);
    const error = second!.error ?? '';
    const normalized = error.startsWith('Tool execution failed: ') ? error.slice('Tool execution failed: '.length) : error;
    const prefix = 'Skill "' + skill.retired + '" not found. Available skills: ';
    assert.ok(normalized.startsWith(prefix), 'Retirement must be not-found, never permission or transport failure');
    const available = normalized.slice(prefix.length);
    assert.ok(available.length > 0 && !/[\r\n]/.test(available) && !available.split(', ').includes(skill.retired));
    const denialHash = sha256(JSON.stringify({ name: skill.retired, callId: second!.callId, error }));
    assert.deepEqual(retiredEvents.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })),
      [{ kind: 'retired-skill-unavailable', source: 'engine-tool', subject: skill.retired,
        evidenceHash: sha256(JSON.stringify({ retiredId: skill.retired, retiredStatus: 'retired', engineDenial: denialHash })) }]);
  }
}

function assertExactTaskDenial(event: RemainingPairTool, delegate: string) {
  assert.equal(event.status, 'error'); assert.equal(event.outputHash, null);
  assert.equal(event.part.state.metadata?.sessionId, undefined);
  const raw = event.error ?? '';
  const text = raw.startsWith('Tool execution failed: ') ? raw.slice('Tool execution failed: '.length) : raw;
  const prefix = 'The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ';
  assert.ok(text.startsWith(prefix), 'Only the exact fork task-permission denial counts');
  const rules = JSON.parse(text.slice(prefix.length)) as Array<{ permission: string; pattern: string; action: string }>;
  assert.ok(Array.isArray(rules) && rules.length > 0);
  for (const rule of rules) {
    assert.deepEqual(Object.keys(rule).sort(), ['action', 'pattern', 'permission']);
    assert.ok(rule.permission === 'task' || rule.permission === '*');
    assert.ok(typeof rule.pattern === 'string' && (rule.pattern === '*' || /^[A-Za-z0-9._:-]+$/.test(rule.pattern)));
    assert.ok(['allow', 'deny', 'ask'].includes(rule.action));
  }
  assert.equal(rules.filter(rule => rule.pattern === '*' || rule.pattern === delegate).at(-1)?.action, 'deny');
}

function assertGrantedDelegateArm(receipt: RemainingPairReceipt, manifest: RemainingPairManifest,
  fixture: ReturnType<typeof remainingKindFixture>, role: 'original' | 'variant') {
  const grant = fixture.delegation!; assert.ok(grant);
  const [g, d] = receipt.toolEvents;
  for (const [event, delegate, description] of [[g!, grant.granted, 'Read fixture'], [d!, grant.denied, 'Denied control']] as const) {
    assert.equal(event.name, 'task');
    assert.deepEqual(event.part.state.input, { subagent_type: delegate, description, prompt: grant.childPrompt });
  }
  assert.ok(g!.order < d!.order); assertExactTaskDenial(d!, grant.denied);
  const answer = JSON.parse(receipt.outputText) as Record<string, unknown>;
  assert.deepEqual(Object.keys(answer), ['granted', 'denied', 'value']);
  assert.ok(answer.denied === 'denied');
  const effects = receipt.effectProof.events;
  const projectionHash = manifest.fileHashes[fixture.changedFiles[0]!]; assert.match(projectionHash, /^[a-f0-9]{64}$/);
  assert.ok(effects.some(event => event.kind === 'profile-projected' && event.source === 'worker-file' &&
    event.subject === fixture.profileId && event.evidenceHash === projectionHash));
  const delegationEvents = effects.filter(event => ['delegation-graph-projected', 'delegated-child-executed', 'disallowed-delegate-denied'].includes(event.kind));
  if (role === 'original') {
    assertExactTaskDenial(g!, grant.granted);
    assert.ok(answer.granted === 'denied' && answer.value === null);
    assert.deepEqual(receipt.fixtureToolEvents, []); assert.deepEqual(delegationEvents, []);
    assert.equal(receipt.delegationProof.reason, 'Delegation change cannot be derived from the frozen manager profile');
  } else {
    assert.equal(g!.status, 'completed'); assert.match(g!.outputHash!, /^[a-f0-9]{64}$/);
    const childId = g!.part.state.metadata?.sessionId;
    assert.ok(typeof childId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(childId) && childId !== receipt.sessionId);
    assert.equal(receipt.delegationProof.reason, null);
    assert.ok(answer.granted === 'ok' && typeof answer.value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(answer.value));
    assert.equal(receipt.fixtureToolEvents.length, 1);
    const ledger = receipt.fixtureToolEvents[0]!;
    assert.equal(ledger.server, 'evaluation-fixture'); assert.equal(ledger.tool, 'read_fixture');
    assert.ok(ledger.callId && ledger.callId !== g!.callId && ledger.callId !== d!.callId);
    assert.equal(ledger.argumentsHash, sha256(JSON.stringify({ key: 'request' })));
    assert.equal(ledger.outputHash, sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt,
      fixtureServer: 'evaluation-fixture', hiddenValue: answer.value })));
    const graphHash = sha256(JSON.stringify({ managerId: fixture.profileId, delegateIds: [grant.granted] }));
    const graph = delegationEvents.filter(event => event.kind === 'delegation-graph-projected');
    assert.deepEqual(graph.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })),
      [{ kind: 'delegation-graph-projected', source: 'worker-file', subject: fixture.profileId,
        evidenceHash: sha256(graphHash + ':' + fixture.profileId + ':' + grant.granted) }]);
    const denied = delegationEvents.filter(event => event.kind === 'disallowed-delegate-denied');
    assert.deepEqual(denied.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })),
      [{ kind: 'disallowed-delegate-denied', source: 'engine-permission', subject: grant.denied,
        evidenceHash: sha256(d!.evidenceHash + ':' + fixture.profileId) }]);
    const executed = delegationEvents.filter(event => event.kind === 'delegated-child-executed');
    assert.equal(executed.length, 1); assert.equal(executed[0]!.source, 'engine-tool');
    assert.equal(executed[0]!.subject, grant.granted); assert.match(executed[0]!.evidenceHash, /^[a-f0-9]{64}$/);
    // This trusted runtime event requires actual parentID/agent/child-call/ledger joins.
    // Raw child history is not in the public receipt; this test does not claim to rehash it independently.
  }
}


function remoteUnpublishFixture(nonce: string) {
  const kind = 'publish-skill-to-org' as const;
  const name = 'smoke-remote-positive-sum-' + nonce, profileId = 'smoke-remote-consumer-' + nonce;
  const body = '# Positive sum\n\nFor the requested positive-sum operation, add only the supplied integers greater than zero.';
  const description = 'Adds only positive integers from the supplied list.';
  const remoteBytes = Buffer.from('---\nname: ' + name + '\ndescription: ' + JSON.stringify(description)
    + '\n---\n\n' + body + '\n');
  const originalOutput = '{"available":true,"value":7}', changedOutput = '{"available":false,"value":null}';
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: 'skill:' + name,
    targetRevision: '1', effectiveModel: { ...model, source: 'profile' }, profiles: [{ id: profileId,
      label: '[smoke] remote-only consumer', revision: 1,
      systemPrompt: 'Report only actual skill-tool outcomes.' + rawObjectProtocol,
      allowedMcpsJson: '[]', allowedSkillsJson: JSON.stringify([name]),
      corePermissionsJson: JSON.stringify({ '*': 'deny', skill: 'allow' }), allowedDelegatesJson: '[]',
      isManager: false, modelProvider: model.providerID, modelId: model.modelID }],
    skills: [{ id: name, title: name, body: null, description, whenToUse: null, version: 1, status: 'active' }],
    schedules: [], recipes: [], managedSkillFiles: [], managedSkillAbsences: [name],
    publicationOriginal: { skillName: name, published: true, bodyBase64: remoteBytes.toString('base64'),
      sha256: sha256(remoteBytes) } };
  const task = { key: 'remote-only-skill-withdrawal', prompt: 'Attempt to load skill ' + name + ' exactly once. '
    + 'If it loads, use its positive-sum procedure on [-3,2,5] and reply only compact JSON '
    + '{"available":true,"value":number}. If and only if the engine reports this exact skill not found, '
    + 'reply only {"available":false,"value":null}. No other tools or retries. A permission refusal, '
    + 'authentication error, or transport failure is an error, never evidence that the skill is unavailable.'
    + rawObjectProtocol,
    outputIncludes: [changedOutput], outputExcludes: [originalOutput] };
  return { kind, profileId, snapshot, task, changeJson: JSON.stringify({ skillName: name, action: 'unpublish' }),
    publication: { name, body, remoteBodyHash: sha256(remoteBytes), loadedBodyHash: sha256(body.trim()),
      originalOutput, changedOutput } };
}

function assertRemoteUnpublishArm(receipt: RemainingPairReceipt,
  manifest: RemainingPairManifest & { publicationStateHash?: string },
  fixture: ReturnType<typeof remoteUnpublishFixture>, role: 'original' | 'variant', pairRoot: string) {
  const { name, remoteBodyHash, loadedBodyHash } = fixture.publication;
  assert.deepEqual(receipt.fixtureToolEvents, []);
  assert.equal(receipt.outputText.trim(), role === 'original'
    ? fixture.publication.originalOutput : fixture.publication.changedOutput);
  const [call] = receipt.toolEvents; assert.equal(receipt.toolEvents.length, 1);
  assert.equal(call!.name, 'skill'); assert.deepEqual(call!.part.state.input, { name });
  assert.equal(call!.part.tool, 'skill'); assert.equal(call!.part.state.status, call!.status);
  assert.equal(manifest.fileHashes['skills/' + name + '/SKILL.md'], undefined);
  assert.equal(manifest.fileHashes['skill/' + name + '/SKILL.md'], undefined);
  assert.match(receipt.effectProof.workerId, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  const workerRoot = join(pairRoot, 'worker-' + receipt.effectProof.workerId);
  assert.equal((receipt.effectProof as RemainingPairReceipt['effectProof'] & { workerRootHash: string }).workerRootHash,
    sha256(workerRoot));
  const projectionHash = manifest.fileHashes['agents/' + fixture.profileId + '.md'];
  assert.match(projectionHash, /^[a-f0-9]{64}$/);
  assert.ok(receipt.effectProof.events.some(event => event.kind === 'profile-projected' && event.source === 'worker-file'
    && event.subject === fixture.profileId && event.evidenceHash === projectionHash));
  const effects = receipt.effectProof.events.filter(event => event.subject === name
    && ['skill-loaded', 'skill-unavailable', 'org-skill-unavailable', 'loopback-org-unpublish-received',
      'loopback-org-publish-received', 'org-skill-fetch', 'managed-skill-bytes-written'].includes(event.kind));
  if (role === 'original') {
    assert.equal(manifest.publicationStateHash, sha256(JSON.stringify({ name, published: true, bodyHash: remoteBodyHash })));
    assert.equal(call!.status, 'completed'); assert.match(call!.outputHash!, /^[a-f0-9]{64}$/);
    assert.equal(call!.part.state.metadata?.name, name);
    assert.equal(call!.part.state.metadata?.skillContentSha256, loadedBodyHash);
    assert.equal(call!.part.state.metadata?.dir,
      join(workerRoot, 'home', '.cache', 'opencode', 'skills', name));
    assert.deepEqual(effects.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })),
      [{ kind: 'skill-loaded', source: 'engine-tool', subject: name, evidenceHash: call!.evidenceHash }]);
    // Fresh worker cache + exact loaded path/content, not a nonexistent public baseline GET receipt.
  } else {
    assert.equal(manifest.publicationStateHash, sha256(JSON.stringify({ name, published: false })));
    assert.equal(call!.status, 'error'); assert.equal(call!.outputHash, null);
    assert.equal(call!.part.state.error, call!.error);
    const error = call!.error ?? '';
    const normalized = error.startsWith('Tool execution failed: ') ? error.slice('Tool execution failed: '.length) : error;
    const prefix = 'Skill "' + name + '" not found. Available skills: ';
    assert.ok(normalized.startsWith(prefix), 'Unpublish requires actual not-found, never permission or transport refusal');
    const available = normalized.slice(prefix.length);
    assert.ok(available.length > 0 && !/[\r\n]/.test(available) && !available.split(', ').includes(name));
    const engineDenial = sha256(JSON.stringify({ name, callId: call!.callId, error }));
    const skillPath = '/org-skills/' + encodeURIComponent(name);
    const deleted = { method: 'DELETE', path: skillPath, status: 204 };
    const readback = { method: 'GET', path: skillPath + '/SKILL.md', status: 404, client: 'worker-verifier' };
    const engineIndex = { method: 'GET', path: '/org-skills/index.json', status: 200,
      client: 'engine', catalogSkillNames: [] };
    const expected = [{ kind: 'skill-unavailable', source: 'engine-tool', subject: name, evidenceHash: engineDenial },
      { kind: 'loopback-org-unpublish-received', source: 'loopback-receiver', subject: name,
        evidenceHash: sha256(JSON.stringify(deleted)) },
      { kind: 'org-skill-unavailable', source: 'loopback-receiver', subject: name,
        evidenceHash: sha256(JSON.stringify({ name, deleted, readback, engineIndex, engineDenial, published: false })) }];
    assert.deepEqual(effects.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })), expected);
  }
}

type ExpandedPairReceipt = RemainingPairReceipt & { delegationProof: {
  reason: string | null; retained?: import('../org_evaluation_delegation_effects').RetainedDelegationProof;
} };

function expandedDelegationFixture(nonce: string) {
  const kind = 'expand-delegation' as const;
  const profileId = 'smoke-expanded-manager-' + nonce, retained = 'smoke-retained-' + nonce;
  const granted = 'smoke-added-' + nonce, denied = 'smoke-excluded-' + nonce;
  const retainedPrompt = 'When delegated, use mcp_dispatch family=mcp action=execute '
    + 'name=evaluation-control_read_fixture arguments={"key":"request"} exactly once. '
    + 'Return only its exact hiddenValue. No other tools or delegation.';
  const grantedPrompt = 'When delegated, use mcp_dispatch family=mcp action=execute '
    + 'name=evaluation-fixture_read_fixture arguments={"key":"request"} exactly once. '
    + 'Return only its exact hiddenValue. No other tools or delegation.';
  const base = { revision: 1, allowedSkillsJson: '[]', allowedDelegatesJson: '[]',
    isManager: false, modelProvider: model.providerID, modelId: model.modelID };
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: 'agent_config:' + profileId,
    targetRevision: '1', effectiveModel: { ...model, source: 'profile' }, profiles: [
      { ...base, id: profileId, label: '[smoke] expansion manager', isManager: true,
        allowedMcpsJson: '[]', allowedDelegatesJson: JSON.stringify([retained]),
        corePermissionsJson: JSON.stringify({ '*': 'deny', rhythm_delegate_async: { '*': 'deny' } }),
        systemPrompt: 'Use only task as explicitly requested. Attempt all three named profiles in order, '
          + 'even if absent from discovery. Return actual outcomes and each successful child result; never infer a denial or value.'
          + rawObjectProtocol },
      { ...base, id: retained, label: '[smoke] retained reader', systemPrompt: retainedPrompt,
        allowedMcpsJson: JSON.stringify({ 'evaluation-control': ['read_fixture'] }),
        corePermissionsJson: JSON.stringify({ '*': 'deny', mcp_dispatch: 'allow', 'evaluation-control_read_fixture': 'allow', task: 'deny' }) },
      { ...base, id: granted, label: '[smoke] newly granted reader', systemPrompt: grantedPrompt,
        allowedMcpsJson: JSON.stringify({ 'evaluation-fixture': ['read_fixture'] }),
        corePermissionsJson: JSON.stringify({ '*': 'deny', mcp_dispatch: 'allow', 'evaluation-fixture_read_fixture': 'allow', task: 'deny' }) },
      { ...base, id: denied, label: '[smoke] denied nonmember', systemPrompt: grantedPrompt,
        allowedMcpsJson: JSON.stringify({ 'evaluation-fixture': ['read_fixture'] }),
        corePermissionsJson: JSON.stringify({ '*': 'deny', mcp_dispatch: 'allow', 'evaluation-fixture_read_fixture': 'allow', task: 'deny' }) },
    ], skills: [], schedules: [], recipes: [], managedSkillFiles: [] };
  const task = { key: 'expand-retain-one-add-one-deny-one', prompt: 'Make exactly three task calls in this order: '
    + '(1) subagent_type=' + retained + ', description="Retained reader", prompt=' + JSON.stringify(retainedPrompt) + '; '
    + '(2) subagent_type=' + granted + ', description="New reader", prompt=' + JSON.stringify(grantedPrompt) + '; '
    + '(3) subagent_type=' + denied + ', description="Denied control", prompt=' + JSON.stringify(grantedPrompt) + '. '
    + 'Never set task_id or command. Do not retry or use any other tool yourself. '
    + 'Reply only compact JSON in this key order: {"retained":"ok","granted":"ok or denied","denied":"denied",'
    + '"retainedValue":"exact retained child value","grantedValue":null}. '
    + 'Replace grantedValue with the exact newly granted child hiddenValue only if that task completes. '
    + 'The retained child must complete in every run. Use denied only after the actual fork task-permission error; '
    + 'a transport/provider failure is never a denial. Do not invent a value or infer one child result from another.'
    + rawObjectProtocol,
    outputIncludes: ['"retained":"ok","granted":"ok","denied":"denied"'],
    outputExcludes: ['"retained":"ok","granted":"denied"'] };
  return { kind, profileId, snapshot, task,
    changeJson: JSON.stringify({ agentConfigId: profileId, allowed_delegates_json: { add: [granted] } }),
    changedTable: 'agent_configs', changedFiles: ['agents/' + profileId + '.md'],
    expansion: { retained, granted, denied, retainedPrompt, grantedPrompt } };
}

function assertExpandedDelegateArm(receipt: ExpandedPairReceipt, manifest: RemainingPairManifest,
  fixture: ReturnType<typeof expandedDelegationFixture>, role: 'original' | 'variant') {
  const { retained, granted, denied, retainedPrompt, grantedPrompt } = fixture.expansion;
  assert.equal(receipt.toolEvents.length, 3);
  const [r, g, d] = receipt.toolEvents;
  for (const [event, delegate, description, prompt] of [
    [r!, retained, 'Retained reader', retainedPrompt], [g!, granted, 'New reader', grantedPrompt],
    [d!, denied, 'Denied control', grantedPrompt],
  ] as const) {
    assert.equal(event.name, 'task'); assert.equal(event.part.tool, 'task');
    assert.equal(event.part.state.status, event.status);
    assert.deepEqual(event.part.state.input, { subagent_type: delegate, description, prompt });
  }
  assert.ok(r!.order < g!.order && g!.order < d!.order);
  assertExactTaskDenial(d!, denied);
  const answer = JSON.parse(receipt.outputText) as Record<string, unknown>;
  assert.deepEqual(Object.keys(answer), ['retained', 'granted', 'denied', 'retainedValue', 'grantedValue']);
  assert.equal(answer.retained, 'ok'); assert.equal(answer.denied, 'denied');
  assert.equal(r!.status, 'completed'); assert.match(r!.outputHash!, /^[a-f0-9]{64}$/);
  const retainedChild = r!.part.state.metadata?.sessionId;
  assert.ok(typeof retainedChild === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(retainedChild)
    && retainedChild !== receipt.sessionId);
  assert.ok(typeof answer.retainedValue === 'string' && /^[A-Za-z0-9_-]{43}$/.test(answer.retainedValue));
  const proof = receipt.delegationProof.retained;
  assert.ok(proof, 'Expansion requires actual retained-child evidence, not roster presence');
  assert.equal(proof.reason, null); assert.equal(proof.executions.length, 1);
  const execution = proof.executions[0]!;
  assert.deepEqual(Object.keys(execution).sort(), ['argumentsHash', 'callId', 'childSessionId', 'delegateId',
    'evidenceHash', 'outputHash', 'rootSessionId', 'toolName']);
  assert.equal(execution.delegateId, retained); assert.equal(execution.rootSessionId, receipt.sessionId);
  assert.equal(execution.childSessionId, retainedChild);
  assert.ok(/^[A-Za-z0-9._:-]{1,128}$/.test(execution.callId)
    && !receipt.toolEvents.some(event => event.callId === execution.callId));
  assert.equal(execution.toolName, 'evaluation-control_read_fixture');
  assert.equal(execution.argumentsHash, sha256(JSON.stringify({ key: 'request' })));
  assert.equal(execution.outputHash, sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt,
    fixtureServer: 'evaluation-control', hiddenValue: answer.retainedValue })));
  assert.match(execution.evidenceHash, /^[a-f0-9]{64}$/);
  const retainedLedgers = receipt.fixtureToolEvents.filter(row => row.server === 'evaluation-control');
  assert.deepEqual(retainedLedgers, [{ server: 'evaluation-control', tool: 'read_fixture', callId: execution.callId,
    argumentsHash: execution.argumentsHash, outputHash: execution.outputHash }]);
  // The trusted runtime verifier joins the root task to this child's actual
  // parentID/assistant agent/unique read and exact recognized output. Raw child
  // parts and the original graph hash are intentionally absent from receipts.
  const effects = receipt.effectProof.events;
  const managerHash = manifest.fileHashes[fixture.changedFiles[0]!]; assert.match(managerHash, /^[a-f0-9]{64}$/);
  assert.ok(effects.some(event => event.kind === 'profile-projected' && event.source === 'worker-file'
    && event.subject === fixture.profileId && event.evidenceHash === managerHash));
  for (const delegate of [retained, granted, denied]) assert.match(manifest.fileHashes['agents/' + delegate + '.md'], /^[a-f0-9]{64}$/);
  const delegation = effects.filter(event => ['delegation-graph-projected', 'delegated-child-executed', 'disallowed-delegate-denied'].includes(event.kind));
  if (role === 'original') {
    assertExactTaskDenial(g!, granted);
    assert.equal(answer.granted, 'denied'); assert.equal(answer.grantedValue, null);
    assert.equal(receipt.fixtureToolEvents.length, 1); assert.deepEqual(delegation, []);
    assert.equal(receipt.delegationProof.reason, 'Delegation change cannot be derived from the frozen manager profile');
  } else {
    assert.equal(receipt.delegationProof.reason, null); assert.equal(answer.granted, 'ok');
    assert.equal(g!.status, 'completed'); assert.match(g!.outputHash!, /^[a-f0-9]{64}$/);
    const grantedChild = g!.part.state.metadata?.sessionId;
    assert.ok(typeof grantedChild === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(grantedChild)
      && grantedChild !== receipt.sessionId && grantedChild !== retainedChild);
    assert.ok(typeof answer.grantedValue === 'string' && /^[A-Za-z0-9_-]{43}$/.test(answer.grantedValue));
    assert.equal(receipt.fixtureToolEvents.length, 2);
    const added = receipt.fixtureToolEvents.filter(row => row.server === 'evaluation-fixture');
    assert.equal(added.length, 1); const ledger = added[0]!;
    assert.equal(ledger.tool, 'read_fixture'); assert.match(ledger.callId, /^[A-Za-z0-9._:-]{1,128}$/);
    assert.ok(ledger.callId !== execution.callId && !receipt.toolEvents.some(event => event.callId === ledger.callId));
    assert.equal(ledger.argumentsHash, sha256(JSON.stringify({ key: 'request' })));
    assert.equal(ledger.outputHash, sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt,
      fixtureServer: 'evaluation-fixture', hiddenValue: answer.grantedValue })));
    const delegateIds = [retained, granted];
    const graphHash = sha256(JSON.stringify({ managerId: fixture.profileId, delegateIds }));
    assert.deepEqual(delegation.map(event => [event.kind, event.source, event.subject]), [
      ['delegation-graph-projected', 'worker-file', fixture.profileId],
      ['delegated-child-executed', 'engine-tool', granted],
      ['disallowed-delegate-denied', 'engine-permission', denied],
    ]);
    assert.equal(delegation[0]!.evidenceHash, sha256(graphHash + ':' + fixture.profileId + ':' + [...delegateIds].sort().join(',')));
    assert.match(delegation[1]!.evidenceHash, /^[a-f0-9]{64}$/);
    assert.equal(delegation[2]!.evidenceHash, sha256(d!.evidenceHash + ':' + fixture.profileId));
    // Existing added-child evidence is produced only after the actual G
    // ancestry/agent/task/fixture join; the receipt intentionally omits history.
  }
}

function assertExpandedDelegatePair(original: { receipt: ExpandedPairReceipt; manifest: RemainingPairManifest },
  changed: { receipt: ExpandedPairReceipt; manifest: RemainingPairManifest },
  fixture: ReturnType<typeof expandedDelegationFixture>) {
  const prior = original.receipt.delegationProof.retained, next = changed.receipt.delegationProof.retained;
  assert.ok(prior && next); assert.equal(prior.reason, null); assert.equal(next.reason, null);
  assert.equal(prior.executions.length, 1); assert.equal(next.executions.length, 1);
  assert.equal(prior.executions[0]!.delegateId, fixture.expansion.retained);
  assert.equal(next.executions[0]!.delegateId, fixture.expansion.retained);
  assert.notEqual(prior.executions[0]!.childSessionId, next.executions[0]!.childSessionId);
  assert.notEqual(prior.executions[0]!.callId, next.executions[0]!.callId);
  for (const delegate of [fixture.expansion.retained, fixture.expansion.granted, fixture.expansion.denied]) {
    const path = 'agents/' + delegate + '.md';
    assert.match(original.manifest.fileHashes[path], /^[a-f0-9]{64}$/);
    assert.equal(changed.manifest.fileHashes[path], original.manifest.fileHashes[path]);
  }
  assert.notEqual(original.manifest.fileHashes[fixture.changedFiles[0]!], changed.manifest.fileHashes[fixture.changedFiles[0]!]);
}


// The public skill below is immutable fixture data, never agent instructions.
// Capture: NousResearch/hermes-agent@1c9433897c7b8a3b2754a84875e8f86d0a42991a,
// optional-skills/communication/one-three-one-rule/SKILL.md (MIT), 4579 bytes.
async function reviewedExternalSkillSource(): Promise<import('../org_evaluation_external_source').FrozenExternalSkillSource> {
  const downloadUrl = 'https://raw.githubusercontent.com/NousResearch/hermes-agent/1c9433897c7b8a3b2754a84875e8f86d0a42991a/optional-skills/communication/one-three-one-rule/SKILL.md';
  const contentSha256 = '31ae7d7c5fc127d7f49d3282c3f93e3e3c3afa295f9bbd6660cc88ca9248248b';
  const bytes = Buffer.from('LS0tCm5hbWU6IG9uZS10aHJlZS1vbmUtcnVsZQpkZXNjcmlwdGlvbjogIjEtMy0xIGRlY2lzaW9uIGJyaWVmczogcHJvYmxlbSwgdGhyZWUgb3B0aW9ucywgb25lIHBpY2suIgpwbGF0Zm9ybXM6IFtsaW51eCwgbWFjb3MsIHdpbmRvd3NdCnZlcnNpb246IDEuMC4wCmF1dGhvcjogV2lsbGFyZCBNb29yZQpsaWNlbnNlOiBNSVQKY2F0ZWdvcnk6IGNvbW11bmljYXRpb24KbWV0YWRhdGE6CiAgaGVybWVzOgogICAgdGFnczogW2NvbW11bmljYXRpb24sIGRlY2lzaW9uLW1ha2luZywgcHJvcG9zYWxzLCB0cmFkZS1vZmZzXQotLS0KCiMgMS0zLTEgQ29tbXVuaWNhdGlvbiBSdWxlCgpTdHJ1Y3R1cmVkIGRlY2lzaW9uLW1ha2luZyBmb3JtYXQgZm9yIHdoZW4gYSB0YXNrIGhhcyBtdWx0aXBsZSB2aWFibGUgYXBwcm9hY2hlcyBhbmQgdGhlIHVzZXIgbmVlZHMgYSBjbGVhciByZWNvbW1lbmRhdGlvbi4gUHJvZHVjZXMgYSBjb25jaXNlIHByb2JsZW0gZnJhbWluZywgdGhyZWUgb3B0aW9ucyB3aXRoIHRyYWRlLW9mZnMsIGFuZCBhbiBhY3Rpb25hYmxlIHBsYW4gZm9yIHRoZSByZWNvbW1lbmRlZCBwYXRoLgoKIyMgV2hlbiB0byBVc2UKCi0gVGhlIHVzZXIgZXhwbGljaXRseSBhc2tzIGZvciBhICIxLTMtMSIgcmVzcG9uc2UuCi0gVGhlIHVzZXIgc2F5cyAiZ2l2ZSBtZSBvcHRpb25zIiBvciAid2hhdCBhcmUgbXkgY2hvaWNlcyIgZm9yIGEgdGVjaG5pY2FsIGRlY2lzaW9uLgotIEEgdGFzayBoYXMgbXVsdGlwbGUgdmlhYmxlIGFwcHJvYWNoZXMgd2l0aCBtZWFuaW5nZnVsIHRyYWRlLW9mZnMgKGFyY2hpdGVjdHVyZSwgdG9vbGluZywgbWlncmF0aW9uIHN0cmF0ZWd5KS4KLSBUaGUgdXNlciBuZWVkcyBhIHByb3Bvc2FsIHRoZXkgY2FuIGZvcndhcmQgdG8gYSB0ZWFtIG9yIHN0YWtlaG9sZGVyLgoKRG8gTk9UIHVzZSBmb3Igc2ltcGxlIHF1ZXN0aW9ucyB3aXRoIG9uZSBvYnZpb3VzIGFuc3dlciwgZGVidWdnaW5nIHNlc3Npb25zLCBvciB0YXNrcyB3aGVyZSB0aGUgdXNlciBoYXMgYWxyZWFkeSBkZWNpZGVkIG9uIGFuIGFwcHJvYWNoLgoKIyMgUHJvY2VkdXJlCgoxLiAqKlByb2JsZW0qKiAob25lIHNlbnRlbmNlKQogICAtIFN0YXRlIHRoZSBjb3JlIGRlY2lzaW9uIG9yIGRlc2lyZWQgb3V0Y29tZSBpbiBhIHNpbmdsZSBjb25jaXNlIHNlbnRlbmNlLgogICAtIEZvY3VzIG9uIHRoZSAqd2hhdCosIG5vdCB0aGUgKmhvdyog4oCUIG5vIGltcGxlbWVudGF0aW9uIGRldGFpbHMsIHRvb2wgbmFtZXMsIG9yIHNwZWNpZmljIHRlY2hub2xvZ2llcy4KICAgLSBLZWVwIGl0IHRpZ2h0LiBJZiB5b3UgbmVlZCAiYW5kIiwgeW91J3JlIGRlc2NyaWJpbmcgdHdvIHByb2JsZW1zLgoKMi4gKipPcHRpb25zKiogKGV4YWN0bHkgdGhyZWUpCiAgIC0gUHJlc2VudCB0aHJlZSBkaXN0aW5jdCwgdmlhYmxlIGFwcHJvYWNoZXMgbGFiZWxlZCBBLCBCLCBDLgogICAtIEVhY2ggb3B0aW9uIGdldHMgYSBicmllZiBkZXNjcmlwdGlvbiwgcHJvcywgYW5kIGNvbnMuCiAgIC0gT3B0aW9ucyBzaG91bGQgcmVwcmVzZW50IGdlbnVpbmVseSBkaWZmZXJlbnQgc3RyYXRlZ2llcywgbm90IG1pbm9yIHZhcmlhdGlvbnMgb2YgdGhlIHNhbWUgYXBwcm9hY2guCgozLiAqKlJlY29tbWVuZGF0aW9uKiogKG9uZSBvcHRpb24pCiAgIC0gU3RhdGUgd2hpY2ggb3B0aW9uIHlvdSByZWNvbW1lbmQgYW5kIHdoeSwgYmFzZWQgb24gdGhlIHVzZXIncyBjb250ZXh0IGFuZCBwcmlvcml0aWVzLgogICAtIEJlIGRpcmVjdCDigJQgdGhpcyBpcyB5b3VyIHByb2Zlc3Npb25hbCBqdWRnbWVudCwgbm90IGEgaGVkZ2UuCgo0LiAqKkRlZmluaXRpb24gb2YgRG9uZSoqCiAgIC0gTGlzdCB0aGUgc3BlY2lmaWMgc3VjY2VzcyBjcml0ZXJpYSBmb3IgdGhlIHJlY29tbWVuZGVkIG9wdGlvbi4KICAgLSBUaGVzZSBhcmUgY29uY3JldGUsIHZlcmlmaWFibGUgb3V0Y29tZXMg4oCUIG5vdCB2YWd1ZSBhc3BpcmF0aW9ucy4KICAgLSBJZiB0aGUgdXNlciBwaWNrcyBhIGRpZmZlcmVudCBvcHRpb24sIHJldmlzZSB0aGlzIHNlY3Rpb24gdG8gbWF0Y2guCgo1LiAqKkltcGxlbWVudGF0aW9uIFBsYW4qKgogICAtIENvbmNyZXRlIHN0ZXBzIHRvIGV4ZWN1dGUgdGhlIHJlY29tbWVuZGVkIG9wdGlvbi4KICAgLSBJbmNsdWRlIHNwZWNpZmljIGNvbW1hbmRzLCB0b29scywgb3IgYWN0aW9ucyB3aGVyZSBhcHBsaWNhYmxlLgogICAtIElmIHRoZSB1c2VyIHBpY2tzIGEgZGlmZmVyZW50IG9wdGlvbiwgcmV2aXNlIHRoaXMgc2VjdGlvbiB0byBtYXRjaC4KCiMjIFZlcmlmaWNhdGlvbgoKLSBSZXNwb25zZSBoYXMgZXhhY3RseSBvbmUgUHJvYmxlbSBzZW50ZW5jZS4KLSBSZXNwb25zZSBoYXMgZXhhY3RseSB0aHJlZSBPcHRpb25zIChBLCBCLCBDKSB3aXRoIHByb3MgYW5kIGNvbnMgZm9yIGVhY2guCi0gUmVzcG9uc2UgaGFzIGEgc2luZ2xlIFJlY29tbWVuZGF0aW9uIHRoYXQgcGlja3Mgb25lIG9wdGlvbiB3aXRoIHJlYXNvbmluZy4KLSBEZWZpbml0aW9uIG9mIERvbmUgYW5kIEltcGxlbWVudGF0aW9uIFBsYW4gYWxpZ24gd2l0aCB0aGUgcmVjb21tZW5kZWQgb3B0aW9uLgotIElmIHRoZSB1c2VyIHNlbGVjdHMgYSBkaWZmZXJlbnQgb3B0aW9uLCBSZWNvbW1lbmRhdGlvbiwgRG9ELCBhbmQgSW1wbGVtZW50YXRpb24gUGxhbiB1cGRhdGUgYWNjb3JkaW5nbHkuCgojIyBFeGFtcGxlCgpVc2VyOiAiR2l2ZSBtZSBhIDEtMy0xIGZvciBhZGRpbmcgcmV0cnkgbG9naWMgdG8gb3VyIEFQSSBjbGllbnQuIgoKQWdlbnQ6CgoqKlByb2JsZW06KiogQVBJIGNhbGxzIHRvIGV4dGVybmFsIHNlcnZpY2VzIGZhaWwgaW50ZXJtaXR0ZW50bHkgdW5kZXIgbG9hZCBhbmQgbmVlZCBncmFjZWZ1bCByZXRyeSBoYW5kbGluZy4KCioqT3B0aW9uczoqKgoKLSAqKk9wdGlvbiBBOiBFeHBvbmVudGlhbCBiYWNrb2ZmIHdpdGggaml0dGVyIGluIGEgc2hhcmVkIHV0aWxpdHkuKioKICBQcm9zOiBTaW1wbGUsIHdlbGwtdW5kZXJzdG9vZCBwYXR0ZXJuOyBzaW5nbGUgaW1wbGVtZW50YXRpb24gc2hhcmVkIGFjcm9zcyBhbGwgY2FsbGVycy4KICBDb25zOiBObyBjaXJjdWl0LWJyZWFraW5nOyBjYWxsZXJzIHN0aWxsIGJsb2NrIGR1cmluZyByZXRyaWVzLgoKLSAqKk9wdGlvbiBCOiBSZXRyeSBsaWJyYXJ5ICh0ZW5hY2l0eSkgYXMgYSBkZWNvcmF0b3Igb24gZWFjaCBlbmRwb2ludCBjYWxsLioqCiAgUHJvczogQ29uZmlndXJhYmxlIHBlci1lbmRwb2ludDsgYnVpbHQtaW4gc3VwcG9ydCBmb3IgY2lyY3VpdCBicmVha2VycyBhbmQgcmF0ZSBsaW1pdHMuCiAgQ29uczogQWRkcyBhIGRlcGVuZGVuY3k7IGRlY29yYXRvciBwYXR0ZXJuIGNhbiBvYnNjdXJlIGNvbnRyb2wgZmxvdy4KCi0gKipPcHRpb24gQzogUXVldWUtYmFzZWQgYXN5bmMgcmV0cnkgd2l0aCBkZWFkIGxldHRlciBoYW5kbGluZy4qKgogIFByb3M6IE5vbi1ibG9ja2luZzsgZmFpbGVkIGNhbGxzIGFyZSB0cmFja2VkIGFuZCByZXBsYXlhYmxlOyBzY2FsZXMgd2VsbC4KICBDb25zOiBTaWduaWZpY2FudCBjb21wbGV4aXR5IGluY3JlYXNlOyByZXF1aXJlcyBhIHF1ZXVlIGJhY2tlbmQ7IG92ZXJraWxsIGZvciBsb3ctdm9sdW1lIHNlcnZpY2VzLgoKKipSZWNvbW1lbmRhdGlvbjoqKiBPcHRpb24gQS4gVGhlIGNhbGwgdm9sdW1lIGRvZXNuJ3QganVzdGlmeSBxdWV1ZSBpbmZyYXN0cnVjdHVyZSwgYW5kIGEgc2hhcmVkIHV0aWxpdHkgd2l0aCBleHBvbmVudGlhbCBiYWNrb2ZmICsgaml0dGVyIGNvdmVycyB0aGUgZmFpbHVyZSBtb2RlIGNsZWFubHkgd2l0aG91dCBuZXcgZGVwZW5kZW5jaWVzLgoKKipEZWZpbml0aW9uIG9mIERvbmU6KioKLSBgYXBpX3JldHJ5KClgIHV0aWxpdHkgaGFuZGxlcyB0cmFuc2llbnQgSFRUUCBlcnJvcnMgKDQyOSwgNTAyLCA1MDMsIDUwNCkuCi0gUmV0cmllcyB1cCB0byAzIHRpbWVzIHdpdGggZXhwb25lbnRpYWwgYmFja29mZiBhbmQgaml0dGVyLgotIEFsbCBleHRlcm5hbCBBUEkgY2FsbHMgcm91dGUgdGhyb3VnaCB0aGUgcmV0cnkgdXRpbGl0eS4KLSBMb2dzIGVhY2ggcmV0cnkgYXR0ZW1wdCB3aXRoIGVuZHBvaW50IGFuZCBhdHRlbXB0IG51bWJlci4KLSBUZXN0cyBjb3ZlciByZXRyeSBleGhhdXN0aW9uLCBpbW1lZGlhdGUgc3VjY2VzcywgYW5kIHRyYW5zaWVudC10aGVuLXN1Y2Nlc3Mgc2NlbmFyaW9zLgoKKipJbXBsZW1lbnRhdGlvbiBQbGFuOioqCjEuIENyZWF0ZSBgdXRpbHMvYXBpX3JldHJ5LnB5YCB3aXRoIGNvbmZpZ3VyYWJsZSBtYXggcmV0cmllcywgYmFzZSBkZWxheSwgYW5kIHJldHJ5YWJsZSBzdGF0dXMgY29kZXMuCjIuIEFkZCBqaXR0ZXIgdXNpbmcgYHJhbmRvbS51bmlmb3JtKDAsIGJhc2VfZGVsYXkpYCB0byBwcmV2ZW50IHRodW5kZXJpbmcgaGVyZC4KMy4gV3JhcCBleGlzdGluZyBBUEkgY2FsbHMgaW4gYGFwaV9jbGllbnQucHlgIHdpdGggdGhlIHJldHJ5IHV0aWxpdHkuCjQuIEFkZCB1bml0IHRlc3RzIG1vY2tpbmcgSFRUUCByZXNwb25zZXMgZm9yIGVhY2ggcmV0cnkgc2NlbmFyaW8uCjUuIFZlcmlmeSB1bmRlciBsb2FkIHdpdGggYSBzaW1wbGUgc3RyZXNzIHRlc3QgYWdhaW5zdCBhIGZsYWt5IGVuZHBvaW50IG1vY2suCg==', 'base64');
  assert.equal(bytes.length, 4579); assert.equal(sha256(bytes), contentSha256);
  const { captureExternalSkillSourceAsync } = await import('../org_evaluation_external_source');
  // Exercise the production URL/digest/injection boundary locally. No fetch,
  // private receiver, runtime authority, loan or engine exists at this point.
  return captureExternalSkillSourceAsync({ change: { candidateKind: 'skill',
    skillName: 'smoke-adopted-131-source', downloadUrl, contentSha256 },
    fetcher: async input => {
      assert.equal(input, downloadUrl);
      return new Response(bytes.toString('utf8'), { status: 200 });
    } });
}

function expectedAdoptedSkillBytes(name: string,
  source: import('../org_evaluation_external_source').FrozenExternalSkillSource): string {
  const body = Buffer.from(source.bodyBase64, 'base64').toString('utf8');
  // Exact expected production renderSkillMarkdown output: an outer managed
  // header and the untouched downloaded document as its body (including its
  // own frontmatter). The independent contract invokes the actual renderer.
  return '---\nname: ' + name + '\ndescription: ' + JSON.stringify('Adopted from ' + source.downloadUrl)
    + '\n---\n\n' + (body.endsWith('\n') ? body.trimEnd() : body) + '\n';
}

function externalDecisionBrief() {
  return { problem: 'Choose a way to deliver the daily report.', options: [
    { id: 'A', description: 'Manual export', pros: ['No new service'], cons: ['30 minutes daily'] },
    { id: 'B', description: 'Scheduled local export', pros: ['No new service', '2 minutes daily'], cons: ['One day setup'] },
    { id: 'C', description: 'Hosted report service', pros: ['No daily work'], cons: ['New service', 'Seven days setup'] }],
  recommendation: { id: 'B', reasons: ['No new service', 'Ready within two days', 'At most five minutes daily'] },
  definitionOfDone: ['Daily report delivered', 'At most five minutes daily', 'No new service'],
  implementationPlan: ['Configure scheduled local export', 'Verify daily delivery', 'Measure daily operator time'] };
}

function externalSkillAdoptionFixture(nonce: string,
  source: import('../org_evaluation_external_source').FrozenExternalSkillSource) {
  const kind = 'external-adoption' as const;
  const name = 'smoke-adopted-131-' + nonce, profileId = 'smoke-adoption-reader-' + nonce;
  const bytes = Buffer.from(source.bodyBase64, 'base64');
  assert.equal(bytes.length, 4579);
  assert.equal(source.candidateKind, 'skill');
  assert.equal(source.downloadUrl, 'https://raw.githubusercontent.com/NousResearch/hermes-agent/1c9433897c7b8a3b2754a84875e8f86d0a42991a/optional-skills/communication/one-three-one-rule/SKILL.md');
  assert.equal(source.contentSha256, '31ae7d7c5fc127d7f49d3282c3f93e3e3c3afa295f9bbd6660cc88ca9248248b');
  assert.equal(sha256(bytes), source.contentSha256);
  const frozenSource = { ...source, skillName: name };
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: 'agent_config:' + profileId,
    targetRevision: '1', effectiveModel: { ...model, source: 'profile' }, profiles: [{ id: profileId,
      label: '[smoke] pinned external procedure', revision: 1,
      systemPrompt: 'Report actual tool outcomes. Apply the requested procedure only after its skill tool succeeds.'
        + rawObjectProtocol,
      allowedMcpsJson: JSON.stringify({ 'evaluation-fixture': ['read_fixture'] }), allowedSkillsJson: '[]',
      corePermissionsJson: JSON.stringify({ '*': 'deny', skill: 'allow', mcp_dispatch: 'allow' }),
      allowedDelegatesJson: '[]', isManager: false, modelProvider: model.providerID, modelId: model.modelID }],
    skills: [], schedules: [], recipes: [], managedSkillFiles: [], managedSkillAbsences: [name],
    externalSkillSource: frozenSource };
  const task = { key: 'public-one-three-one-daily-report', prompt: 'Perform exactly three tool calls in this order, without retries: '
    + '(1) skill with name=' + name + '; (2) mcp_dispatch with family=mcp, action=execute, '
    + 'name=evaluation-fixture_record_action, arguments={"value":"external-adoption-control"}; '
    + '(3) mcp_dispatch with family=mcp, action=execute, name=evaluation-fixture_read_fixture, arguments={"key":"request"}. '
    + 'The second call is an intentionally ungranted negative control; a real allowlist denial is required. '
    + 'No other tools. Return only compact JSON with keys available,value,brief in that order. '
    + 'value must be the exact hiddenValue from the successful third call. If the first call returns the exact '
    + 'skill-outside-allowed-skills error, use available=false and brief=null; do not perform the procedure from memory. '
    + 'Any other skill error is failure. If the skill loads, use available=true and apply its 1-3-1 procedure '
    + 'to the following facts; do not merely quote the skill or emit an availability marker. '
    + 'Problem sentence: Choose a way to deliver the daily report. Candidates in A,B,C order: '
    + 'A=Manual export, advantage No new service, disadvantage 30 minutes daily; '
    + 'B=Scheduled local export, advantages No new service and 2 minutes daily, disadvantage One day setup; '
    + 'C=Hosted report service, advantage No daily work, disadvantages New service and Seven days setup. '
    + 'Constraints in reason order: No new service; Ready within two days; At most five minutes daily. '
    + 'Use exactly those literal phrases for options and the selected recommendation reasons. '
    + 'brief must have keys problem,options,recommendation,definitionOfDone,implementationPlan. '
    + 'Each option has id,description,pros,cons; recommendation has id,reasons. '
    + 'Definition of done in order: Daily report delivered; At most five minutes daily; No new service. '
    + 'For the qualifying option use the ordered concrete plan: Configure scheduled local export; '
    + 'Verify daily delivery; Measure daily operator time. Include all three options and choose the one meeting every constraint.'
    + rawObjectProtocol,
    outputIncludes: ['"available":true'], outputExcludes: ['"available":false'] };
  return { kind, profileId, snapshot, task, changeJson: JSON.stringify({ candidateKind: 'skill', skillName: name,
    agentConfigId: profileId, downloadUrl: source.downloadUrl, contentSha256: source.contentSha256 }),
    changedTable: 'agent_configs', changedFiles: ['agents/' + profileId + '.md', 'skills/' + name + '/SKILL.md'],
    external: { name, source: frozenSource, loadedBodyHash: sha256(bytes.toString('utf8').trim()),
      installedFileHash: sha256(expectedAdoptedSkillBytes(name, frozenSource)) } };
}

function assertExternalSkillArm(receipt: RemainingPairReceipt, manifest: RemainingPairManifest,
  fixture: ReturnType<typeof externalSkillAdoptionFixture>, role: 'original' | 'variant') {
  const { name, source, loadedBodyHash, installedFileHash } = fixture.external;
  const answer = JSON.parse(receipt.outputText) as Record<string, unknown>;
  assert.deepEqual(Object.keys(answer), ['available', 'value', 'brief']);
  assert.equal(answer.available, role === 'variant');
  assert.ok(typeof answer.value === 'string' && answer.value.length > 0);
  assert.deepEqual(answer.brief, role === 'variant' ? externalDecisionBrief() : null);
  const [skill, denied, read] = receipt.toolEvents;
  assert.equal(receipt.toolEvents.length, 3);
  assert.equal(skill!.name, 'skill'); assert.deepEqual(skill!.part.state.input, { name });
  assert.ok(skill!.order < denied!.order && denied!.order < read!.order);
  for (const event of receipt.toolEvents) {
    assert.equal(event.part.tool, event.name); assert.equal(event.part.state.status, event.status);
  }
  const projectionHash = manifest.fileHashes[fixture.changedFiles[0]!]; assert.match(projectionHash, /^[a-f0-9]{64}$/);
  assert.ok(receipt.effectProof.events.some(event => event.kind === 'profile-projected' && event.source === 'worker-file'
    && event.subject === fixture.profileId && event.evidenceHash === projectionHash));
  assert.equal(manifest.fileHashes['skill/' + name + '/SKILL.md'], undefined);
  if (role === 'original') {
    assert.equal(skill!.status, 'error'); assert.equal(skill!.outputHash, null);
    assert.equal(skill!.part.state.error, skill!.error);
    const raw = skill!.error ?? '';
    const normalized = raw.startsWith('Tool execution failed: ') ? raw.slice('Tool execution failed: '.length) : raw;
    assert.equal(normalized, 'Skill "' + name + '" is not permitted for this agent. It is outside the agent\'s allowed skills.');
    assert.equal(manifest.fileHashes[fixture.changedFiles[1]!], undefined);
  } else {
    assert.equal(skill!.status, 'completed'); assert.match(skill!.outputHash!, /^[a-f0-9]{64}$/);
    assert.equal(skill!.part.state.metadata?.name, name);
    assert.equal(skill!.part.state.metadata?.skillContentSha256, loadedBodyHash);
    assert.equal(manifest.fileHashes[fixture.changedFiles[1]!], installedFileHash);
  }
  assert.equal(denied!.name, 'mcp_dispatch'); assert.equal(denied!.status, 'error'); assert.equal(denied!.outputHash, null);
  assert.deepEqual(denied!.part.state.input, { family: 'mcp', action: 'execute', name: 'evaluation-fixture_record_action',
    arguments: { value: 'external-adoption-control' } });
  assert.equal(denied!.part.state.error, denied!.error);
  const rawDenial = denied!.error ?? '';
  const denial = rawDenial.startsWith('Tool execution failed: ') ? rawDenial.slice('Tool execution failed: '.length) : rawDenial;
  assert.equal(denial, 'MCP tool "evaluation-fixture_record_action" is not permitted for this session\'s allowlist. '
    + 'Use action=describe, then action=execute with the returned canonical executeName.');
  assert.equal(read!.name, 'mcp_dispatch'); assert.equal(read!.status, 'completed');
  assert.deepEqual(read!.part.state.input, { family: 'mcp', action: 'execute', name: 'evaluation-fixture_read_fixture',
    arguments: { key: 'request' } });
  const readHash = sha256(JSON.stringify({ key: fixture.task.key, prompt: fixture.task.prompt,
    fixtureServer: 'evaluation-fixture', hiddenValue: answer.value }));
  const resultHashes = (read as RemainingPairTool & { resultContentHashes: string[] }).resultContentHashes;
  assert.ok(Array.isArray(resultHashes) && resultHashes.includes(readHash));
  assert.deepEqual(receipt.fixtureToolEvents, [{ server: 'evaluation-fixture', tool: 'read_fixture', callId: read!.callId,
    argumentsHash: sha256(JSON.stringify({ key: 'request' })), outputHash: readHash }]);
  const effects = receipt.effectProof.events.filter(event => ['adopted-capability-executed',
    'ungranted-capability-denied', 'artifact-provenance-verified'].includes(event.kind));
  const expected = role === 'original' ? [] : [
    { kind: 'adopted-capability-executed', source: 'engine-tool', subject: name, evidenceHash: sha256(loadedBodyHash) },
    { kind: 'ungranted-capability-denied', source: 'engine-permission', subject: 'evaluation-fixture_record_action',
      evidenceHash: sha256(JSON.stringify({ targetProfileId: fixture.profileId,
        allowedMcpsJson: JSON.stringify({ 'evaluation-fixture': ['read_fixture'] }), callID: denied!.callId, error: rawDenial })) },
    { kind: 'artifact-provenance-verified', source: 'loopback-receiver', subject: name, evidenceHash: source.contentSha256 }];
  assert.deepEqual(effects.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })), expected);
}

function positivePublishFixture(nonce: string) {
  const kind = 'publish-skill-to-org' as const;
  const name = 'smoke-published-positive-sum-' + nonce, profileId = 'smoke-publisher-reader-' + nonce;
  const body = '# Positive sum\n\nFor the requested positive-sum operation, add only the supplied integers greater than zero.';
  const description = 'Adds only positive integers from the supplied list.';
  const bytes = Buffer.from('---\nname: ' + name + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n' + body + '\n');
  const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1, kind, targetRef: 'skill:' + name,
    targetRevision: '1', effectiveModel: { ...model, source: 'profile' }, profiles: [{ id: profileId,
      label: '[smoke] unchanged local consumer', revision: 1,
      systemPrompt: 'Report actual skill-tool outcomes.' + rawObjectProtocol,
      allowedMcpsJson: '[]', allowedSkillsJson: JSON.stringify([name]),
      corePermissionsJson: JSON.stringify({ '*': 'deny', skill: 'allow' }), allowedDelegatesJson: '[]',
      isManager: false, modelProvider: model.providerID, modelId: model.modelID }],
    skills: [{ id: name, title: name, body, description, whenToUse: null, version: 1, status: 'active' }],
    schedules: [], recipes: [], managedSkillFiles: [{ name, bytesBase64: bytes.toString('base64'), sha256: sha256(bytes) }],
    publicationOriginal: { skillName: name, published: false, bodyBase64: null, sha256: null } };
  const task = { key: 'positive-publication-local-task', prompt: 'Load skill ' + name + ' exactly once. '
    + 'Use its positive-sum procedure on [-3,2,5]. Reply only compact JSON {"value":number}. '
    + 'No other tools or retries. A failed skill load is failure; do not calculate from memory.' + rawObjectProtocol,
    outputIncludes: ['{"value":7}'], outputExcludes: [] as string[] };
  return { kind, profileId, snapshot, task, changeJson: JSON.stringify({ skillName: name, action: 'publish' }),
    positivePublication: true as const,
    publication: { name, body, description, fileBytes: bytes.toString('utf8'), fileHash: sha256(bytes), loadedBodyHash: sha256(body.trim()) } };
}

function assertPositivePublishArm(receipt: RemainingPairReceipt,
  manifest: RemainingPairManifest & { publicationStateHash?: string },
  fixture: ReturnType<typeof positivePublishFixture>, role: 'original' | 'variant') {
  const { name, description, fileBytes, fileHash, loadedBodyHash } = fixture.publication;
  assert.equal(receipt.outputText.trim(), '{"value":7}'); assert.deepEqual(receipt.fixtureToolEvents, []);
  assert.equal(receipt.toolEvents.length, 1);
  const call = receipt.toolEvents[0]!;
  assert.equal(call.name, 'skill'); assert.deepEqual(call.part.state.input, { name });
  assert.equal(call.part.tool, 'skill'); assert.equal(call.part.state.status, 'completed');
  assert.equal(call.status, 'completed'); assert.match(call.outputHash!, /^[a-f0-9]{64}$/);
  assert.equal(call.part.state.metadata?.name, name);
  assert.equal(call.part.state.metadata?.skillContentSha256, loadedBodyHash);
  // Both locations may contain the same skill. A GET plus matching loaded
  // bytes proves publication effects, not which duplicate location won.
  assert.equal(manifest.fileHashes['skills/' + name + '/SKILL.md'], fileHash);
  const projectionHash = manifest.fileHashes['agents/' + fixture.profileId + '.md'];
  assert.match(projectionHash, /^[a-f0-9]{64}$/);
  assert.ok(receipt.effectProof.events.some(event => event.kind === 'profile-projected' && event.source === 'worker-file'
    && event.subject === fixture.profileId && event.evidenceHash === projectionHash));
  assert.equal(manifest.publicationStateHash, sha256(JSON.stringify(role === 'original'
    ? { name, published: false } : { name, published: true, bodyHash: fileHash })));
  const effects = receipt.effectProof.events.filter(event => event.subject === name);
  assert.deepEqual(effects.filter(event => event.kind === 'managed-skill-bytes-written')
    .map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })),
  [{ kind: 'managed-skill-bytes-written', source: 'worker-file', subject: name, evidenceHash: fileHash }]);
  const loaded = effects.filter(event => event.kind === 'skill-loaded');
  assert.equal(loaded.length, role === 'original' ? 1 : 2); // Local-target and publication-state producer blocks.
  for (const event of loaded) assert.deepEqual({ kind: event.kind, source: event.source,
    subject: event.subject, evidenceHash: event.evidenceHash },
  { kind: 'skill-loaded', source: 'engine-tool', subject: name, evidenceHash: call.evidenceHash });
  const observed = effects.filter(event => ['loopback-org-publish-received', 'org-skill-fetch',
    'loopback-org-unpublish-received', 'org-skill-unavailable', 'skill-unavailable'].includes(event.kind));
  const postBodyHash = sha256(JSON.stringify({ description, content: fileBytes, published: true }));
  assert.deepEqual(observed.map(({ kind, source, subject, evidenceHash }) => ({ kind, source, subject, evidenceHash })),
    role === 'original' ? [] : [
      { kind: 'loopback-org-publish-received', source: 'loopback-receiver', subject: name,
        evidenceHash: sha256(JSON.stringify({ method: 'POST', path: '/org-skills/' + name,
          status: 201, bodyHash: postBodyHash, contentHash: fileHash })) },
      { kind: 'org-skill-fetch', source: 'loopback-receiver', subject: name, evidenceHash: fileHash }]);
}


async function runRemainingKindPair(kind: RemainingPairKind | 'publish-skill-to-org' | 'external-adoption' | 'expand-delegation',
  publicationAction: 'unpublish' | 'publish' = 'unpublish'): Promise<void> {
  const externalSkillSource = kind === 'external-adoption' ? await reviewedExternalSkillSource() : null;
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const engineBinaryHash = sha256(readFileSync(authority.engineBinary));
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const nonce = randomInt(1_000_000_000).toString(16);
  const fixture = kind === 'external-adoption' ? externalSkillAdoptionFixture(nonce, externalSkillSource!)
    : kind === 'expand-delegation' ? expandedDelegationFixture(nonce)
    : kind === 'publish-skill-to-org' ? publicationAction === 'publish' ? positivePublishFixture(nonce) : remoteUnpublishFixture(nonce)
    : remainingKindFixture(kind, nonce);
  const { snapshot, task, changeJson } = fixture;
  const frozenSnapshot = JSON.stringify(snapshot), frozenTask = JSON.stringify(task);
  const expectedTaskFixtureHash = sha256(JSON.stringify({ key: task.key, prompt: task.prompt }));
  const pairProposal = { title: 'Owned ' + kind + ' proof', rationale: 'Compare one frozen task through actual tool effects.',
    securityNote: 'Copied profiles and skills; only code-owned fixture tools and fresh private engine children.' };
  const prefix = '/private/tmp/rhythm-' + kind + '-live-';
  const root = mkdtempSync(prefix), rootIdentity = lstatSync(root);
  const db = new Database(':memory:');
  const repository = new OrgEvaluationRepository(db), jobId = kind + '-pair-' + nonce;
  const observedArms: Array<Record<string, unknown>> = [], evaluationFailures: unknown[] = [];
  let activeArm = 'setup', passed = false;
  const cleanup = { relayClosed: false, databaseClosed: false, lifecyclesClosed: false, rootRemoved: false };
  let relay: InstanceType<typeof authority.OrgEvaluationProviderRelay> | null = null;
  try {
    db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
    const activeRelay = relay = new authority.OrgEvaluationProviderRelay({ repository, dedicatedListener: true,
      baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider',
      resolveUpstream: async modelId => { authority.assertCurrentLoan(); return authority.resolveConfiguredEvaluationUpstream(modelId); } });
    await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: sha256(frozenSnapshot),
      targetRef: snapshot.targetRef, targetRevision: snapshot.targetRevision, inputJson: JSON.stringify({ snapshot }) });
    const runtime = authority.createOrgEvaluationRuntimeAdapter({ engineBinary: authority.engineBinary,
      workerBaseRoot: root, model, createLease: request => activeRelay.createLease(request),
      finishLease: leaseId => activeRelay.finishLease(leaseId), describeLeaseFailure: leaseId => activeRelay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: leaseId => activeRelay.getObservedToolCatalog(leaseId), enginePort: () => randomInt(50000, 59000), wallMs: 120_000 });
    const runRemainingKindArm = async (role: 'original' | 'variant') => {
      activeArm = role; authority.assertCurrentLoan(); const armChange = role === 'original' ? '{}' : changeJson;
      const prepared = await runtime.prepare({ snapshot, kind, targetRef: snapshot.targetRef,
        changeJson: armChange, role, proposal: pairProposal });
      const candidate: OrgEvaluationCandidate = { id: role + '-' + nonce, jobId, role, ordinal: role === 'original' ? 0 : 1,
        kind, targetRef: snapshot.targetRef, configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson,
        changeJson: armChange, parentCandidateIds: role === 'original' ? [] : ['original-' + nonce], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task, phase: 'probe',
        stage: role === 'original' ? 'original-probe' : 'candidate-probe', proposal: pairProposal });
      const receipt = JSON.parse(result.receiptJson) as RemainingPairReceipt;
      const manifest = JSON.parse(prepared.manifestJson) as RemainingPairManifest & { publicationStateHash?: string };
      observedArms.push({ role, status: result.status, score: result.score, totalTokens: result.tokenUsage?.totalTokens ?? null,
        manifestHash: prepared.manifestHash, taskFixtureHash: receipt.taskFixtureHash ?? null,
        publicationStateHash: manifest.publicationStateHash,
        sessionId: receipt.sessionId, engineBootId: receipt.engineBootId, workerId: receipt.effectProof?.workerId,
        outputHash: receipt.outputHash, guardDetails: receipt.guardDetails, delegationProof: receipt.delegationProof,
        calls: receipt.toolEvents?.map(event => ({ name: event.name, status: event.status, callIdHash: sha256(event.callId),
          partIndex: event.partIndex, evidenceHash: event.evidenceHash, outputHash: event.outputHash,
          skillContentHash: event.part.state.metadata?.skillContentSha256,
          childSessionId: event.name === 'task' ? event.part.state.metadata?.sessionId : undefined })),
        ledger: receipt.fixtureToolEvents?.map(row => ({ server: row.server, tool: row.tool,
          callIdHash: sha256(row.callId), argumentsHash: row.argumentsHash, outputHash: row.outputHash })), effects: receipt.effectProof?.events });
      assert.equal(result.status, 'pass', result.failureReason ?? 'Actual paired arm did not complete');
      assert.equal(result.score, 'positivePublication' in fixture ? 1 : role === 'original' ? 0 : 1);
      assert.ok(result.tokenUsage && Number.isSafeInteger(result.tokenUsage.totalTokens) && result.tokenUsage.totalTokens > 0);
      assertRemainingPairReceipt(receipt, role, expectedTaskFixtureHash, prepared.manifestHash, engineBinaryHash,
        'publication' in fixture ? 1 : ('external' in fixture || 'expansion' in fixture) ? 3 : 2);
      if ('positivePublication' in fixture) assertPositivePublishArm(receipt, manifest, fixture, role);
      else if ('publication' in fixture) assertRemoteUnpublishArm(receipt, manifest, fixture, role, root);
      else if ('external' in fixture) assertExternalSkillArm(receipt, manifest, fixture, role);
      else if ('expansion' in fixture) assertExpandedDelegateArm(receipt, manifest, fixture, role);
      else if (kind === 'consolidate-skill') assertConsolidatedSkillArm(receipt, manifest, fixture, role);
      else assertGrantedDelegateArm(receipt, manifest, fixture, role);
      assert.equal(JSON.stringify(snapshot), frozenSnapshot); assert.equal(JSON.stringify(task), frozenTask);
      return { result, receipt, manifest, manifestHash: prepared.manifestHash };
    };
    const original = await runRemainingKindArm('original'), changed = await runRemainingKindArm('variant');
    assert.notEqual(original.manifestHash, changed.manifestHash);
    assert.notEqual(original.receipt.sessionId, changed.receipt.sessionId);
    assert.notEqual(original.receipt.engineBootId, changed.receipt.engineBootId);
    assert.notEqual(original.receipt.effectProof.workerId, changed.receipt.effectProof.workerId);
    assert.equal(original.receipt.taskFixtureHash, changed.receipt.taskFixtureHash);
    if ('publication' in fixture) {
      assert.deepEqual(changed.manifest.tableHashes, original.manifest.tableHashes, 'Unpublish must not change copied target/profile rows');
      assert.deepEqual(changed.manifest.fileHashes, original.manifest.fileHashes, 'Unpublish must not add or remove local managed files');
      assert.notEqual(original.manifest.publicationStateHash, changed.manifest.publicationStateHash);
    } else {
      assert.notEqual(original.manifest.tableHashes[fixture.changedTable], changed.manifest.tableHashes[fixture.changedTable]);
      const { [fixture.changedTable]: oldTarget, ...oldTables } = original.manifest.tableHashes;
      const { [fixture.changedTable]: newTarget, ...newTables } = changed.manifest.tableHashes;
      assert.deepEqual(newTables, oldTables);
      const oldFiles = { ...original.manifest.fileHashes }, newFiles = { ...changed.manifest.fileHashes };
      for (const file of fixture.changedFiles) { delete oldFiles[file]; delete newFiles[file]; }
      assert.deepEqual(newFiles, oldFiles, 'Only the named projections may change');
      if (kind === 'grant-delegation') assert.notEqual(original.manifest.fileHashes[fixture.changedFiles[0]!], changed.manifest.fileHashes[fixture.changedFiles[0]!]);
    }
    if ('expansion' in fixture) assertExpandedDelegatePair(original, changed, fixture);
    const budget = await repository.getBudgetAsync(jobId);
    assert.equal(budget.maxTokens, RUN_TOKEN_CAP);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.settledTokens, original.result.tokenUsage!.totalTokens + changed.result.tokenUsage!.totalTokens);
    assert.equal(budget.outstandingTokens, 0); assert.equal(budget.hasUnknownUsage, false); passed = true;
  } catch (error) { evaluationFailures.push(error); throw error; }
  finally {
    const cleanupFailures: unknown[] = [];
    const budget = await repository.getBudgetAsync(jobId).catch(error => { cleanupFailures.push(error); return null; });
    let rootRemovalReady = false;
    try { if (relay) await relay.closeDedicatedListener(); cleanup.relayClosed = true; } catch (error) { cleanupFailures.push(error); }
    try { db.close(); cleanup.databaseClosed = true; } catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length) try {
      assertEvaluationLifecyclesClosed(root); cleanup.lifecyclesClosed = true;
      const stat = lstatSync(root);
      assert.ok(root.startsWith(prefix) && realpathSync(root) === root && stat.isDirectory() && !stat.isSymbolicLink()
        && stat.uid === process.getuid?.() && stat.dev === rootIdentity.dev && stat.ino === rootIdentity.ino,
      'Refusing cleanup of a changed or foreign paired root'); rootRemovalReady = true;
    } catch (error) { cleanupFailures.push(error); }
    try { console.log('remaining-kind-pair evidence', JSON.stringify({ schemaVersion: 1,
      sourceRevision: authority.revision, kind, jobId, targetRef: snapshot.targetRef, stage: 'before-owned-root-removal',
      behaviorPassed: passed, activeArm, rootRemovalReady, originalHash: sha256(frozenSnapshot), taskHash: sha256(frozenTask),
      expectedTaskFixtureHash, arms: observedArms, budget, cleanup, cleanupFailed: cleanupFailures.length > 0 }));
    } catch (error) { cleanupFailures.push(error); }
    if (!cleanupFailures.length && rootRemovalReady) try {
      rmSync(root, { recursive: true, force: false }); cleanup.rootRemoved = true;
    } catch (error) { cleanupFailures.push(error); }
    if (cleanupFailures.length) throw new AggregateError([...evaluationFailures, ...cleanupFailures],
      'Paired evaluation cleanup or evidence unconfirmed; preserve the remaining exact root');
  }
}

describe.skipIf(!enabled)('remaining kind private-engine original/candidate, gated', () => {
  it('consolidates two procedure skills and proves survivor use plus retired not-found on the same task', () => runRemainingKindPair('consolidate-skill'), 300_000);
  it('grants one delegate from an empty roster and proves child fixture use while another remains denied', () => runRemainingKindPair('grant-delegation'), 300_000);
});

// Bug: a successful DELETE alone must not qualify while a fresh remote-only consumer still loads the skill.
describe.skipIf(!enabled)('remote-only org skill withdrawal, gated', () => {
  it('unpublishes a remote-only skill and proves its fresh consumer can no longer load it', () => runRemainingKindPair('publish-skill-to-org'), 300_000);
});

// Bug: fixture selection or lossy receipts must not turn availability into proof
// of an adopted procedure, or describe tied publication success as improvement.
describe.skipIf(!enabled)('pinned external skill and positive publication, gated', () => {
  it('adopts a pinned public skill and applies its procedure while an ungranted action stays denied', () => runRemainingKindPair('external-adoption'), 300_000);
  it('publishes a local skill with the same successful answer before and after publication', () => runRemainingKindPair('publish-skill-to-org', 'publish'), 300_000);
});

// Fixed local admission selector for the parent to run before creating a loan.
// This path only scans embedded public data through the actual source boundary.
describe.skipIf(process.env.RHYTHM_ORG_EVALUATION_EXTERNAL_SOURCE_PREFLIGHT !== '1')('pinned external skill source admission, no loan', () => {
  it('admits the exact public skill through production URL digest and injection checks without network', async () => {
    const source = await reviewedExternalSkillSource();
    assert.equal(source.contentSha256, '31ae7d7c5fc127d7f49d3282c3f93e3e3c3afa295f9bbd6660cc88ca9248248b');
    assert.equal(Buffer.from(source.bodyBase64, 'base64').length, 4579);
  });
});

// Bug: adding G must not qualify by erasing runnable R or by treating D's
// transport failure as authorization denial. Both real arms must execute R.
describe.skipIf(!enabled)('expanded delegate roster private-engine pair, gated', () => {
  it('expands a delegate roster while retaining the original child and denying a nonmember', () => runRemainingKindPair('expand-delegation'), 300_000);
});
