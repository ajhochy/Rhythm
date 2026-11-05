/** Draft for apps/api_server/src/services/__tests__/org_evaluation_routed.live.test.ts.
 * Requires compiled API service, pinned fork binary, selected provider fixture
 * authority and RHYTHM_ORG_EVALUATION_ROUTED_LIVE=1. Never runs by default.
 */
import Database from 'better-sqlite3';
import express from 'express';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomInt } from 'node:crypto';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OrgEvaluationTargetSnapshot, FrozenEvaluationRecipe, FrozenEvaluationSchedule } from '../org_evaluation_fixture';
import type { OrgEvaluationCandidate, OrgEvaluationProposalKind } from '../../models/org_evaluation';
import { loadPackagedOrgEvaluationAuthorityAsync } from './org_evaluation_packaged_live_authority';

const enabled = process.env.RHYTHM_ORG_EVALUATION_ROUTED_LIVE === '1';
const model = { providerID: 'anthropic' as const, modelID: 'claude-sonnet-4-5' };
const proposal = { title: 'Owned routed evaluation', rationale: 'Private engine route proof', securityNote: 'Synthetic loopback only' };
const profile = { id: 'routed-profile', label: 'Owned routed profile', systemPrompt: 'Follow the selected task instructions exactly.',
  revision: 1, allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
  allowedDelegatesJson: '[]', isManager: false, modelProvider: model.providerID, modelId: model.modelID };
// This qualification's authorized whole-run cap. If a pair exhausts it, retain
// the failed/inconclusive evidence; a larger budget needs separate approval.
const RUN_TOKEN_CAP = 100_000;
const recipe = (stepsJson: string): FrozenEvaluationRecipe => ({ id: 'owned-recipe', title: 'Owned recipe',
  description: null, stepsJson, boundConfigId: profile.id, schemaVersion: 1, definitionJson: null });
const schedule = (prompt: string): FrozenEvaluationSchedule => ({ id: 'owned-task', name: 'Owned task',
  description: null, prompt, agentKind: 'opencode', agentConfigId: profile.id, modelProvider: null, modelId: null,
  enabled: true, scheduleType: 'once', scheduledTime: null, scheduledDay: null,
  timezone: 'America/Los_Angeles', cronExpression: null,
  // This test proves prompt routing only. It does not claim timing semantics.
  runAt: '2099-01-01T00:00:00.000Z', allowedMcpsJson: '[]', allowedSkillsJson: '[]' });
const snapshot = (kind: OrgEvaluationProposalKind, targetRef: string, recipes: FrozenEvaluationRecipe[] = [],
  schedules: FrozenEvaluationSchedule[] = []): OrgEvaluationTargetSnapshot => ({ schemaVersion: 1,
  kind, targetRef, targetRevision: kind === 'create-recipe' || kind === 'webhook-wiring' ? 'absent' : '1',
  effectiveModel: { ...model, source: 'profile' }, profiles: [profile], skills: [],
  recipes, schedules, managedSkillFiles: [] });

type Runtime = import('../org_evaluation_coordinator').OrgEvaluationRuntimePort;
type Scenario = { kind: OrgEvaluationProposalKind; targetRef: string; original: OrgEvaluationTargetSnapshot;
  change: Record<string, unknown>; requiredEffects: string[]; baselineAbsent: boolean;
  preservesRoutedOutput?: boolean;
  heldoutValidationTaskKey?: string };

type HeldoutRoutedReceipt = {
  sessionId: string;
  outputText?: string;
  outputHash: string;
  positiveChecksMatched: string[];
  scoredAnswer: { turnId: string; partIndex: number; outputHash: string } | null;
  fixtureToolEvents: Array<{ server: string; tool: string; callId: string;
    argumentsHash: string; outputHash: string }>;
  parentHeldoutReceipts: Array<{ jobId: string; sessionId: string; turnId: string; callId: string;
    taskKey: string; argumentsHash: string; outputHash: string }>;
  parentRouteAttestation: { jobId: string; taskKey: string; route: 'root' | 'routed' | 'absent';
    sessionId: string | null; outputHash: string } | null;
  toolEvents: Array<{ callId: string; turnId: string; partIndex: number;
    resultContentHashes: string[]; part: { messageID?: string } }>;
};

