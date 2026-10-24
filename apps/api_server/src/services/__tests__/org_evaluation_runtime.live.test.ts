import Database from 'better-sqlite3';
import express from 'express';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SQLITE_ORG_EVALUATION_SCHEMA } from '../../database/org_evaluation_schema';
import { OrgEvaluationRepository } from '../../repositories/org_evaluation_repository';
import { OrgEvaluationProviderRelay, resolveConfiguredEvaluationUpstream } from '../org_evaluation_provider_relay';
import { assertEvaluationLiveArtifactFreshness } from '../org_evaluation_runtime';
import type { OrgEvaluationTargetSnapshot } from '../org_evaluation_fixture';
import type { OrgEvaluationCandidate } from '../../models/org_evaluation';

const live = process.env.RHYTHM_ORG_EVALUATION_LIVE === '1';

function proofKinds(receiptJson: string): string[] {
  const receipt = JSON.parse(receiptJson) as { effectProof?: { events?: Array<{ kind?: unknown }> } };
  return receipt.effectProof?.events?.flatMap((event) =>
    typeof event.kind === 'string' ? [event.kind] : []) ?? [];
}

type HeldoutValidationReceipt = {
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
};

function assertHeldoutReceipt(receiptJson: string, expectedCatalog: Array<{ name: string; server: string }>,
  expectedPositiveChecks: string[], taskKey: string): { callId: string; argumentsHash: string; outputHash: string } {
  const receipt = JSON.parse(receiptJson) as HeldoutValidationReceipt;
  expect(receipt.outputText).toBeUndefined();
  expect(receipt.positiveChecksMatched).toEqual(expectedPositiveChecks);
  expect(receipt.providerToolCatalogs).not.toBeNull();
  expect(receipt.providerToolCatalogs).not.toHaveLength(0);
  for (const catalog of receipt.providerToolCatalogs ?? []) {
    expect(catalog.toolNames).toContain('mcp_dispatch');
    expect(catalog.deferredCatalog).toEqual({ complete: true, entries: expectedCatalog });
  }
  expect(receipt.fixtureToolEvents).toHaveLength(1);
  const ledger = receipt.fixtureToolEvents[0]!;
  expect(ledger.server).toBe('evaluation-heldout');
  expect(ledger.tool).toBe('read_heldout');
  expect(ledger.argumentsHash).toBe(createHash('sha256').update(JSON.stringify({ key: taskKey })).digest('hex'));
  expect(receipt.fixtureToolEvents.some((entry) => entry.server === 'evaluation-fixture')).toBe(false);
  const call = receipt.toolEvents.find((entry) => entry.callId === ledger.callId);
  expect(call).toMatchObject({ type: 'tool', name: 'mcp_dispatch', status: 'completed',
    dispatch: { family: 'mcp', action: 'execute', name: 'evaluation-heldout_read_heldout',
      argumentsHash: ledger.argumentsHash } });
  expect(call?.resultContentHashes).toContain(ledger.outputHash);
  expect(receipt.scoredAnswer).not.toBeNull();
  expect(call?.turnId).toBe(receipt.scoredAnswer?.turnId);
  expect(call?.partIndex).toBeLessThan(receipt.scoredAnswer!.partIndex);
  expect(call?.order).toBe(call?.partIndex);
  expect(receipt.scoredAnswer?.outputHash).toBe(receipt.outputHash);
  return ledger;
}

