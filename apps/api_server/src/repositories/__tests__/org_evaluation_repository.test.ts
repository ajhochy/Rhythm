import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SQLITE_ORG_EVALUATION_SCHEMA } from '../../database/org_evaluation_schema';
import { requiredEffectEvidence } from '../../models/org_evaluation_effect_evidence';
import { OrgEvaluationRepository } from '../org_evaluation_repository';

const JOB_ID = 'qualification-gate-job';
const HASH = 'a'.repeat(64);
const timestamp = '2026-10-23T00:00:00.000Z';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const usage = { totalTokens: 5, inputTokens: 3, outputTokens: 2, cacheReadTokens: null, reasoningTokens: null };
const heldOutTask = {
  key: 'held-fixture-case',
  prompt: 'Summarize the selected service items with ACTIONS. Call evaluation-heldout_read_heldout first.',
  outputIncludes: ['ACTIONS'],
  outputExcludes: [],
};
const heldOutFixtureHash = digest(JSON.stringify({ key: heldOutTask.key, prompt: heldOutTask.prompt }));
const readFixtureArgumentsHash = digest(JSON.stringify({ key: 'request' }));
const readHeldOutArgumentsHash = digest(JSON.stringify({ key: heldOutTask.key }));
const fixtureReadEvent = (outputHash: string) => ({
  type: 'tool', name: 'mcp_dispatch', status: 'completed', callId: 'read-fixture', outputHash: null,
  resultContentHashes: [outputHash], evidenceHash: HASH,
  dispatch: { family: 'mcp', action: 'execute', name: 'evaluation-fixture_read_fixture', argumentsHash: readFixtureArgumentsHash },
});
const heldOutReadEvent = (callId = 'read-heldout', outputHash = HASH) => ({
  server: 'evaluation-heldout', tool: 'read_heldout', callId,
  argumentsHash: readHeldOutArgumentsHash, outputHash,
});
const heldOutToolEvent = (callId = 'read-heldout', partIndex = 1, outputHash = HASH) => ({
  type: 'tool', name: 'mcp_dispatch', status: 'completed', callId, outputHash: null,
  resultContentHashes: [outputHash], evidenceHash: HASH, turnId: 'validation-turn', partIndex,
  dispatch: { family: 'mcp', action: 'execute', name: 'evaluation-heldout_read_heldout',
    argumentsHash: readHeldOutArgumentsHash },
});

let db: Database.Database;
let repository: OrgEvaluationRepository;

type GraphOptions = {
  kind?: 'refine-config' | 'create-recipe' | 'webhook-wiring';
  targetRef?: string;
  absentOriginal?: boolean;
  missingFinalEffects?: boolean;
  missingFinalUsage?: boolean;
  frozenProbes?: Array<{ key: string; prompt: string }>;
  validationTaskKey?: string;
  validationFixtureHash?: string;
  validationFixtureToolEvents?: unknown[];
  validationToolEvents?: unknown[];
  validationScoredAnswer?: unknown;
};

