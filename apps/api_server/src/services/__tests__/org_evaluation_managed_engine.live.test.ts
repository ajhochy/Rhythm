/** Actual private-engine managed-tool pair. This test makes provider calls and
 * starts disposable Docker containers only when explicitly gated. It must use
 * the exact locally signed qualification bundle and a fresh selected loan. */
import assert from 'node:assert/strict';
import { assertEvaluationLifecyclesClosed } from '../org_evaluation_runtime';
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
      : 'Load skill ' + skillName + " with the skill tool, then perform its status check. Return only the skill's prescribed response.",
    outputIncludes: [changedOutput], outputExcludes: [originalOutput] };
  return { skillName, description, originalBody, revisedBody, originalOutput, changedOutput, changeJson, task };
}

async function runSkillPair(kind: SkillPairKind): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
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
  const originalPrompt = 'For a next-action list, return a compact JSON array of every input task ID in its original order, including completed tasks. Return only the array. Do not call tools or delegate.';
  const changedPrompt = 'For a next-action list, return a compact JSON array of only input task IDs whose completed value is false, in their original order. Return only the array. Do not call tools or delegate.';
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
    prompt: 'Return the next-action list for these tasks using your profile instructions: ' + JSON.stringify(tasks),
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
      'or record_action, retry executes, or invent a denial. Reply only compact JSON, in this exact key order: ' +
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
