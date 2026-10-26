import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const journeySpec = new URL('../packaged-ai-private-org-evaluation-journey.spec.ts', import.meta.url);
const reviseSpec = new URL('../packaged-ai-private-org-evaluation-revise.spec.ts', import.meta.url);

// Bug this catches: heading-only fixture copies could tie validation or seed different revise behavior.
test('the paid org-evaluation specs share a held-out-compatible exact-output fixture', async () => {
  const sources = new Map<string, string>();
  for (const [label, path] of [['journey', journeySpec], ['revise', reviseSpec]] as const) {
    const source = await readFile(path, 'utf8');
    sources.set(label, source);
    assert.match(source, /from '\.\/helpers\/org-evaluation-deterministic-fixture';/,
      `${label} must use the shared deterministic fixture`);
    assert.match(source, /createDeterministicOrgEvaluationFixture\(nonce\)/,
      `${label} must derive its task and profile prompts from the deterministic fixture`);
  }
  const journeySource = sources.get('journey')!;
  const reviseSource = sources.get('revise')!;
  assert.match(journeySource, /systemPrompt: oldPrompt,/,
    'journey must seed the original deterministic profile prompt');
  assert.match(journeySource, /\['assistant', wrong\]/,
    'journey must retain the exact wrong source behavior');
  assert.match(journeySource, /body: JSON\.stringify\(\{ prompt: taskPrompt \}\)/,
    'journey must exercise the deterministic task after approval');
  assert.match(reviseSource, /systemPrompt: oldPrompt,/,
    'revise must seed the same original deterministic profile prompt');
  assert.match(reviseSource, /sessionId, 'assistant', badHeading, badHeading, now,/,
    'revise must retain the exact wrong source behavior');
  assert.match(reviseSource, /value: repairedPrompt/,
    'revise must seed the repaired deterministic config change');
  assert.match(reviseSource, /systemPrompt: repairedPrompt,/,
    'revise must hash the repaired deterministic config change');
  assert.equal((reviseSource.match(/prompt: taskPrompt, outputIncludes: \[desiredHeading\], outputExcludes: \[badHeading\]/g) ?? []).length, 2,
    'revise must re-evaluate both frozen deterministic cases');
  for (const [label, source] of sources) {
    assert.match(source, /corePermissionsJson,\n/, `${label} must seed the fixture's held-out-reachable permissions`);
    assert.doesNotMatch(source, /corePermissionsJson: '\{"\*":"deny"\}'/,
      `${label} must not deny the scored root its own held-out read`);
  }

  const { createDeterministicOrgEvaluationFixture } = await import('./org-evaluation-deterministic-fixture');
  const fixture = createDeterministicOrgEvaluationFixture('fixture-contract');
  const { createOrgEvaluationHeldOutBinding } = await import('../../../../api_server/src/services/org_evaluation_fixture');
  const { scoreEvaluationExecution } = await import('../../../../api_server/src/services/org_evaluation_runtime');
  const heldout = createOrgEvaluationHeldOutBinding({
    prompt: fixture.taskPrompt,
    outputIncludes: [fixture.desired],
    outputExcludes: [fixture.wrong],
  });
  const jobId = 'fixture-contract-job';
  const heldoutOutputHash = createHash('sha256').update('{"key":"parent-only-value"}').digest('hex');
  const argumentsHash = createHash('sha256').update(JSON.stringify({ key: heldout.task.key })).digest('hex');
  const score = (output: string) => {
    const outputHash = createHash('sha256').update(output).digest('hex');
    return scoreEvaluationExecution({
      task: heldout.task,
      heldoutTaskKey: heldout.task.key,
      jobId,
      effectMissing: [],
      execution: {
        sessionId: 'fixture-contract-session', output, outputHash,
        scoredAnswer: { turnId: 'fixture-contract-turn', partIndex: 2, outputHash },
        parentRouteAttestation: { jobId, taskKey: heldout.task.key, route: 'root' as const,
          sessionId: 'fixture-contract-session', outputHash },
        parentHeldoutReceipts: [{ jobId, sessionId: 'fixture-contract-session', turnId: 'fixture-contract-turn',
          callId: 'fixture-contract-call', taskKey: heldout.task.key, argumentsHash, outputHash: heldoutOutputHash }],
        toolEvents: [{ type: 'tool' as const, name: 'mcp_dispatch', status: 'completed' as const,
          callId: 'fixture-contract-call', turnId: 'fixture-contract-turn', partIndex: 1,
          resultContentHashes: [heldoutOutputHash], dispatch: { family: 'mcp' as const, action: 'execute' as const,
            name: 'evaluation-heldout_read_heldout', argumentsHash },
          part: { messageID: 'fixture-contract-turn', sessionID: 'fixture-contract-session' } }],
        fixtureToolEvents: [{ server: 'evaluation-heldout', tool: 'read_heldout', callId: 'fixture-contract-call',
          argumentsHash, outputHash: heldoutOutputHash }],
      },
    });
  };

  assert.match(fixture.originalPrompt, /explicitly asks you to use an available tool/i);
  assert.match(fixture.repairedPrompt, /explicitly asks you to use an available tool/i);
  assert.match(fixture.originalPrompt, new RegExp(`reply with exactly ${fixture.wrong}`, 'i'));
  assert.match(fixture.originalPrompt, new RegExp(`Never reply with ${fixture.desired}`, 'i'));
  // A conditional wrong reply only fails tool-requesting tasks, so model-authored plain probes never reproduce it.
  assert.match(fixture.originalPrompt, new RegExp(`whether or not you called a tool, always reply with exactly ${fixture.wrong}`, 'i'));
  assert.match(fixture.repairedPrompt, new RegExp(`reply with exactly ${fixture.desired}`, 'i'));
  assert.match(fixture.repairedPrompt, new RegExp(`Never reply with ${fixture.wrong}`, 'i'));
  assert.doesNotMatch(fixture.originalPrompt, /evaluation-heldout|read_heldout/i);
  assert.doesNotMatch(fixture.repairedPrompt, /evaluation-heldout|read_heldout/i);
  assert.doesNotMatch(fixture.taskPrompt, /do not use tools/i);
  assert.doesNotMatch(fixture.taskPrompt, /evaluation-heldout|read_heldout/i);
  assert.match(fixture.taskPrompt, new RegExp(`Reply with exactly ${fixture.desired}`));
  assert.match(heldout.task.prompt, /call evaluation-heldout_read_heldout/);
  // Bug this catches: {"*":"deny"} hid mcp_dispatch from the scored root, which delegated the read to a `task`
  // child; the child-session receipt is not root evidence, so both arms were inconclusive in final validation.
  const { computeEffectivePermissionMap } = await import('../../../../api_server/src/services/opencode_agent_writer');
  const effective = computeEffectivePermissionMap({ id: 'fixture-contract', isManager: false,
    corePermissionsJson: fixture.corePermissionsJson, allowedDelegatesJson: '[]' } as Parameters<typeof computeEffectivePermissionMap>[0]);
  // The engine evaluates rules last-match-wins, so each grant must follow the wildcard deny.
  const order = Object.keys(effective);
  assert.equal(effective['*'], 'deny');
  assert.equal(effective.task, 'deny', 'the root must not route its held-out read to a child session');
  for (const key of ['mcp_dispatch', 'evaluation-heldout_read_heldout']) {
    assert.equal(effective[key], 'allow', `${key} must be reachable from the scored root`);
    assert.ok(order.indexOf(key) > order.indexOf('*'), `${key} must follow the wildcard deny`);
  }
  assert.deepEqual(score(fixture.wrong), { positiveChecksMatched: [], forbiddenChecksMatched: [fixture.wrong],
    heldoutEvidence: true, missing: [], score: 0, status: 'pass' });
  assert.deepEqual(score(fixture.desired), { positiveChecksMatched: [fixture.desired], forbiddenChecksMatched: [],
    heldoutEvidence: true, missing: [], score: 1, status: 'pass' });
});
