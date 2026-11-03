import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';

const adopted = new URL('./packaged/helpers/org-reviewer-canonical-seed-proof.mjs', import.meta.url);
const source = readFileSync(existsSync(adopted) ? adopted : new URL('./org-reviewer-canonical-seed-proof.mjs.pending', import.meta.url), 'utf8');
const context = createContext({ Buffer });
const module = new SourceTextModule(source, { context });
await module.link(name => {
  const values = name === 'node:assert/strict' ? { default: assert } : name === 'node:crypto' ? { createHash } : null;
  if (!values) throw new Error('Unapproved proof-helper import: ' + name);
  return new SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); }, { context });
});
await module.evaluate();
const verify = module.namespace.assertCanonicalSeedReviewOutcome;
const permissionDenied = module.namespace.canonicalSeedPermissionDenied;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Assertion-only synthetic receipts with the owning producer's field shapes.
// These controls never claim actual provider, scheduler or engine provenance.
function receiptFixture() {
  const targets = [false, true].map((fixed, index) => ({ id: `profile-${index}`, fixed, revision: index + 2,
    currentPrompt: fixed ? 'Now return READY-1' : 'Still return WRONG-0', sessionIds: [`history-${index}-a`, `history-${index}-b`] }));
  const sources = targets.flatMap((target, index) => target.sessionIds.flatMap((session_id, item) => [
    { id: index * 4 + item * 2 + 1, session_id, sdk_message_id: null, role: 'input', stripped_text: `Return READY-${index}` },
    { id: index * 4 + item * 2 + 2, session_id, sdk_message_id: null, role: 'output', stripped_text: `WRONG-${index}` },
  ]));
  const batches = targets.map(target => ({ profiles: [{ id: target.id, targetRevision: String(target.revision), systemPrompt: target.currentPrompt }],
    sessionEvidence: target.sessionIds.map(sessionId => ({ sessionId, profileId: target.id, omittedMessages: 0,
      messages: sources.filter(row => row.session_id === sessionId).map(row => ({ messageId: String(row.id), role: row.role,
        text: row.stripped_text, totalChars: row.stripped_text.length })) })) }));
  const seed = { id: 'seed', name: 'Org Reviewer', agent_config_id: 'org-reviewer', agent_kind: 'opencode', created_by_user_id: null,
    enabled: 1, schedule_type: 'weekly', scheduled_day: 1, scheduled_time: '08:30', timezone: 'America/Los_Angeles' };
  const cycle = { id: 'cycle', status: 'qualified', ownerUserId: null, budgetRootId: null, targetRef: 'org-review-cycle:cycle', maxTokens: 100000,
    inputJson: JSON.stringify({ settings: { tokenLimit: 100000, candidateCount: 2, lookbackDays: 7 }, context: {
      metadata: { inventoryCount: 4, windowDays: 7, collectionStats: { sessions: { included: 4, omittedByByteBudget: 0, omitted: 0 } } }, batches } }) };
  const problem = { kind: 'refine-config', targetRef: 'agent_config:profile-0', targetRevision: '2', evidence: sources.filter(row => row.role === 'output' && row.session_id.startsWith('history-0-'))
    .map(row => ({ sessionId: row.session_id, messageId: String(row.id), quote: row.stripped_text })) };
  const probes = [{ key: 'probe', prompt: 'Return READY-0' }], validation = [{ key: 'held', prompt: 'Return READY-0 after the held-out call' }];
  const candidates = ['original', 'variant', 'variant', 'composition', 'final'].map((role, index) => ({ id: `candidate-${index}`, role,
    configHash: hash({ index }), changeJson: role === 'original' ? '{}' : JSON.stringify({ configPatch: { agentConfigId: 'profile-0', field: 'system_prompt', value: index === 4 ? 'fix-3' : `fix-${index}` } }),
    compositionParts: role === 'composition' ? [{ sourceCandidateId: 'candidate-1', retained: true, evidenceResultIds: ['result-1'] }] : [] }));
  const child = { id: 'child', status: 'qualified', ownerUserId: null, budgetRootId: 'cycle', targetRef: 'agent_config:profile-0',
    maxTokens: 100000, finalCandidateId: 'candidate-4', qualifiedProposalId: 'proposal', originalHash: hash({ original: true }),
    inputJson: JSON.stringify({ problem, probes, validation }) };
  const result = (candidateIndex, phase, index) => {
    const task = phase === 'probe' ? probes[0] : validation[0];
    return { id: `result-${index}`, candidateId: `candidate-${candidateIndex}`, taskKey: task.key, phase, status: 'pass', score: candidateIndex === 0 ? 0 : 1,
      receiptJson: JSON.stringify({ sessionId: `engine-session-${index}`, taskFixtureHash: hash({ key: task.key, prompt: task.prompt }),
        effectiveConfigHash: candidates[candidateIndex].configHash, outputHash: hash({ answer: index }),
        executionModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' } }) };
  };
  const results = [0, 1, 2, 3].map(index => result(index, 'probe', index));
  results.push(result(0, 'validation', 4), result(4, 'validation', 5));
  const proposals = [{ id: 'proposal', status: 'proposed', kind: 'refine-config', owner_user_id: null,
    target_ref: child.targetRef, audit_run_id: cycle.id, change_json: candidates[4].changeJson, signal_ref: JSON.stringify(problem.evidence),
    provenance_json: JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
      evaluation: { evaluationId: child.id, originalHash: child.originalHash, finalCandidateHash: candidates[4].configHash } }) }];
  return { targets, sources, cycle, jobs: [cycle, child], detail: { job: child, candidates, results,
    budget: { maxTokens: 100000, settledTokens: 30, outstandingTokens: 0, hasUnknownUsage: false } }, proposals,
    reservations: [{ job_id: 'cycle', stage: 'generator', status: 'settled', actual_tokens: 10 },
      { job_id: 'cycle', stage: 'generator', status: 'settled', actual_tokens: 10 },
      { job_id: 'child', stage: 'final-validation', status: 'settled', actual_tokens: 10 }],
    scheduleBefore: seed, scheduleAfter: { ...seed }, runs: [{ id: 'run', taskId: seed.id, rootSessionId: 'root', status: 'completed_no_op', error: null }],
    rootSession: { id: 'root', owner_user_id: null, scheduled_task_id: seed.id, profile_id: 'org-reviewer', category: 'self_improvement', status: 'closed' },
    configBefore: { hash: hash({ configurations: true }) }, configAfter: { hash: hash({ configurations: true }) },
    sourceHashBefore: hash(sources), sourceHashAfter: hash(sources),
    allCandidateJobIds: candidates.map(() => 'child'), allResultJobIds: results.map(() => 'child') };
}
function changeScan(f, operation) { const scan = JSON.parse(f.cycle.inputJson); operation(scan); f.cycle.inputJson = JSON.stringify(scan); }
test('actual helper accepts a complete canonical scan with one positive target and an unchanged fixed target', () => {
  const proof = verify(receiptFixture()); assert.equal(proof.scanBatches, 2); assert.equal(proof.sourceMessages, 8);
  assert.equal(proof.fixedTargetChildCount, 0); assert.equal(proof.settledTokens, 30); assert.equal(proof.maxTokens, 100000);
});
for (const [name, change] of [
  ['owner-rewritten seed', f => { f.scheduleBefore.created_by_user_id = 1; f.scheduleAfter.created_by_user_id = 1; }],
  ['wrong scheduled root owner', f => f.rootSession.owner_user_id = 1],
  ['still-running root despite qualified cycle', f => f.rootSession.status = 'working'],
  ['second canonical trigger', f => f.runs.push({ ...f.runs[0], id: 'extra' })],
  ['fixed-target child even without a proposal', f => f.jobs.push({ ...f.detail.job, id: 'fixed-child', targetRef: 'agent_config:profile-1' })],
  ['candidate outside positive child', f => f.allCandidateJobIds.push('fixed-child')],
  ['omitted fixed profile batch', f => changeScan(f, scan => scan.context.batches.pop())],
  ['fixed profile current prompt missing', f => changeScan(f, scan => delete scan.context.batches[1].profiles[0].systemPrompt)],
  ['stale fixed profile revision', f => changeScan(f, scan => scan.context.batches[1].profiles[0].targetRevision = '2')],
  ['wrong source bytes', f => changeScan(f, scan => scan.context.batches[1].sessionEvidence[0].messages[0].text = 'different')],
  ['changed fixed target after scan', f => f.configAfter.hash = 'changed'],
  ['changed source after scan', f => f.sourceHashAfter = 'changed'],
  ['third scan generator request', f => f.reservations.push({ ...f.reservations[0] })],
  ['raised whole-run cap', f => f.detail.budget.maxTokens = 100001],
  ['unknown provider usage', f => f.detail.budget.hasUnknownUsage = true],
  ['unsettled provider reservation', f => f.reservations[0].status = 'reserved'],
  ['same validation session reused across arms', f => {
    const row = JSON.parse(f.detail.results[5].receiptJson); row.sessionId = JSON.parse(f.detail.results[4].receiptJson).sessionId;
    f.detail.results[5].receiptJson = JSON.stringify(row);
  }],
  ['wrong actual task fixture hash', f => { const row = JSON.parse(f.detail.results[5].receiptJson); row.taskFixtureHash = hash({ wrong: true }); f.detail.results[5].receiptJson = JSON.stringify(row); }],
  ['original already passes held-out control', f => f.detail.results[4].score = 1],
  ['no final held-out improvement', f => f.detail.results[5].score = 0],
  ['composition cites no improved probe', f => f.detail.candidates[3].compositionParts[0].evidenceResultIds = ['result-0']],
  ['fixed-source evidence substituted into positive proposal', f => {
    const child = JSON.parse(f.detail.job.inputJson); child.problem.evidence[0].sessionId = 'history-1-a';
    f.detail.job.inputJson = JSON.stringify(child); f.proposals[0].signal_ref = JSON.stringify(child.problem.evidence);
  }],
  ['automatically applied proposal', f => f.proposals[0].status = 'applied'],
]) test('actual helper rejects ' + name, () => { const f = receiptFixture(); change(f); assert.throws(() => verify(f)); });

test('STOP classifier preserves nested EPERM under an aggregate and cause without exposing messages', () => {
  const error = new AggregateError([new Error('outer', { cause: Object.assign(new Error('opaque'), { code: 'EPERM' }) })]);
  assert.equal(permissionDenied(error), true);
});
test('STOP classifier recognizes textual EACCES or approval-classifier denial', () => {
  assert.equal(permissionDenied(new Error('EACCES at controlled fixture boundary')), true);
  assert.equal(permissionDenied(new Error('automatic approval review rejected')), true);
});
test('STOP classifier distinguishes an ordinary product authorization failure', () => {
  assert.equal(permissionDenied(new AggregateError([Object.assign(new Error('Forbidden'), { status: 403 })])), false);
});
test('STOP classifier terminates on a cyclic opaque failure', () => {
  const error = new Error('ordinary failure'); error.cause = error;
  assert.equal(permissionDenied(error), false);
});