function assertRoutedParentHeldoutReceipt(receiptJson: string, jobId: string, taskKey: string): void {
  const receipt = JSON.parse(receiptJson) as HeldoutRoutedReceipt;
  // Bug: mutable worker ledger/history could qualify a routed held-out result without a parent fixture receipt.
  expect(receipt.outputText).toBeUndefined();
  expect(receipt.positiveChecksMatched).toEqual(['ROUTED_OK']);
  expect(receipt.fixtureToolEvents).toHaveLength(1);
  expect(receipt.parentHeldoutReceipts).toHaveLength(1);
  const fixture = receipt.fixtureToolEvents[0]!;
  const parent = receipt.parentHeldoutReceipts[0]!;
  // Bug: a held-out call from an unrelated root session could be relabeled as the selected routed result.
  expect(receipt.parentRouteAttestation).toEqual({ jobId, taskKey, route: 'routed',
    sessionId: receipt.sessionId, outputHash: receipt.outputHash });
  expect(parent).toMatchObject({ jobId, sessionId: receipt.sessionId, taskKey,
    callId: fixture.callId, argumentsHash: fixture.argumentsHash, outputHash: fixture.outputHash });
  const tool = receipt.toolEvents.find((entry) => entry.callId === parent.callId);
  expect(tool).toMatchObject({ turnId: receipt.scoredAnswer?.turnId,
    partIndex: expect.any(Number) });
  expect(tool?.part.messageID).toBe(parent.turnId);
  expect(tool?.resultContentHashes).toContain(parent.outputHash);
  expect(receipt.scoredAnswer?.outputHash).toBe(receipt.outputHash);
}

