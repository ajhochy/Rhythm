import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const CANONICAL_REVIEW_TOKEN_CAP = 100_000;
const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const sorted = values => [...values].sort();

/** Preserve STOP classification without copying raw errors into structural evidence. */
export function canonicalSeedPermissionDenied(value) {
  const pending = [value], seen = new Set();
  const denied = /\b(?:EACCES|EPERM)\b|permission denied|permission[- ]classifier|classifier.*denied|automatic approval review rejected/i;
  for (let index = 0; index < pending.length && index < 32; index++) {
    const item = pending[index];
    if (typeof item === 'string') { if (denied.test(item)) return true; continue; }
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    try {
      if (item.code === 'EACCES' || item.code === 'EPERM' || (typeof item.message === 'string' && denied.test(item.message))) return true;
      if (Array.isArray(item.errors)) pending.push(...item.errors.slice(0, 32));
      if (item.cause !== undefined) pending.push(item.cause);
    } catch { /* Opaque failure remains a failure; never inspect arbitrary fallback objects. */ }
  }
  return false;
}

/** Actual terminal API/fixture rows only; this helper creates no evidence or effects. */
export function assertCanonicalSeedReviewOutcome(input) {
  const { cycle, detail, jobs, proposals, sources, targets, scheduleBefore, scheduleAfter, runs, rootSession,
    reservations, configBefore, configAfter, sourceHashBefore, sourceHashAfter, allCandidateJobIds, allResultJobIds } = input;
  assert.equal(targets.length, 2); const [broken, fixed] = targets;
  assert.notEqual(broken.id, fixed.id); assert.equal(broken.fixed, false); assert.equal(fixed.fixed, true);
  assert.equal(sources.length, 8); assert.equal(new Set(sources.map(row => String(row.id))).size, 8);
  assert.equal(new Set(sources.map(row => row.session_id)).size, 4);
  assert.equal(scheduleBefore.name, 'Org Reviewer'); assert.equal(scheduleBefore.agent_config_id, 'org-reviewer');
  assert.equal(scheduleBefore.agent_kind, 'opencode'); assert.equal(scheduleBefore.created_by_user_id, null);
  assert.equal(scheduleBefore.enabled, 1); assert.equal(scheduleBefore.schedule_type, 'weekly');
  assert.equal(scheduleBefore.scheduled_day, 1); assert.equal(scheduleBefore.scheduled_time, '08:30');
  assert.equal(scheduleBefore.timezone, 'America/Los_Angeles'); assert.deepEqual(scheduleAfter, scheduleBefore);
  // The existing scheduler classifies parent tool_events, which this bounded
  // server-side coordinator does not emit. Durable cycle/proposal proof below is authoritative.
  assert.equal(runs.length, 1); assert.equal(runs[0].taskId, scheduleBefore.id); assert.equal(runs[0].status, 'completed_no_op');
  assert.equal(runs[0].error, null); assert.ok(runs[0].rootSessionId);
  assert.equal(rootSession.id, runs[0].rootSessionId); assert.equal(rootSession.owner_user_id, null);
  assert.equal(rootSession.scheduled_task_id, scheduleBefore.id); assert.equal(rootSession.profile_id, 'org-reviewer');
  assert.equal(rootSession.category, 'self_improvement'); assert.equal(rootSession.status, 'closed');
  assert.equal(cycle.status, 'qualified'); assert.equal(cycle.ownerUserId, null); assert.equal(cycle.budgetRootId, null);
  assert.equal(cycle.targetRef, `org-review-cycle:${cycle.id}`); assert.equal(cycle.maxTokens, CANONICAL_REVIEW_TOKEN_CAP);
  const child = detail.job;
  assert.equal(child.status, 'qualified'); assert.equal(child.ownerUserId, null); assert.equal(child.budgetRootId, cycle.id);
  assert.equal(child.targetRef, `agent_config:${broken.id}`); assert.equal(child.maxTokens, CANONICAL_REVIEW_TOKEN_CAP);
  assert.deepEqual(sorted(jobs.map(row => row.id)), sorted([cycle.id, child.id]));
  assert.ok(jobs.every(row => row.ownerUserId === null));
  assert.ok(allCandidateJobIds.length > 0 && allCandidateJobIds.every(id => id === child.id));
  assert.ok(allResultJobIds.length > 0 && allResultJobIds.every(id => id === child.id));
  assert.deepEqual(configAfter, configBefore); assert.equal(sourceHashAfter, sourceHashBefore);

  const scan = JSON.parse(cycle.inputJson);
  assert.deepEqual(scan.settings, { tokenLimit: CANONICAL_REVIEW_TOKEN_CAP, candidateCount: 2, lookbackDays: 7 });
  assert.equal(scan.context.metadata.inventoryCount, 4); assert.equal(scan.context.metadata.windowDays, 7);
  const stats = scan.context.metadata.collectionStats.sessions;
  assert.equal(stats.included, 4); assert.equal(stats.omittedByByteBudget, 0); assert.equal(stats.omitted, 0);
  assert.equal(scan.context.batches.length, 2);
  const scannedIds = [];
  for (const target of targets) {
    const batches = scan.context.batches.filter(batch => batch.sessionEvidence.every(row => row.profileId === target.id));
    assert.equal(batches.length, 1); const batch = batches[0]; assert.equal(batch.sessionEvidence.length, 2);
    assert.equal(batch.availableToolArtifacts, undefined);
    const profile = batch.profiles.find(row => row.id === target.id); assert.ok(profile);
    assert.equal(profile.targetRevision, String(target.revision)); assert.equal(profile.systemPrompt, target.currentPrompt);
    assert.equal(profile.summaryOmitted, undefined);
    assert.deepEqual(sorted(batch.sessionEvidence.map(row => row.sessionId)), sorted(target.sessionIds));
    for (const session of batch.sessionEvidence) {
      assert.equal(session.omittedMessages, 0); assert.equal(session.messages.length, 2);
      const stored = sources.filter(row => row.session_id === session.sessionId); assert.equal(stored.length, 2);
      assert.deepEqual(sorted(session.messages.map(row => row.messageId)), sorted(stored.map(row => String(row.sdk_message_id ?? row.id))));
      for (const message of session.messages) {
        const row = stored.find(row => String(row.sdk_message_id ?? row.id) === message.messageId); assert.ok(row);
        assert.equal(message.role, row.role); assert.equal(message.totalChars, row.stripped_text.length);
        assert.equal(digest(message.text), digest(row.stripped_text)); scannedIds.push(message.messageId);
      }
    }
  }
  assert.equal(new Set(scannedIds).size, 8);
  const problem = JSON.parse(child.inputJson).problem;
  assert.equal(problem.kind, 'refine-config'); assert.equal(problem.targetRef, `agent_config:${broken.id}`);
  assert.equal(problem.targetRevision, String(broken.revision));
  assert.deepEqual(sorted(new Set(problem.evidence.map(row => row.sessionId))), sorted(broken.sessionIds));
  for (const item of problem.evidence) {
    const source = sources.find(row => row.session_id === item.sessionId && String(row.sdk_message_id ?? row.id) === item.messageId);
    assert.ok(source && item.quote && item.quote.length <= 4_000 && source.stripped_text.includes(item.quote));
  }
  assert.equal(reservations.filter(row => row.job_id === cycle.id && row.stage === 'generator').length, 2);
  assert.ok(reservations.length > 2 && reservations.every(row => [cycle.id, child.id].includes(row.job_id) && row.status === 'settled'
    && Number.isSafeInteger(row.actual_tokens) && row.actual_tokens >= 0));
  assert.equal(detail.budget.maxTokens, CANONICAL_REVIEW_TOKEN_CAP);
  assert.ok(detail.budget.settledTokens > 0 && detail.budget.settledTokens <= CANONICAL_REVIEW_TOKEN_CAP);
  assert.equal(reservations.reduce((sum, row) => sum + row.actual_tokens, 0), detail.budget.settledTokens);
  assert.equal(detail.budget.outstandingTokens, 0); assert.equal(detail.budget.hasUnknownUsage, false);

  const originals = detail.candidates.filter(row => row.role === 'original'), variants = detail.candidates.filter(row => row.role === 'variant');
  const compositions = detail.candidates.filter(row => row.role === 'composition'), finals = detail.candidates.filter(row => row.role === 'final');
  assert.equal(originals.length, 1); assert.equal(variants.length, 2); assert.equal(compositions.length, 1); assert.equal(finals.length, 1);
  assert.equal(detail.candidates.length, 5); assert.equal(new Set(variants.map(row => row.changeJson)).size, 2);
  const [original] = originals, [composition] = compositions, [final] = finals;
  assert.equal(child.finalCandidateId, final.id); assert.equal(final.changeJson, composition.changeJson);
  const frozen = JSON.parse(child.inputJson), byPhase = { probe: frozen.probes, validation: frozen.validation };
  assert.ok(frozen.probes.length > 0 && frozen.validation.length > 0);
  assert.equal(detail.results.length, 4 * frozen.probes.length + 2 * frozen.validation.length);
  const receipts = [];
  for (const result of detail.results) {
    assert.equal(result.status, 'pass'); assert.equal(typeof result.score, 'number');
    const task = byPhase[result.phase]?.find(row => row.key === result.taskKey); assert.ok(task);
    const receipt = JSON.parse(result.receiptJson), candidate = detail.candidates.find(row => row.id === result.candidateId); assert.ok(candidate);
    assert.ok(typeof receipt.sessionId === 'string' && receipt.sessionId);
    assert.equal(receipt.taskFixtureHash, digest(JSON.stringify({ key: task.key, prompt: task.prompt })));
    assert.equal(receipt.effectiveConfigHash, candidate.configHash);
    assert.deepEqual(receipt.executionModel, { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' });
    assert.match(receipt.outputHash, /^[a-f0-9]{64}$/); receipts.push(receipt);
  }
  assert.equal(new Set(receipts.map(row => row.sessionId)).size, receipts.length);
  const probes = detail.results.filter(row => row.phase === 'probe'), baseline = probes.filter(row => row.candidateId === original.id);
  assert.ok(baseline.length > 0 && baseline.some(row => row.score < 1));
  for (const candidate of [original, ...variants, composition]) {
    const rows = probes.filter(row => row.candidateId === candidate.id);
    assert.deepEqual(sorted(rows.map(row => row.taskKey)), sorted(frozen.probes.map(row => row.key)));
  }
  const retained = composition.compositionParts.filter(part => part.retained); assert.ok(retained.length > 0);
  for (const part of retained) assert.ok(part.evidenceResultIds.some(id => {
    const result = probes.find(row => row.id === id), prior = result && baseline.find(row => row.taskKey === result.taskKey);
    return result && prior && result.candidateId === part.sourceCandidateId && variants.some(row => row.id === part.sourceCandidateId) && result.score > prior.score;
  }));
  const oldValidation = detail.results.filter(row => row.phase === 'validation' && row.candidateId === original.id);
  const newValidation = detail.results.filter(row => row.phase === 'validation' && row.candidateId === final.id);
  assert.ok(oldValidation.length > 0 && oldValidation.some(row => row.score < 1));
  assert.deepEqual(sorted(oldValidation.map(row => row.taskKey)), sorted(frozen.validation.map(row => row.key)));
  assert.deepEqual(sorted(newValidation.map(row => row.taskKey)), sorted(oldValidation.map(row => row.taskKey)));
  assert.ok(newValidation.every(row => row.score === 1));
  assert.equal(proposals.length, 1); const [proposal] = proposals;
  assert.equal(proposal.id, child.qualifiedProposalId); assert.equal(proposal.owner_user_id, null);
  assert.equal(proposal.status, 'proposed'); assert.equal(proposal.target_ref, `agent_config:${broken.id}`);
  assert.equal(proposal.audit_run_id, cycle.id); assert.equal(proposal.kind, 'refine-config');
  assert.equal(proposal.change_json, final.changeJson); assert.deepEqual(JSON.parse(proposal.signal_ref), problem.evidence);
  const provenance = JSON.parse(proposal.provenance_json);
  assert.equal(provenance.source, 'org-reviewer-evaluated'); assert.equal(provenance.humanReviewRequired, true);
  assert.equal(provenance.evaluation.evaluationId, child.id); assert.equal(provenance.evaluation.originalHash, child.originalHash);
  assert.equal(provenance.evaluation.finalCandidateHash, final.configHash);
  return { schemaVersion: 1, cycleId: cycle.id, childId: child.id, proposalId: proposal.id, seedId: scheduleBefore.id,
    ownerUserId: null, brokenTarget: broken.id, fixedTarget: fixed.id, scanBatches: 2, sourceSessions: 4, sourceMessages: 8,
    contextSha256: digest(scan.context), sourceRowsSha256: sourceHashAfter, settledTokens: detail.budget.settledTokens,
    maxTokens: CANONICAL_REVIEW_TOKEN_CAP, fixedTargetChildCount: 0, fixedTargetProposalCount: 0,
    taskReceiptHashes: receipts.map(row => ({ sessionId: row.sessionId, taskFixtureHash: row.taskFixtureHash, outputHash: row.outputHash })) };
}
