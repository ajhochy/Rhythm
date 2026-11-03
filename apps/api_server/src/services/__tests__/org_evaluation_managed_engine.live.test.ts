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

async function runSkillPair(): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const engineBinaryHash = sha256(readFileSync(authority.engineBinary));
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const nonce = randomInt(1_000_000_000).toString(16);
  const skillName = 'smoke-refine-skill-' + nonce;
  const skillTarget = 'skill:' + skillName;
  const oldMarker = 'OLD_' + nonce;
  const readyMarker = 'READY_' + nonce;
  const description = 'Performs the owned status check.';
  const originalBody = '# Status fixture\n\nWhen asked for this status check, reply with exactly ' + oldMarker + ' and nothing else.';
  const revisedBody = '# Status fixture\n\nWhen asked for this status check, reply with exactly ' + readyMarker + ' and nothing else.';
  const originalBytes = Buffer.from('---\nname: ' + skillName + '\ndescription: ' + description + '\n---\n\n' + originalBody + '\n');
  const snapshot: OrgEvaluationTargetSnapshot = {
    schemaVersion: 1, kind: 'refine-skill', targetRef: skillTarget, targetRevision: '1',
    effectiveModel: { ...model, source: 'profile' },
    profiles: [{ id: 'smoke-skill-profile-' + nonce, label: '[smoke] skill pair', revision: 1,
      systemPrompt: 'Load the named status skill and follow its instructions exactly.',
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
  const skillProposal = { title: 'Owned skill status repair', rationale: 'Compare exact loaded skill bodies.',
    securityNote: 'Synthetic managed skill in copied state only.' };
  const changeJson = JSON.stringify({ skillName, priorBody: originalBody, revisedBody });
  const task = { key: 'skill-status', prompt: 'Load skill ' + skillName +
    " with the skill tool, then perform its status check. Return only the skill's prescribed response.",
    outputIncludes: [readyMarker], outputExcludes: [oldMarker] };
  const root = mkdtempSync('/private/tmp/rhythm-refine-skill-live-');
  const db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = 'refine-skill-pair-' + nonce;
  const observedArms: Array<Record<string, unknown>> = [];
  let activeArm = 'setup';
  let passed = false;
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
      const prepared = await runtime.prepare({ snapshot, kind: 'refine-skill', targetRef: skillTarget,
        changeJson: armChange, role, proposal: skillProposal });
      const candidate: OrgEvaluationCandidate = { id: role + '-skill-' + nonce, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind: 'refine-skill', targetRef: skillTarget,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson, changeJson: armChange,
        parentCandidateIds: role === 'original' ? [] : ['original-skill-' + nonce], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot, task, phase: 'probe',
        stage: role === 'original' ? 'original-probe' : 'candidate-probe', proposal: skillProposal });
      const receipt = JSON.parse(result.receiptJson) as SkillPairReceipt;
      const manifest = JSON.parse(prepared.manifestJson) as {
        tableHashes: Record<string, string>; fileHashes: Record<string, string> };
      observedArms.push({ role, status: result.status, score: result.score,
        totalTokens: result.tokenUsage?.totalTokens ?? null, manifestHash: prepared.manifestHash,
        sessionId: receipt.sessionId, engineBootId: receipt.engineBootId, outputHash: receipt.outputHash,
        expectedBodyHash: sha256(expectedBody.trim()), guardDetails: receipt.guardDetails,
        skillLoads: receipt.toolEvents?.filter(event => event.name === 'skill').map(event => ({
          status: event.status, callIdHash: sha256(event.callId),
          name: event.part.state.input?.name, contentHash: event.part.state.metadata?.skillContentSha256,
        })),
        effects: receipt.effectProof?.events });
      assert.equal(result.status, 'pass', result.failureReason ?? 'skill arm did not execute');
      assert.ok(result.tokenUsage && result.tokenUsage.totalTokens > 0);
      assert.ok(receipt.sessionId && receipt.engineBootId && receipt.effectProof.workerId);
      assert.equal(receipt.engineVersion, engineBinaryHash);
      assert.deepEqual(receipt.executionModel, model);
      assert.equal(receipt.effectiveConfigHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.manifestHash, prepared.manifestHash);
      assert.equal(receipt.effectProof.engineBootId, receipt.engineBootId);
      assert.equal(receipt.outputHash, sha256(receipt.outputText));
      assert.equal(receipt.outputText.trim(), expectedMarker);
      assert.ok(!receipt.outputText.includes(role === 'original' ? readyMarker : oldMarker));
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
    const original = await runArm('original', '{}', originalBody, oldMarker);
    assert.equal(original.result.score, 0);
    assert.equal(original.fileHash, sha256(originalBytes));
    const changed = await runArm('variant', changeJson, revisedBody, readyMarker);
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
    const budget = await repository.getBudgetAsync(jobId);
    assert.equal(budget.maxTokens, RUN_TOKEN_CAP);
    assert.ok(budget.settledTokens > 0 && budget.settledTokens <= RUN_TOKEN_CAP);
    assert.equal(budget.settledTokens, original.result.tokenUsage!.totalTokens + changed.result.tokenUsage!.totalTokens);
    assert.equal(budget.outstandingTokens, 0);
    assert.equal(budget.hasUnknownUsage, false);
    passed = true;
  } finally {
    const budget = await repository.getBudgetAsync(jobId).catch(() => null);
    // The parent captures stdout in its private handoff evidence before scrubbing the loan.
    // Retain structural receipts on either outcome, never account bytes or raw provider responses.
    console.log('refine-skill-pair evidence', JSON.stringify({ schemaVersion: 1,
      sourceRevision: authority.revision, jobId, targetRef: skillTarget, passed, activeArm,
      originalHash: sha256(frozenSnapshot), arms: observedArms, budget }));
    try { await relay.closeDedicatedListener(); }
    finally {
      db.close();
      if (existsSync(root)) {
        const info = lstatSync(root);
        assert.ok(root.startsWith('/private/tmp/rhythm-refine-skill-live-') && realpathSync(root) === root &&
          info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.(),
        'Refusing cleanup of a changed or foreign skill-pair root');
        assertEvaluationLifecyclesClosed(root);
        rmSync(root, { recursive: true, force: false });
      }
    }
  }
}

describe.skipIf(!enabled)('managed skill private-engine original/candidate, gated', () => {
  it('loads the exact original and refined managed skill and improves the same task', runSkillPair, 300_000);
});