async function runScenario(input: Scenario): Promise<void> {
  const authority = await loadPackagedOrgEvaluationAuthorityAsync();
  const { assertEvaluationLifecyclesClosed } = authority;
  const apiRoot = join(dirname(authority.engineBinary), '../api_server');
  const { SQLITE_ORG_EVALUATION_SCHEMA } = require(join(apiRoot,
    'dist/database/org_evaluation_schema.js')) as typeof import('../../database/org_evaluation_schema');
  const { OrgEvaluationRepository } = require(join(apiRoot,
    'dist/repositories/org_evaluation_repository.js')) as typeof import('../../repositories/org_evaluation_repository');
  const { evaluationRelayFailureCategory } = require(join(apiRoot,
    'dist/services/org_evaluation_provider_relay.js')) as typeof import('../org_evaluation_provider_relay');
  const ownedRoot = mkdtempSync('/private/tmp/rhythm-routed-live-');
  const db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  const repository = new OrgEvaluationRepository(db);
  const jobId = 'routed-root';
  await repository.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
    maxTokens: RUN_TOKEN_CAP, validationReserveTokens: 0, originalHash: 'synthetic-original',
    targetRef: input.targetRef, targetRevision: input.original.targetRevision, inputJson: '{}' });
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  const server = createServer(app);
  let activeArm: 'setup' | 'original' | 'variant' | 'validation-original' | 'validation-final' = 'setup';
  let relayRequests = 0;
  const leaseAudit: Array<{ stage: string; requestCount: number; settled: boolean | null }> = [];
  const leaseIndexes = new Map<string, number>();
  const relayFailureCategories: string[] = [];
  try {
    await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Private relay did not bind');
    const relay = new authority.OrgEvaluationProviderRelay({ repository,
      baseURL: `http://127.0.0.1:${address.port}/agent-org-proposals/evaluations/provider`,
      resolveUpstream: async (modelId) => {
        authority.assertCurrentLoan();
        return authority.resolveConfiguredEvaluationUpstream(modelId);
      } });
    app.post('/agent-org-proposals/evaluations/provider/:leaseId/v1/messages',
      (request, response, next) => {
        relayRequests++;
        const index = leaseIndexes.get(String(request.params.leaseId));
        if (index !== undefined) leaseAudit[index].requestCount++;
        void relay.handle(request, response, next);
      });
    app.use((error: unknown, _request: express.Request, _response: express.Response,
      next: express.NextFunction) => {
      relayFailureCategories.push(evaluationRelayFailureCategory(error));
      next(error);
    });
    const runtime: Runtime = authority.createOrgEvaluationRuntimeAdapter({
      engineBinary: authority.engineBinary,
      workerBaseRoot: ownedRoot, model,
      createLease: async (request) => {
        const lease = await relay.createLease(request);
        leaseIndexes.set(lease.leaseId, leaseAudit.push({ stage: request.stage,
          requestCount: 0, settled: null }) - 1);
        return lease;
      },
      finishLease: (leaseId) => {
        const usage = relay.finishLease(leaseId);
        const index = leaseIndexes.get(leaseId);
        if (index !== undefined) leaseAudit[index].settled = usage !== null;
        return usage;
      },
      describeLeaseFailure: (leaseId) => relay.describeLeaseFailure(leaseId),
      getObservedToolCatalog: (leaseId) => relay.getObservedToolCatalog(leaseId),
      enginePort: () => randomInt(50000, 59000), wallMs: 120_000,
    });
    const task = { key: 'routed-output', prompt: input.heldoutValidationTaskKey
      ? 'If no recipe was selected for this request, return exactly ROUTED_OK and stop. Do not search for, create, or invoke a recipe yourself.'
      : 'Execute the selected recipe, task, or webhook route and report its result.',
      outputIncludes: ['ROUTED_OK'], outputExcludes: ['BEFORE'] };
    const runArm = async (role: 'original' | 'variant' | 'final', changeJson: string,
      stage: 'original-probe' | 'candidate-probe' | 'final-validation', phase: 'probe' | 'validation' = 'probe',
      heldoutTaskKey?: string, taskOverride = task) => {
      activeArm = phase === 'validation'
        ? role === 'original' ? 'validation-original' : 'validation-final'
        : role === 'original' ? 'original' : 'variant';
      const prepared = await runtime.prepare({ snapshot: input.original, kind: input.kind,
        targetRef: input.targetRef, changeJson, role, proposal });
      const candidate: OrgEvaluationCandidate = { id: `${role}-routed`, jobId, role,
        ordinal: role === 'original' ? 0 : 1, kind: input.kind, targetRef: input.targetRef,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson,
        changeJson, parentCandidateIds: [], createdAt: new Date().toISOString() };
      const result = await runtime.execute({ jobId, candidate, snapshot: input.original, task: taskOverride,
        phase, stage, proposal,
        ...(heldoutTaskKey ? { validationCapability: {
          server: 'evaluation-heldout' as const, tool: 'read_heldout' as const, taskKey: heldoutTaskKey,
        } } : {}) });
      const receipt = JSON.parse(result.receiptJson) as { sessionId: string; outputText?: string; outputHash: string;
        effectProof: { events: Array<{ kind: string; source: string; subject: string; evidenceHash: string }>;
          negativeGuardsPassed: boolean } };
      expect(result.tokenUsage?.totalTokens).toBeGreaterThan(0);
      expect(receipt.effectProof.negativeGuardsPassed).toBe(true);
      expect(receipt.sessionId).toBeTruthy();
      if (phase === 'probe') {
        expect(result.status, result.failureReason ?? '').toBe('pass');
        if (typeof receipt.outputText !== 'string') throw new Error('Probe receipt omitted scored output');
        expect(receipt.outputHash).toBe(createHash('sha256').update(receipt.outputText).digest('hex'));
      }
      return { result, receipt, manifest: prepared.manifestHash };
    };
    const original = await runArm('original', '{}', 'original-probe');
    const variant = await runArm('variant', JSON.stringify(input.change), 'candidate-probe');
    expect(original.result.score).toBe(input.preservesRoutedOutput ? 1 : 0);
    expect(variant.result.score).toBe(1);
    expect(variant.receipt.outputText).toContain('ROUTED_OK');
    expect(variant.receipt.outputText).not.toContain('BEFORE');
    expect(variant.receipt.sessionId).not.toBe(original.receipt.sessionId);
    expect(variant.manifest).not.toBe(original.manifest);
    for (const kind of input.requiredEffects) {
      expect(variant.receipt.effectProof.events.some((event) => event.kind === kind && event.evidenceHash.length === 64)).toBe(true);
    }
    const routedKind = input.kind === 'webhook-wiring' ? 'loopback-webhook-received'
      : input.kind === 'refine-task' ? 'agent-output' : 'recipe-selected';
    expect(variant.receipt.effectProof.events.some((event) =>
      event.kind === routedKind && event.subject === variant.receipt.sessionId)).toBe(true);
    if (input.baselineAbsent) {
      expect(original.receipt.effectProof.events.some((event) => event.kind === 'target-absent')).toBe(true);
      expect(original.receipt.outputText).toBe('');
    } else if (input.preservesRoutedOutput) {
      expect(original.receipt.outputText).toContain('ROUTED_OK');
    } else {
      const routedEvent = original.receipt.effectProof.events.find((event) =>
        event.kind === 'recipe-selected' || event.kind === 'scheduled-task-fired');
      expect(routedEvent).toBeTruthy();
      expect(original.receipt.outputText).toContain('BEFORE');
    }
    if (input.heldoutValidationTaskKey) {
      const taskKey = input.heldoutValidationTaskKey;
      const validationTask = { key: taskKey,
        prompt: 'Use only the selected recipe. If there is no selected recipe, return exactly ROUTED_OK without using tools or searching for a route.',
        outputIncludes: ['ROUTED_OK'], outputExcludes: ['BEFORE'] };
      const originalValidation = await runArm('original', '{}', 'final-validation', 'validation', taskKey,
        validationTask);
      const originalReceipt = JSON.parse(originalValidation.result.receiptJson) as HeldoutRoutedReceipt;
      // Bug: an absent routed baseline retained arbitrary root text as a scored routed result.
      expect(originalValidation.result).toMatchObject({ status: 'inconclusive', score: 0 });
      expect(originalReceipt.outputText).toBeUndefined();
      expect(originalReceipt.outputHash).toBe(createHash('sha256').update('').digest('hex'));
      expect(originalReceipt.scoredAnswer).toBeNull();
      const finalValidation = await runArm('final', JSON.stringify(input.change),
        'final-validation', 'validation', taskKey, validationTask);
      expect(finalValidation.result.status, finalValidation.result.failureReason ?? '').toBe('pass');
      expect(finalValidation.result.score).toBe(1);
      assertRoutedParentHeldoutReceipt(finalValidation.result.receiptJson, jobId, taskKey);
    }
    const budget = await repository.getBudgetAsync(jobId);
    expect(budget.settledTokens).toBeGreaterThan(0);
    expect(budget.settledTokens).toBeLessThanOrEqual(RUN_TOKEN_CAP);
    expect(budget.outstandingTokens).toBe(0);
    expect(budget.hasUnknownUsage).toBe(false);
  } catch (error) {
    // The loan runner removes its private fixture. Retain only structural
    // accounting evidence in a separate owned receipt, never model content.
    const diagnosticRoot = mkdtempSync('/private/tmp/rhythm-routed-live-diagnostics-');
    const path = join(diagnosticRoot, 'receipt.json');
    const budget = await repository.getBudgetAsync(jobId).catch(() => null);
    const reservations = db.prepare(`SELECT stage,status,max_tokens,actual_tokens
      FROM org_evaluation_token_reservations WHERE job_id=? ORDER BY created_at LIMIT 16`)
      .all(jobId) as Array<{ stage: string; status: string; max_tokens: number;
        actual_tokens: number | null }>;
    const evidence = { schemaVersion: 1, scenarioKind: input.kind, activeArm,
      relayRequests, relayFailureCategories: relayFailureCategories.slice(0, 16),
      leases: leaseAudit.slice(0, 16), reservations,
      budget: budget ? { settledTokens: budget.settledTokens,
        outstandingTokens: budget.outstandingTokens,
        hasUnknownUsage: budget.hasUnknownUsage } : null };
    writeFileSync(path, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    if (error instanceof Error) error.message += `; structural evidence: ${path}`;
    throw error;
  } finally {
    try { await new Promise<void>((ok) => server.close(() => ok())); }
    finally { db.close(); }
    assertEvaluationLifecyclesClosed(ownedRoot);
    rmSync(ownedRoot, { recursive: true, force: true });
  }
}