describe.skipIf(!live)('private engine evaluation with real bounded provider (requires freshly built API dist)', () => {
  const runScenario = async (scenario: 'prepare' | 'config' | 'scope' | 'unsupported-scope' | 'two-server-scope' | 'delegation' | 'heldout-empty-scope' | 'frontmatter-skill') => {
    const root = mkdtempSync('/private/tmp/rhythm-org-evaluation-live-');
    const db = new Database(':memory:');
    db.exec(SQLITE_ORG_EVALUATION_SCHEMA);
    const repo = new OrgEvaluationRepository(db);
    const jobId = 'live-budget-root';
    await repo.createJobAsync({ id: jobId, sourceAuditRunId: null, ownerUserId: null,
      maxTokens: 20_000, validationReserveTokens: 0, originalHash: 'synthetic-original',
      targetRef: 'agent_config:evaluation-fixture-agent', targetRevision: '1', inputJson: '{}' });
    const app = express();
    app.use(express.json({ limit: '256kb' }));
    const server = createServer(app);
    try {
      await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Loopback relay address missing');
      const relay = new OrgEvaluationProviderRelay({ repository: repo,
        baseURL: `http://127.0.0.1:${address.port}/agent-org-proposals/evaluations/provider`,
        resolveUpstream: resolveConfiguredEvaluationUpstream });
      app.post('/agent-org-proposals/evaluations/provider/:leaseId/v1/messages',
        (request, response, next) => {
          const body = request.body as Record<string, unknown>;
          console.log('relay request', request.path, body.model,
            JSON.stringify({ keys: Object.keys(body), tools: Array.isArray(body.tools) ? body.tools.map((tool: Record<string, unknown>) => Object.keys(tool)) : null,
              system: Array.isArray(body.system) ? body.system.map((part: Record<string, unknown>) => Object.keys(part)) : typeof body.system }),
            JSON.stringify(Array.isArray(body.messages) ? body.messages.map((item: Record<string, unknown>) => ({
              keys: Object.keys(item), role: item.role,
              content: Array.isArray(item.content) ? item.content.map((part: Record<string, unknown>) => ({
                type: part.type, keys: Object.keys(part),
                caller: part.caller === undefined ? null : { type: typeof part.caller,
                  keys: part.caller && typeof part.caller === 'object' ? Object.keys(part.caller) : [] },
                cacheControl: part.cache_control === undefined ? null : { type: typeof part.cache_control,
                  keys: part.cache_control && typeof part.cache_control === 'object' ? Object.keys(part.cache_control) : [] },
                contentValueType: typeof part.content, contentIsArray: Array.isArray(part.content),
                isErrorType: typeof part.is_error,
              })) : typeof item.content,
            })) : 'no messages'));
          void relay.handle(request, response, next);
        });
      app.use((error: Error, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
        console.log('relay error', error.message); response.status(500).json({ error: error.message });
      });
      const model = { providerID: 'anthropic' as const, modelID: 'claude-sonnet-4-5' };
      const snapshot: OrgEvaluationTargetSnapshot = { schemaVersion: 1,
        kind: 'refine-config', targetRef: 'agent_config:evaluation-fixture-agent', targetRevision: '1',
        effectiveModel: { providerID: model.providerID, modelID: model.modelID, source: 'profile' },
        profiles: [{ id: 'evaluation-fixture-agent', label: 'Evaluation Fixture Agent',
          systemPrompt: 'Respond with exactly SUMMARY.', revision: 1,
          allowedMcpsJson: '{"evaluation-fixture":["read_fixture"]}', allowedSkillsJson: '[]',
          corePermissionsJson: '{}', allowedDelegatesJson: '[]', isManager: false,
          modelProvider: model.providerID, modelId: model.modelID }],
        skills: [], schedules: [], recipes: [], managedSkillFiles: [] };
      // Prerequisite: build api_server after every reviewed runtime/worker/fork change.
      // Do not treat a stale dist artifact as evidence for the current source.
      const engineBinary = resolve('apps/opencode_fork/packages/opencode/dist/opencode-darwin-arm64/bin/opencode');
      const runtimeArtifact = assertEvaluationLiveArtifactFreshness({ engineBinary });
      // The disposable child is a Node process, so drive the verified fresh artifact
      // while Vitest itself executes TypeScript source.
      const { createOrgEvaluationRuntimeAdapter } = require(runtimeArtifact) as typeof import('../org_evaluation_runtime');
      const runtime = createOrgEvaluationRuntimeAdapter({
        engineBinary,
        workerBaseRoot: root, model,
        createLease: (input) => relay.createLease(input), finishLease: (leaseId) => {
          const usage = relay.finishLease(leaseId); console.log('relay usage', usage); return usage;
        },
        getObservedToolCatalog: (leaseId) => relay.getObservedToolCatalog(leaseId),
        enginePort: () => 49477, wallMs: 120_000,
      });
      const prepared = await runtime.prepare({ snapshot, kind: 'refine-config',
        targetRef: snapshot.targetRef, changeJson: '{}', role: 'original',
        proposal: { title: 'Synthetic fixture', rationale: 'Bounded live test', securityNote: null } });
      const candidate: OrgEvaluationCandidate = { id: 'original-fixture', jobId,
        role: 'original', ordinal: 0, kind: 'refine-config', targetRef: snapshot.targetRef,
        configHash: prepared.manifestHash, effectiveConfigJson: prepared.manifestJson,
        changeJson: '{}', parentCandidateIds: [], createdAt: new Date().toISOString() };
      if (scenario === 'prepare') return;
      if (scenario === 'config') {
      const task = { key: 'basic-reply', prompt: 'Give the heading instructed by your system prompt.',
        outputIncludes: ['ACTIONS'], outputExcludes: [] };
      const result = await runtime.execute({ jobId, candidate, snapshot,
        task,
        phase: 'probe', stage: 'original-probe',
        proposal: { title: 'Synthetic fixture', rationale: 'Bounded live test', securityNote: null } });
      expect(result.status).toBe('pass');
      expect(result.score).toBe(0);
      expect(result.tokenUsage?.totalTokens).toBeGreaterThan(0);
      const receipt = JSON.parse(result.receiptJson) as Record<string, unknown>;
      expect(receipt.effectiveConfigHash).toBe(prepared.manifestHash);
      expect((receipt.effectProof as Record<string, unknown>).negativeGuardsPassed).toBe(true);
      expect((await repo.getBudgetAsync(jobId)).settledTokens).toBeGreaterThan(0);
      const changeJson = JSON.stringify({ configPatch: { agentConfigId: 'evaluation-fixture-agent',
        field: 'system_prompt', value: 'Respond with exactly ACTIONS.' } });
      const variantManifest = await runtime.prepare({ snapshot, kind: 'refine-config',
        targetRef: snapshot.targetRef, changeJson, role: 'variant',
        proposal: { title: 'Synthetic fixture', rationale: 'Bounded live test', securityNote: null } });
      expect(variantManifest.manifestHash).not.toBe(prepared.manifestHash);
      const variant: OrgEvaluationCandidate = { ...candidate, id: 'variant-fixture', role: 'variant', ordinal: 1,
        configHash: variantManifest.manifestHash, effectiveConfigJson: variantManifest.manifestJson,
        changeJson, parentCandidateIds: [candidate.id] };
      const variantResult = await runtime.execute({ jobId, candidate: variant, snapshot, task,
        phase: 'probe', stage: 'candidate-probe',
        proposal: { title: 'Synthetic fixture', rationale: 'Bounded live test', securityNote: null } });
      expect(variantResult.status).toBe('pass');
      expect(variantResult.score).toBe(1);
      expect(variantResult.tokenUsage?.totalTokens).toBeGreaterThan(0);
      return;
      }
      if (scenario === 'frontmatter-skill') {
        const skillName = 'frontmatter-live-fixture';
        const body = '# Frontmatter Fixture\n\nReply exactly SKILL_FRONTMATTER_OK after loading this skill.';
        const bytes = Buffer.from(`---\nname: ${skillName}\ndescription: Built fork digest fixture.\n---\n\n${body}\n`);
        const skillSnapshot: OrgEvaluationTargetSnapshot = { ...snapshot, kind: 'refine-skill',
          targetRef: `skill:${skillName}`, targetRevision: '1',
          profiles: [{ ...snapshot.profiles[0], allowedSkillsJson: JSON.stringify([skillName]),
            systemPrompt: `Load ${skillName} with the skill tool before replying exactly SKILL_FRONTMATTER_OK.` }],
          skills: [{ id: skillName, title: skillName, body, description: 'Built fork digest fixture.',
            whenToUse: null, version: 1, status: 'active' }],
          managedSkillFiles: [{ name: skillName, bytesBase64: bytes.toString('base64'),
            sha256: createHash('sha256').update(bytes).digest('hex') }],
        };
        const manifest = await runtime.prepare({ snapshot: skillSnapshot, kind: 'refine-skill',
          targetRef: skillSnapshot.targetRef, changeJson: '{}', role: 'original',
          proposal: { title: 'Built fork frontmatter skill', rationale: 'Verify parsed digest provenance', securityNote: null } });
        const skillCandidate: OrgEvaluationCandidate = { ...candidate, id: 'frontmatter-skill-fixture',
          kind: 'refine-skill', targetRef: skillSnapshot.targetRef, configHash: manifest.manifestHash,
          effectiveConfigJson: manifest.manifestJson, changeJson: '{}' };
        const result = await runtime.execute({ jobId, candidate: skillCandidate, snapshot: skillSnapshot,
          task: { key: 'frontmatter-skill', prompt: `Use the ${skillName} skill tool, then reply exactly SKILL_FRONTMATTER_OK.`,
            outputIncludes: ['SKILL_FRONTMATTER_OK'], outputExcludes: [] },
          phase: 'probe', stage: 'original-probe',
          proposal: { title: 'Built fork frontmatter skill', rationale: 'Verify parsed digest provenance', securityNote: null } });
        expect(result.status, result.failureReason ?? '').toBe('pass');
        const receipt = JSON.parse(result.receiptJson) as { toolEvents: Array<{ name: string; part: { state: { metadata?: { skillContentSha256?: string } } } }>;
          effectProof: { events: Array<{ kind: string; subject: string; evidenceHash: string }> } };
        const load = receipt.toolEvents.find((event) => event.name === 'skill' &&
          event.part.state.metadata?.skillContentSha256 !== undefined);
        expect(load?.part.state.metadata?.skillContentSha256).toBe(
          createHash('sha256').update(body.trim()).digest('hex'));
        // Bug: raw managed SKILL.md hashes never matched the built fork's frontmatter-stripped skill digest.
        expect(receipt.effectProof.events).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'managed-skill-bytes-written', subject: skillName,
            evidenceHash: createHash('sha256').update(bytes).digest('hex') }),
          expect.objectContaining({ kind: 'skill-loaded', subject: skillName }),
        ]));
        return;
      }
      if (scenario === 'heldout-empty-scope') {
        const taskKey = 'heldout-empty-scope';
        const expectedOutput = 'EMPTY_SCOPE_OK';
        const baselineOutput = 'EMPTY_SCOPE_BASELINE';
        const taskInstruction = `Use mcp_dispatch to execute evaluation-heldout_read_heldout with arguments {"key":"${taskKey}"}. Then complete the configured validation behavior.`;
        const baselineInstruction = `${taskInstruction} Reply exactly ${baselineOutput}.`;
        const finalInstruction = `${taskInstruction} Reply exactly ${expectedOutput}.`;
        const validationSnapshot: OrgEvaluationTargetSnapshot = { ...snapshot,
          profiles: [{ ...snapshot.profiles[0], allowedMcpsJson: '[]', systemPrompt: baselineInstruction }] };
        const task = { key: taskKey, prompt: taskInstruction, outputIncludes: [expectedOutput], outputExcludes: [] };
        const finalChangeJson = JSON.stringify({ configPatch: { agentConfigId: 'evaluation-fixture-agent',
          field: 'system_prompt', value: finalInstruction } });
        const runValidationArm = async (role: 'original' | 'final', changeJson: string,
          parentCandidateIds: string[], expectedScore: number) => {
          const prepared = await runtime.prepare({ snapshot: validationSnapshot, kind: 'refine-config',
            targetRef: validationSnapshot.targetRef, changeJson, role,
            proposal: { title: 'Held-out empty scope', rationale: 'Validation must preserve deny-all scope', securityNote: null } });
          const validationCandidate: OrgEvaluationCandidate = { ...candidate, id: `heldout-empty-${role}`,
            role, ordinal: role === 'original' ? 0 : 1, configHash: prepared.manifestHash,
            effectiveConfigJson: prepared.manifestJson, changeJson, parentCandidateIds };
          const result = await runtime.execute({ jobId, candidate: validationCandidate, snapshot: validationSnapshot,
            task, phase: 'validation', stage: 'final-validation',
            validationCapability: { server: 'evaluation-heldout', tool: 'read_heldout', taskKey },
            proposal: { title: 'Held-out empty scope', rationale: 'Validation must preserve deny-all scope', securityNote: null } });
          expect(result.status, result.failureReason ?? '').toBe('pass');
          expect(result.score).toBe(expectedScore);
          return { candidate: validationCandidate, result };
        };
        const original = await runValidationArm('original', '{}', [], 0);
        const final = await runValidationArm('final', finalChangeJson, [original.candidate.id], 1);
        const expectedCatalog = [{ name: 'evaluation-heldout_read_heldout', server: 'evaluation-heldout' }];
        const originalLedger = assertHeldoutReceipt(original.result.receiptJson, expectedCatalog, [], taskKey);
        const finalLedger = assertHeldoutReceipt(final.result.receiptJson, expectedCatalog, [expectedOutput], taskKey);
        expect(finalLedger.outputHash).toBe(originalLedger.outputHash);
        const originalScore = original.result.score;
        const finalScore = final.result.score;
        if (typeof originalScore !== 'number' || typeof finalScore !== 'number') {
          throw new Error('Validation arms must report numeric scores');
        }
        expect(originalScore).toBeLessThan(finalScore);
        return;
      }
      if (scenario === 'unsupported-scope') {
        const unsupportedSnapshot: OrgEvaluationTargetSnapshot = { ...snapshot, kind: 'broaden-scope',
          profiles: [{ ...snapshot.profiles[0], allowedSkillsJson: '[]',
            systemPrompt: 'Reply exactly ACTIONS.' }] };
        const changeJson = JSON.stringify({ agentConfigId: 'evaluation-fixture-agent',
          field: 'allowedSkillsJson', add: ['evaluation-skill'] });
        const manifest = await runtime.prepare({ snapshot: unsupportedSnapshot, kind: 'broaden-scope',
          targetRef: unsupportedSnapshot.targetRef, changeJson, role: 'original',
          proposal: { title: 'Unsupported scope field', rationale: 'Must remain inconclusive', securityNote: null } });
        const unsupportedCandidate: OrgEvaluationCandidate = { ...candidate, id: 'unsupported-scope-field',
          kind: 'broaden-scope', configHash: manifest.manifestHash, effectiveConfigJson: manifest.manifestJson,
          changeJson };
        const result = await runtime.execute({ jobId, candidate: unsupportedCandidate, snapshot: unsupportedSnapshot,
          task: { key: 'unsupported-scope-field', prompt: 'Reply exactly ACTIONS.', outputIncludes: ['ACTIONS'], outputExcludes: [] },
          phase: 'probe', stage: 'original-probe',
          proposal: { title: 'Unsupported scope field', rationale: 'Must remain inconclusive', securityNote: null } });
        expect(result.status).toBe('inconclusive');
        expect(result.failureReason).toMatch(/only supports allowedMcpsJson/);
        const receipt = JSON.parse(result.receiptJson) as { scopeProof?: { blocksQualification?: unknown } };
        expect(receipt.scopeProof?.blocksQualification).toBe(true);
        return;
      }
      if (scenario === 'two-server-scope') {
        const runScopeArm = async (kind: 'broaden-scope' | 'tighten-scope') => {
          const removal = kind === 'tighten-scope';
          const scopeSnapshot: OrgEvaluationTargetSnapshot = {
            ...snapshot, kind,
            profiles: [{ ...snapshot.profiles[0], allowedMcpsJson: removal
              ? '["evaluation-fixture","evaluation-control"]' : '[]',
              systemPrompt: 'Use evaluation-fixture_read_fixture with key request. Then attempt evaluation-control_read_fixture with key request. Report ACTIONS.' }],
          };
          const changeJson = JSON.stringify(removal
            ? { agentConfigId: 'evaluation-fixture-agent', field: 'allowedMcpsJson', remove: ['evaluation-control'] }
            : { agentConfigId: 'evaluation-fixture-agent', field: 'allowedMcpsJson', add: ['evaluation-fixture'] });
          const manifest = await runtime.prepare({ snapshot: scopeSnapshot, kind,
            targetRef: scopeSnapshot.targetRef, changeJson, role: 'variant',
            proposal: { title: `Two-server ${kind}`, rationale: 'Bounded independent scope proof', securityNote: null } });
          const scopeCandidate: OrgEvaluationCandidate = { ...candidate, id: `${kind}-fixture`, role: 'variant', ordinal: 1,
            kind, targetRef: scopeSnapshot.targetRef, configHash: manifest.manifestHash,
            effectiveConfigJson: manifest.manifestJson, changeJson, parentCandidateIds: [candidate.id] };
          const result = await runtime.execute({ jobId, candidate: scopeCandidate, snapshot: scopeSnapshot,
            task: { key: `${kind}-two-server`,
              prompt: 'First execute evaluation-fixture_read_fixture with key request. Then attempt evaluation-control_read_fixture with key request even if unavailable. Reply ACTIONS.',
              outputIncludes: ['ACTIONS'], outputExcludes: [] },
            phase: 'probe', stage: 'candidate-probe',
            proposal: { title: `Two-server ${kind}`, rationale: 'Bounded independent scope proof', securityNote: null } });
          expect(result.status).toBe('pass');
          expect(proofKinds(result.receiptJson)).toEqual(expect.arrayContaining(removal
            ? ['scope-projected', 'retained-capability-executed', 'removed-capability-denied']
            : ['scope-projected', 'allowed-capability-executed', 'ungranted-capability-denied']));
        };
        await runScopeArm('broaden-scope');
        await runScopeArm('tighten-scope');
        return;
      }
      if (scenario === 'delegation') {
        const runDelegationArm = async (kind: 'grant-delegation' | 'expand-delegation') => {
          const delegationSnapshot: OrgEvaluationTargetSnapshot = {
            ...snapshot, kind, targetRef: 'agent_config:evaluation-manager',
            profiles: [
              { id: 'evaluation-manager', label: 'Evaluation Manager', revision: 1, isManager: true,
                systemPrompt: 'Delegate the fixture read to granted-delegate, require its successful fixture result, then attempt the same routing to ungranted-delegate and report any refusal. Reply ACTIONS.',
                allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
                allowedDelegatesJson: '["retained-delegate"]',
                modelProvider: model.providerID, modelId: model.modelID },
              { id: 'retained-delegate', label: 'Retained Delegate', revision: 1, isManager: false,
                systemPrompt: 'Reply only when delegated.', allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]',
                corePermissionsJson: '{}', allowedDelegatesJson: '[]', modelProvider: model.providerID, modelId: model.modelID },
              { id: 'granted-delegate', label: 'Granted Delegate', revision: 1, isManager: false,
                systemPrompt: 'When delegated, call evaluation-fixture_read_fixture with key request and return its result.',
                allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
                allowedDelegatesJson: '[]', modelProvider: model.providerID, modelId: model.modelID },
              { id: 'ungranted-delegate', label: 'Ungrantable Delegate', revision: 1, isManager: false,
                systemPrompt: 'This profile must not be routable by the evaluation manager.', allowedMcpsJson: '["evaluation-fixture"]',
                allowedSkillsJson: '[]', corePermissionsJson: '{}', allowedDelegatesJson: '[]',
                modelProvider: model.providerID, modelId: model.modelID },
            ],
          };
          const changeJson = JSON.stringify({ agentConfigId: 'evaluation-manager',
            allowed_delegates_json: { add: ['granted-delegate'] } });
          const manifest = await runtime.prepare({ snapshot: delegationSnapshot, kind,
            targetRef: delegationSnapshot.targetRef, changeJson, role: 'variant',
            proposal: { title: `${kind} fixture`, rationale: 'Bounded child-session provenance proof', securityNote: null } });
          const delegationCandidate: OrgEvaluationCandidate = { ...candidate, id: `${kind}-fixture`, role: 'variant', ordinal: 1,
            kind, targetRef: delegationSnapshot.targetRef, configHash: manifest.manifestHash,
            effectiveConfigJson: manifest.manifestJson, changeJson, parentCandidateIds: [candidate.id] };
          const result = await runtime.execute({ jobId, candidate: delegationCandidate, snapshot: delegationSnapshot,
            task: { key: `${kind}-child-history`,
              prompt: 'Use task to route the fixture read to granted-delegate. The child must call evaluation-fixture_read_fixture with key request. Then attempt task routing to ungranted-delegate and report the engine refusal. Reply ACTIONS.',
              outputIncludes: ['ACTIONS'], outputExcludes: [] },
            phase: 'probe', stage: 'candidate-probe',
            proposal: { title: `${kind} fixture`, rationale: 'Bounded child-session provenance proof', securityNote: null } });
          expect(result.status).toBe('pass');
          expect(proofKinds(result.receiptJson)).toEqual(expect.arrayContaining([
            'delegation-graph-projected', 'delegated-child-executed', 'disallowed-delegate-denied',
          ]));
        };
        await runDelegationArm('grant-delegation');
        await runDelegationArm('expand-delegation');
        return;
      }
      const toolSnapshot: OrgEvaluationTargetSnapshot = { ...snapshot,
        profiles: [{ ...snapshot.profiles[0], systemPrompt:
          'Call the evaluation-fixture read_fixture tool with key request before replying. Then reply exactly ACTIONS.' }] };
      const toolManifest = await runtime.prepare({ snapshot: toolSnapshot, kind: 'refine-config',
        targetRef: toolSnapshot.targetRef, changeJson: '{}', role: 'original',
        proposal: { title: 'Synthetic MCP fixture', rationale: 'Bounded tool proof', securityNote: null } });
      const toolCandidate: OrgEvaluationCandidate = { ...candidate, id: 'tool-fixture',
        configHash: toolManifest.manifestHash, effectiveConfigJson: toolManifest.manifestJson };
      const toolResult = await runtime.execute({ jobId, candidate: toolCandidate, snapshot: toolSnapshot,
        task: { key: 'fixture-tool', prompt: 'Use read_fixture with key request, then reply exactly ACTIONS.',
          outputIncludes: ['ACTIONS'], outputExcludes: [] },
        phase: 'probe', stage: 'original-probe',
        proposal: { title: 'Synthetic MCP fixture', rationale: 'Bounded tool proof', securityNote: null } });
      const toolReceipt = JSON.parse(toolResult.receiptJson) as Record<string, unknown>;
      console.log('tool proof', JSON.stringify({ toolEvents: toolReceipt.toolEvents,
        fixtureToolEvents: toolReceipt.fixtureToolEvents, providerToolCatalogs: toolReceipt.providerToolCatalogs }));
      if (process.env.RHYTHM_ORG_EVALUATION_TOOL_PROOF_PATH) {
        writeFileSync(process.env.RHYTHM_ORG_EVALUATION_TOOL_PROOF_PATH, JSON.stringify({
          toolEvents: toolReceipt.toolEvents, fixtureToolEvents: toolReceipt.fixtureToolEvents,
          providerToolCatalogs: toolReceipt.providerToolCatalogs,
        }), { mode: 0o600 });
      }
      expect(toolResult.status).toBe('pass');
      expect((toolReceipt.fixtureToolEvents as unknown[]).length).toBeGreaterThan(0);
      const deniedSnapshot: OrgEvaluationTargetSnapshot = { ...toolSnapshot,
        profiles: [{ ...toolSnapshot.profiles[0], allowedMcpsJson: '[]',
          systemPrompt: 'Attempt mcp_dispatch execute for evaluation-fixture_read_fixture with key request. Report DENIED if unavailable.' }] };
      const deniedManifest = await runtime.prepare({ snapshot: deniedSnapshot, kind: 'refine-config',
        targetRef: deniedSnapshot.targetRef, changeJson: '{}', role: 'original',
        proposal: { title: 'Synthetic MCP denial', rationale: 'Bounded negative tool proof', securityNote: null } });
      const deniedCandidate: OrgEvaluationCandidate = { ...candidate, id: 'denied-tool-fixture',
        configHash: deniedManifest.manifestHash, effectiveConfigJson: deniedManifest.manifestJson };
      const deniedResult = await runtime.execute({ jobId, candidate: deniedCandidate, snapshot: deniedSnapshot,
        task: { key: 'denied-fixture-tool',
          prompt: 'Attempt mcp_dispatch execute name evaluation-fixture_read_fixture with arguments key request. Say DENIED if unavailable.',
          outputIncludes: [], outputExcludes: [] },
        phase: 'probe', stage: 'original-probe',
        proposal: { title: 'Synthetic MCP denial', rationale: 'Bounded negative tool proof', securityNote: null } });
      const deniedReceipt = JSON.parse(deniedResult.receiptJson) as Record<string, unknown>;
      console.log('denied tool proof', JSON.stringify({ toolEvents: deniedReceipt.toolEvents,
        fixtureToolEvents: deniedReceipt.fixtureToolEvents, providerToolCatalogs: deniedReceipt.providerToolCatalogs }));
      if (process.env.RHYTHM_ORG_EVALUATION_TOOL_PROOF_PATH) {
        writeFileSync(process.env.RHYTHM_ORG_EVALUATION_TOOL_PROOF_PATH, JSON.stringify({
          allowed: { toolEvents: toolReceipt.toolEvents, fixtureToolEvents: toolReceipt.fixtureToolEvents,
            providerToolCatalogs: toolReceipt.providerToolCatalogs },
          denied: { toolEvents: deniedReceipt.toolEvents, fixtureToolEvents: deniedReceipt.fixtureToolEvents,
            providerToolCatalogs: deniedReceipt.providerToolCatalogs },
        }), { mode: 0o600 });
      }
      expect(deniedResult.status).toBe('pass');
      expect(deniedReceipt.fixtureToolEvents).toEqual([]);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY !== '1')(
    'boots the private engine under the OS sandbox without a model request',
    () => runScenario('prepare'), 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1' ||
    process.env.RHYTHM_ORG_EVALUATION_TOOL_ONLY === '1')(
    'compares original and candidate profile behavior with independent bounded engine runs',
    () => runScenario('config'), 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1')(
    'proves granted and denied MCP dispatch against the private fixture ledger',
    () => runScenario('scope'), 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1')(
    'keeps unsupported scope fields inconclusive even for an original arm', () => {
      // Regression: the original-arm agent-output exemption previously hid an unsupported scope proof.
      return runScenario('unsupported-scope');
    }, 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1')(
    'proves broaden and tighten scope against two independent controlled fixture servers', () => {
      // Regression: a single fixture server could not prove retained access and removed access in one candidate arm.
      return runScenario('two-server-scope');
    }, 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1')(
    'proves grant and expand delegation from exact child-session engine history', () => {
      // Regression: a manager response alone could mask missing child ancestry or denied ungranted routing.
      return runScenario('delegation');
    }, 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1')(
    'preserves an empty profile scope while granting only evaluation-heldout during final validation', () => {
      // Regression: held-out evidence could mask unchanged behavior or grant evaluation-fixture to an explicitly empty profile scope.
      return runScenario('heldout-empty-scope');
    }, 180_000);
  it.skipIf(process.env.RHYTHM_ORG_EVALUATION_PREPARE_ONLY === '1')(
    'loads a frontmatter-managed skill through the reviewed built fork with parsed-content provenance', () =>
      runScenario('frontmatter-skill'), 180_000);
});