function insertCandidate(input: {
  id: string;
  role: 'original' | 'variant' | 'composition' | 'final';
  ordinal: number;
  kind: 'refine-config' | 'create-recipe' | 'webhook-wiring';
  targetRef: string;
  changeJson: string;
  parentIds?: string[];
  compositionParts?: unknown[];
}) {
  const effectiveConfigJson = '{"profile":"frozen"}';
  db.prepare(`INSERT INTO org_evaluation_candidates
    (id, job_id, role, ordinal, kind, target_ref, config_hash, effective_config_json, change_json,
     parent_candidate_ids_json, composition_parts_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(input.id, JOB_ID, input.role, input.ordinal, input.kind, input.targetRef,
      digest(effectiveConfigJson), effectiveConfigJson,
      input.changeJson, JSON.stringify(input.parentIds ?? []), JSON.stringify(input.compositionParts ?? []), timestamp);
}

function insertResult(input: {
  id: string;
  candidateId: string;
  phase: 'probe' | 'validation';
  taskKey: string;
  score: number | null;
  status?: 'pass' | 'fail' | 'inconclusive';
  missingEffects?: boolean;
  missingUsage?: boolean;
  taskFixtureHash?: string;
  fixtureToolEvents?: unknown[];
  toolEvents?: unknown[];
  scoredAnswer?: unknown;
  effectKinds?: readonly string[];
  effectSubject?: string;
}) {
  const effectiveConfigHash = digest('{"profile":"frozen"}');
  const receipt = {
    sessionId: `${input.candidateId}-${input.phase}`,
    engineVersion: 'engine-1',
    taskFixtureHash: input.taskFixtureHash ?? HASH,
    effectiveConfigHash,
    toolEvents: input.toolEvents ?? [],
    fixtureToolEvents: input.fixtureToolEvents ?? [],
    ...(input.scoredAnswer === undefined ? {} : { outputHash: HASH, scoredAnswer: input.scoredAnswer }),
    ...(input.missingEffects ? {} : {
      effectProof: {
        manifestHash: effectiveConfigHash,
        negativeGuardsPassed: true,
        workerId: 'worker-1',
        workerRootHash: HASH,
        engineBootId: 'engine-1',
        events: (input.effectKinds ?? ['profile-projected', 'agent-output']).map((kind) => ({
          kind, source: 'worker-file', subject: input.effectSubject ?? 'agent_config:target', evidenceHash: HASH,
        })),
      },
    }),
  };
  const receiptJson = JSON.stringify(receipt);
  db.prepare(`INSERT INTO org_evaluation_results
    (id, job_id, candidate_id, phase, task_key, receipt_hash, receipt_json, status, score,
     token_usage_json, failure_reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
    .run(input.id, JOB_ID, input.candidateId, input.phase, input.taskKey, digest(receiptJson), receiptJson,
      input.status ?? 'pass', input.score, input.missingUsage ? null : JSON.stringify(usage), timestamp);
}

function seedGraph(options: GraphOptions = {}) {
  const kind = options.kind ?? 'refine-config';
  const targetRef = options.targetRef ?? 'agent_config:target';
  const candidateEffects = requiredEffectEvidence(kind);
  const originalEffects = options.absentOriginal ? ['target-absent'] : candidateEffects;
  const validationTaskKey = options.validationTaskKey ?? heldOutTask.key;
  const validationFixtureHash = options.validationFixtureHash ?? heldOutFixtureHash;
  const validationFixtureToolEvents = options.validationFixtureToolEvents ?? [heldOutReadEvent()];
  const validationToolEvents = options.validationToolEvents ?? [heldOutToolEvent()];
  const validationScoredAnswer = options.validationScoredAnswer ?? {
    turnId: 'validation-turn', partIndex: 2, outputHash: HASH,
  };
  db.prepare(`INSERT INTO org_evaluation_jobs
    (id, source_audit_run_id, owner_user_id, status, max_tokens, validation_reserve_tokens,
     original_hash, target_ref, target_revision, input_json, created_at, updated_at)
    VALUES (?, NULL, 7, 'planning', 100, 20, ?, ?, 'revision-1', ?, ?, ?)`)
    .run(JOB_ID, HASH, targetRef, JSON.stringify({ candidateStrategy: 'alternatives-composition',
      probes: options.frozenProbes ?? [{ key: 'candidate-case', prompt: 'Evaluate the candidate behavior.' }],
      validation: [heldOutTask] }), timestamp, timestamp);

  const parts = [{ sourceCandidateId: 'variant-alpha', changePath: '/prompt', sourceFragment: 'alpha',
    retained: true, reason: 'The isolated worker improved the task', evidenceResultIds: ['variant-alpha-probe'] }];
  insertCandidate({ id: 'original', role: 'original', ordinal: 0, kind, targetRef, changeJson: '{"prompt":"baseline"}' });
  insertCandidate({ id: 'variant-alpha', role: 'variant', ordinal: 1, kind, targetRef, changeJson: '{"prompt":"alpha"}' });
  insertCandidate({ id: 'variant-beta', role: 'variant', ordinal: 2, kind, targetRef, changeJson: '{"prompt":"beta"}' });
  insertCandidate({ id: 'composition', role: 'composition', ordinal: 10, changeJson: '{"prompt":"alpha"}',
    kind, targetRef, parentIds: ['variant-alpha', 'variant-beta'], compositionParts: parts });
  insertCandidate({ id: 'final', role: 'final', ordinal: 11, changeJson: '{"prompt":"alpha"}',
    kind, targetRef, parentIds: ['composition'], compositionParts: parts });

  insertResult({ id: 'original-probe', candidateId: 'original', phase: 'probe', taskKey: 'candidate-case',
    score: options.absentOriginal ? 0 : 0.2, effectKinds: originalEffects, effectSubject: targetRef });
  insertResult({ id: 'variant-alpha-probe', candidateId: 'variant-alpha', phase: 'probe', taskKey: 'candidate-case',
    score: 0.8, effectKinds: candidateEffects, effectSubject: targetRef });
  insertResult({ id: 'variant-beta-probe', candidateId: 'variant-beta', phase: 'probe', taskKey: 'candidate-case',
    score: 0.7, effectKinds: candidateEffects, effectSubject: targetRef });
  insertResult({ id: 'composition-probe', candidateId: 'composition', phase: 'probe', taskKey: 'candidate-case',
    score: 0.8, effectKinds: candidateEffects, effectSubject: targetRef });
  insertResult({ id: 'original-validation', candidateId: 'original', phase: 'validation', taskKey: validationTaskKey,
    status: options.absentOriginal ? 'inconclusive' : 'pass', score: options.absentOriginal ? 0 : 0.2,
    taskFixtureHash: validationFixtureHash,
    fixtureToolEvents: options.absentOriginal ? [] : validationFixtureToolEvents,
    toolEvents: options.absentOriginal ? [] : validationToolEvents,
    scoredAnswer: options.absentOriginal ? undefined : validationScoredAnswer,
    effectKinds: originalEffects, effectSubject: targetRef });
  insertResult({ id: 'final-validation', candidateId: 'final', phase: 'validation', taskKey: validationTaskKey,
    status: 'pass', score: 1,
    missingEffects: options.missingFinalEffects, missingUsage: options.missingFinalUsage,
    taskFixtureHash: validationFixtureHash, fixtureToolEvents: validationFixtureToolEvents, toolEvents: validationToolEvents,
    scoredAnswer: validationScoredAnswer, effectKinds: candidateEffects, effectSubject: targetRef });
}

async function qualify() {
  const job = await repository.getJobAsync(JOB_ID);
  return repository.updateJobAsync(JOB_ID, job!.revision, { status: 'qualified', finalCandidateId: 'final' });
}

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
  repository = new OrgEvaluationRepository(db);
});