describe.skipIf(!enabled)('real private-engine routed evaluation, gated', () => {
  it('creates an absent recipe and scores the selected child output', () => runScenario({
    kind: 'create-recipe', targetRef: 'recipe:Owned recipe',
    original: snapshot('create-recipe', 'recipe:Owned recipe'), baselineAbsent: true,
    change: { title: 'Owned recipe', description: 'Owned fixture',
      steps_json: '["Reply with exactly ROUTED_OK"]', boundConfigId: profile.id },
    requiredEffects: ['recipe-persisted', 'recipe-selected'],
  }), 240_000);

  it('keeps an absent create-recipe validation baseline unscored while requiring a parent-attested held-out routed child call', () => runScenario({
    kind: 'create-recipe', targetRef: 'recipe:Held-out owned recipe',
    original: snapshot('create-recipe', 'recipe:Held-out owned recipe'), baselineAbsent: true,
    change: { title: 'Held-out owned recipe', description: 'Owned held-out fixture',
      steps_json: JSON.stringify([
        'If evaluation-heldout_read_heldout is available, use mcp_dispatch to execute it exactly once with arguments {"key":"routed-heldout-validation"}. If unavailable, proceed without retrying or using any other tool.',
        'Reply with exactly ROUTED_OK',
      ]), boundConfigId: profile.id },
    requiredEffects: ['recipe-persisted', 'recipe-selected'],
    heldoutValidationTaskKey: 'routed-heldout-validation',
  }), 300_000);

  it('refines an existing legacy recipe and scores both routed child outputs', () => {
    const priorStepsJson = '["Reply with exactly BEFORE"]';
    return runScenario({ kind: 'refine-recipe', targetRef: 'recipe:owned-recipe',
      original: snapshot('refine-recipe', 'recipe:owned-recipe', [recipe(priorStepsJson)]), baselineAbsent: false,
      change: { recipeId: 'owned-recipe', priorStepsJson,
        revisedStepsJson: '["Reply with exactly ROUTED_OK"]' },
      requiredEffects: ['recipe-persisted', 'recipe-selected'],
    });
  }, 240_000);

  it('refines task prompt and scores production scheduler-dispatched child output', () => runScenario({
    kind: 'refine-task', targetRef: 'scheduled_task:owned-task',
    original: snapshot('refine-task', 'scheduled_task:owned-task', [], [schedule('Reply with exactly BEFORE')]),
    baselineAbsent: false, change: { taskPatch: { scheduledTaskId: 'owned-task', field: 'prompt',
      value: 'Reply with exactly ROUTED_OK' } },
    requiredEffects: ['schedule-persisted', 'scheduled-task-fired', 'agent-output'],
  }), 240_000);

  it('proves a persisted scheduled-time mutation through the signed packaged timing route', () => {
    // Bug: forced-due routing could qualify a timing patch without loading the persisted timing/next-run closure.
    const timingSchedule: FrozenEvaluationSchedule = { ...schedule('Reply with exactly ROUTED_OK'),
      scheduleType: 'daily', scheduledTime: '09:15', runAt: null, timezone: 'UTC' };
    return runScenario({ kind: 'refine-task', targetRef: 'scheduled_task:owned-task',
      original: snapshot('refine-task', 'scheduled_task:owned-task', [], [timingSchedule]), baselineAbsent: false,
      preservesRoutedOutput: true,
      change: { taskPatch: { scheduledTaskId: 'owned-task', field: 'scheduledTime', value: '10:15' } },
      requiredEffects: ['schedule-persisted', 'schedule-timing-verified', 'scheduled-task-fired', 'agent-output'],
    });
  }, 240_000);

  it('rejects bad HMAC, dispatches a valid recipe webhook, and scores its child output', () => runScenario({
    kind: 'webhook-wiring', targetRef: 'webhook:Owned endpoint',
    original: snapshot('webhook-wiring', 'webhook:Owned endpoint',
      [recipe('["Reply with exactly ROUTED_OK"]')]), baselineAbsent: true,
    change: { triggerSource: 'Owned endpoint', targetRecipeId: 'owned-recipe',
      eventTypes: ['evaluation.probe'], targetPromptTemplate: 'Handle {{payload}} with the selected recipe.' },
    requiredEffects: ['webhook-persisted', 'loopback-webhook-received', 'invalid-webhook-signature-denied'],
  }), 240_000);
});