afterEach(() => db.close());

describe('org evaluation qualification repository gate', () => {
  // Bug: a direct persisted receipt without isolated effect proof bypassed addResultAsync and qualified anyway.
  it('withholds a final whose persisted receipt lacks required isolated effects', async () => {
    seedGraph({ missingFinalEffects: true });

    await expect(qualify()).rejects.toThrow(/isolated effect proof/i);
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'planning', qualifiedProposalId: null });
  });

  // Bug: an incomplete persisted receipt without measured provider usage qualified on the read path.
  it('withholds a final whose persisted receipt lacks measured provider usage', async () => {
    seedGraph({ missingFinalUsage: true });

    await expect(qualify()).rejects.toThrow(/measured token usage/i);
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'planning', qualifiedProposalId: null });
  });

  // Bug: normal composition could qualify after every arm omitted a frozen probe.
  it('withholds a normal composition missing a frozen probe across every requisite arm', async () => {
    seedGraph({ frozenProbes: [
      { key: 'candidate-case', prompt: 'Evaluate the candidate behavior.' },
      { key: 'omitted-case', prompt: 'Evaluate the second frozen behavior.' },
    ] });

    await expect(qualify()).rejects.toThrow('Every normal evaluation arm needs every frozen probe result');
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'planning', qualifiedProposalId: null });
  });

  // Bug: forged persisted rows could substitute a guessable task for the frozen held-out validation fixture.
  it('withholds a final whose validation rows omit the frozen held-out task key', async () => {
    seedGraph({ validationTaskKey: 'guessable-case' });

    await expect(qualify()).rejects.toThrow('Final validation lacks frozen independent task keys');
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'planning', qualifiedProposalId: null });
  });

  // Bug: rows with the secret key could forge a matching fixture hash without reading the frozen fixture bytes.
  it('withholds validation rows whose shared fixture hash differs from the frozen held-out task', async () => {
    seedGraph({ validationFixtureHash: HASH });

    await expect(qualify()).rejects.toThrow('Final validation receipt does not bind the frozen held-out fixture');
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'planning', qualifiedProposalId: null });
  });

  // Bug: a forged fixture ledger entry could qualify without the completed permitted dispatch that produced it.
  it('withholds validation rows whose fixture evidence is not joined to the permitted read_fixture dispatch', async () => {
    seedGraph({ validationFixtureToolEvents: [{ tool: 'read_fixture', outputHash: heldOutFixtureHash }], validationToolEvents: [] });

    await expect(qualify()).rejects.toThrow('Final validation receipt lacks held-out fixture read evidence');
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'planning', qualifiedProposalId: null });
  });

  // Bug: validation trusted the evaluated profile's fixture scope instead of a separate held-out receipt.
  it('qualifies only validation receipts joined to the evaluation-heldout read in the scored answer turn', async () => {
    seedGraph({ validationFixtureToolEvents: [heldOutReadEvent()], validationToolEvents: [heldOutToolEvent()],
      validationScoredAnswer: { turnId: 'validation-turn', partIndex: 2, outputHash: HASH } });

    await expect(qualify()).resolves.toMatchObject({ status: 'qualified', finalCandidateId: 'final' });
  });

  // Bug: proven-absent create-recipe/webhook originals were treated as ordinary failed baselines, permanently blocking a fully proved final arm.
  it.each([
    { kind: 'create-recipe' as const, targetRef: 'recipe:New evaluation recipe' },
    { kind: 'webhook-wiring' as const, targetRef: 'webhook:New evaluation webhook' },
  ])('qualifies a proof-backed absent $kind original against an independently held-out final', async ({ kind, targetRef }) => {
    seedGraph({ kind, targetRef, absentOriginal: true });

    await expect(qualify()).resolves.toMatchObject({ status: 'qualified', finalCandidateId: 'final' });
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'qualified', finalCandidateId: 'final' });
  });

  // Bug: the legacy evaluation-fixture receipt could qualify without the isolated held-out capability.
  it('withholds legacy fixture receipts instead of treating them as held-out validation evidence', async () => {
    seedGraph({ validationFixtureToolEvents: [{ tool: 'read_fixture', outputHash: HASH }],
      validationToolEvents: [fixtureReadEvent(HASH)],
      validationScoredAnswer: { turnId: 'validation-turn', partIndex: 2, outputHash: HASH } });

    await expect(qualify()).rejects.toThrow('Final validation receipt lacks held-out fixture read evidence');
  });

  // Bug: a held-out tool call from an earlier turn could be reused to qualify a later scored answer.
  it('withholds a scored validation answer that precedes its matching held-out read', async () => {
    seedGraph({ validationFixtureToolEvents: [heldOutReadEvent()], validationToolEvents: [heldOutToolEvent('read-heldout', 2)],
      validationScoredAnswer: { turnId: 'validation-turn', partIndex: 1, outputHash: HASH } });

    await expect(qualify()).rejects.toThrow('Final validation receipt lacks held-out fixture read evidence');
  });

  // Bug: a root cap failure left a sibling provider lease reserved forever after the child was interrupted.
  it('settles abandoned sibling reservations as unknown and permits one safe late reconciliation', async () => {
    seedGraph();
    for (const id of ['active-child', 'cap-child']) await repository.createJobAsync({ id, budgetRootId: JOB_ID, sourceAuditRunId: null,
      ownerUserId: 7, maxTokens: 100, validationReserveTokens: 20, originalHash: HASH,
      targetRef: `agent_config:${id}`, targetRevision: 'revision-1', inputJson: '{}' });
    await repository.reserveTokensAsync({ jobId: 'active-child', reservationKey: 'in-flight',
      stage: 'candidate-probe', maxTokens: 70 });
    await expect(repository.reserveTokensAsync({ jobId: 'cap-child', reservationKey: 'over-cap',
      stage: 'candidate-probe', maxTokens: 11 })).resolves.toBeNull();
    await expect(repository.failBudgetRootAsync('cap-child', 'Whole-run evaluation token budget limit reached'))
      .resolves.toMatchObject({ id: JOB_ID, status: 'inconclusive', failureReason: 'Whole-run evaluation token budget limit reached' });
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'inconclusive' });
    expect(await repository.getJobAsync('active-child')).toMatchObject({ status: 'inconclusive' });
    expect(await repository.getJobAsync('cap-child')).toMatchObject({ status: 'inconclusive' });
    const abandoned = db.prepare(`SELECT status,actual_tokens,settled_at FROM org_evaluation_token_reservations
      WHERE job_id='active-child' AND reservation_key='in-flight'`).get() as Record<string, unknown>;
    expect(abandoned).toMatchObject({
      status: 'unknown', actual_tokens: null,
    });
    expect(abandoned.settled_at).toEqual(expect.any(String));
    expect(db.prepare("SELECT COUNT(*) AS count FROM org_evaluation_token_reservations WHERE status='reserved'").get())
      .toEqual({ count: 0 });
    expect(await repository.getBudgetAsync(JOB_ID)).toMatchObject({ settledTokens: 0, outstandingTokens: 70, hasUnknownUsage: true });
    const lateUsage = { totalTokens: 17, inputTokens: 12, outputTokens: 5, cacheReadTokens: null, reasoningTokens: null };
    await expect(repository.settleTokensAsync({ jobId: 'active-child', reservationKey: 'in-flight', usage: lateUsage }))
      .resolves.toMatchObject({ status: 'settled', actualTokens: 17 });
    expect(await repository.getBudgetAsync(JOB_ID)).toMatchObject({ settledTokens: 17, outstandingTokens: 0, hasUnknownUsage: false });
    await expect(repository.settleTokensAsync({ jobId: 'active-child', reservationKey: 'in-flight', usage: lateUsage }))
      .resolves.toMatchObject({ status: 'settled', actualTokens: 17 });
    await expect(repository.settleTokensAsync({ jobId: 'active-child', reservationKey: 'in-flight', usage: {
      ...lateUsage, totalTokens: 18, inputTokens: 13,
    } })).rejects.toThrow('Settlement key reused with different usage');
    await expect(repository.failBudgetRootAsync(JOB_ID, 'A later retry must not overwrite the first terminal reason'))
      .resolves.toMatchObject({ status: 'inconclusive', failureReason: 'Whole-run evaluation token budget limit reached' });
  });

  // Bug: an interrupted provider call terminalized its root but left sibling evaluations falsely active.
  it('closes active siblings after an interrupted call preserves the root accounting failure', async () => {
    seedGraph();
    for (const id of ['interrupted-child', 'sibling-child']) {
      await repository.createJobAsync({ id, budgetRootId: JOB_ID, sourceAuditRunId: null, ownerUserId: 7,
        maxTokens: 100, validationReserveTokens: 20, originalHash: HASH,
        targetRef: `agent_config:${id}`, targetRevision: 'revision-1', inputJson: '{}' });
    }
    await repository.reserveTokensAsync({ jobId: 'interrupted-child', reservationKey: 'lost-provider-receipt',
      stage: 'candidate-probe', maxTokens: 10 });
    await repository.settleTokensAsync({ jobId: 'interrupted-child', reservationKey: 'lost-provider-receipt', usage: null });

    await expect(repository.failBudgetRootAsync('interrupted-child', 'A later cleanup must not overwrite provider accounting'))
      .resolves.toMatchObject({ status: 'inconclusive', failureReason: 'Provider token usage unavailable' });
    expect(await repository.getJobAsync('sibling-child')).toMatchObject({
      status: 'inconclusive', failureReason: 'Provider token usage unavailable',
    });
    expect(await repository.getBudgetAsync(JOB_ID)).toMatchObject({ hasUnknownUsage: true, outstandingTokens: 10 });
  });

  // Bug: direct terminal provider settlement left a sibling reservation reserved after the root closed.
  it.each([
    ['provider usage is unavailable', null, 'Provider token usage unavailable'],
    ['provider usage exceeds its reservation', { totalTokens: 11, inputTokens: 5, outputTokens: 6,
      cacheReadTokens: null, reasoningTokens: null }, 'Provider token usage exceeded reservation'],
  ] as const)('atomically closes all active children when %s', async (_label, usage, failureReason) => {
    seedGraph();
    for (const id of ['settled-child', 'sibling-child']) {
      await repository.createJobAsync({ id, budgetRootId: JOB_ID, sourceAuditRunId: null, ownerUserId: 7,
        maxTokens: 100, validationReserveTokens: 20, originalHash: HASH,
        targetRef: `agent_config:${id}`, targetRevision: 'revision-1', inputJson: '{}' });
    }
    await repository.reserveTokensAsync({ jobId: 'settled-child', reservationKey: 'provider-call',
      stage: 'candidate-probe', maxTokens: 10 });
    await repository.reserveTokensAsync({ jobId: 'sibling-child', reservationKey: 'interrupted-sibling',
      stage: 'candidate-probe', maxTokens: 10 });

    await expect(repository.settleTokensAsync({ jobId: 'settled-child', reservationKey: 'provider-call', usage }))
      .resolves.toMatchObject({ status: usage ? 'settled' : 'unknown' });
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'inconclusive', failureReason });
    expect(await repository.getJobAsync('settled-child')).toMatchObject({ status: 'inconclusive', failureReason });
    expect(await repository.getJobAsync('sibling-child')).toMatchObject({ status: 'inconclusive', failureReason });
    expect(await repository.getBudgetAsync(JOB_ID)).toMatchObject({
      settledTokens: usage?.totalTokens ?? 0, outstandingTokens: 10 + (usage ? 0 : 10), hasUnknownUsage: true,
    });
    expect(db.prepare(`SELECT status,actual_tokens FROM org_evaluation_token_reservations
      WHERE job_id='sibling-child' AND reservation_key='interrupted-sibling'`).get())
      .toEqual({ status: 'unknown', actual_tokens: null });
    expect(db.prepare("SELECT COUNT(*) AS count FROM org_evaluation_token_reservations WHERE status = 'reserved'").get())
      .toEqual({ count: 0 });
  });

  // Bug: a late provider failure could leave an already-qualified root publishable.
  it('demotes a qualified root when a provider failure is reported', async () => {
    seedGraph();
    await expect(qualify()).resolves.toMatchObject({ status: 'qualified', finalCandidateId: 'final' });

    await expect(repository.failBudgetRootAsync(JOB_ID, 'Late provider failure'))
      .resolves.toMatchObject({ status: 'inconclusive', failureReason: 'Late provider failure' });
    expect(await repository.getJobAsync(JOB_ID)).toMatchObject({ status: 'inconclusive' });
  });
});
