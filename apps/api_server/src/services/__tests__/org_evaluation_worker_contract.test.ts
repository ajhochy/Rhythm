import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { env } from '../../config/env';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';

const engineState = vi.hoisted(() => ({
  reloaded: false,
  ledgerPath: '',
  unscoredRoot: false,
  routedLeaseRemaining: null as number | null,
}));

vi.mock('../agent_runner', () => ({
  resolveRunModel: () => ({ providerID: 'anthropic', modelID: 'claude-sonnet-4-6' }),
}));

vi.mock('../agent_profile_scope', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent_profile_scope')>(),
  resolveProfileScope: async () => ({ model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
    allowedSkillsJson: '[]', mcpRoleConfig: undefined }),
}));

vi.mock('../opencode_engine', () => ({
  opencodeClient: { reloadConfig: async () => true },
}));

vi.mock('../org_evaluation_recipe_schedule_effects', () => ({
  runRecipeScheduleEffectsAsync: async (input: {
    runEngineTask: (request: { prompt: string }) => Promise<{ sessionId: string; output: string }>;
  }) => {
    const routed = await input.runEngineTask({ prompt: 'Execute the routed validation effect.' });
    return { events: [{ kind: 'recipe-selected', source: 'engine-session', subject: routed.sessionId,
      evidenceHash: 'a'.repeat(64) }],
    routedOutput: routed.output,
    routedSessionId: routed.sessionId,
    routedToolEvents: [],
    };
  },
  proveAbsentRoutedTargetAsync: async () => ({ kind: 'target-absent', source: 'worker-db',
    subject: 'absent-target', evidenceHash: 'a'.repeat(64) }),
}));

vi.mock('../opencode_client_service', () => ({
  OpencodeClientService: class {
    async initialize(): Promise<void> {}
    async reloadConfig(): Promise<boolean> { engineState.reloaded = true; return true; }
    async createSession(title: string, _directory: string, scope?: { mcpServers?: Record<string, unknown> }) {
      if (!engineState.reloaded) return { error: 'private engine config was not reloaded' };
      const fixture = scope?.mcpServers?.['evaluation-fixture'] as { allowedTools?: unknown } | undefined;
      const heldout = scope?.mcpServers?.['evaluation-heldout'] as { allowedTools?: unknown } | undefined;
      const hasFixture = Array.isArray(fixture?.allowedTools) && fixture.allowedTools.length === 0;
      const hasHeldout = Array.isArray(heldout?.allowedTools) && heldout.allowedTools.length === 1 &&
        heldout.allowedTools.includes('read_heldout');
      if (title.startsWith('Evaluation effect ')) {
        return hasFixture && hasHeldout
          ? { id: 'routed-session' } : { error: 'routed validation held-out server was not scoped into the session' };
      }
      if (engineState.unscoredRoot) {
        return !fixture && !heldout
          ? { id: 'root-session' } : { error: 'unscored root retained a validation MCP capability' };
      }
      return ((!fixture && !heldout) || hasFixture)
        ? { id: 'root-session' } : { error: 'evaluation fixture server was not scoped into the session' };
    }
    async prompt(sessionId: string) {
      const leaseCost = sessionId === 'root-session' ? 8 : sessionId === 'routed-session' ? 9 : 0;
      if (engineState.routedLeaseRemaining !== null && leaseCost > 0) {
        if (engineState.routedLeaseRemaining < leaseCost) return null;
        engineState.routedLeaseRemaining -= leaseCost;
      }
      if (sessionId === 'routed-session') {
        writeFileSync(engineState.ledgerPath, JSON.stringify({
          server: 'evaluation-heldout', tool: 'read_heldout', callId: 'routed-read-heldout',
          argumentsHash: heldoutArgumentsHash, outputHash: heldoutOutputHash,
        }) + '\n');
        return { parts: [{ type: 'text', text: 'routed answer' }] };
      }
      return { parts: [{ type: 'text', text: 'scored answer' }] };
    }
    async listMessagesPageStrict(sessionId: string, _workspace?: string, options?: { before?: string }) {
      if (sessionId === 'root-session' && !options?.before) return {
        messages: [
          ...Array.from({ length: 99 }, (_, index) => ({
            info: { id: `newest-filler-${index}`, role: 'assistant', agent: 'manager' }, parts: [],
          })),
          { info: { id: 'validation-answer-message', role: 'assistant', agent: 'manager' }, parts: [
            { type: 'text', text: 'scored answer' },
            { id: 'frontmatter-skill-load', sessionID: 'root-session', messageID: 'validation-answer-message', type: 'tool',
            tool: 'skill', callID: 'frontmatter-skill-load', state: { status: 'completed',
              input: { name: 'frontmatter-fixture' }, metadata: {
                skillContentSha256: createHash('sha256').update('# Frontmatter Skill\n\nFollow this procedure.').digest('hex'),
              }, time: { start: 2, end: 3 } } },
            { id: 'delegated-task', sessionID: 'root-session', messageID: 'validation-answer-message', type: 'tool',
            tool: 'task', callID: 'delegate-call', state: { status: 'completed',
              input: { subagent_type: 'granted-delegate' }, metadata: { sessionId: 'child-session' },
              time: { start: 3, end: 4 } } },
          ] },
        ], nextCursor: 'older-root-page',
      };
      if (sessionId === 'root-session' && options?.before === 'older-root-page') return {
        messages: [{ info: { id: 'validation-tool-message', role: 'assistant', agent: 'manager' }, parts: [
          { id: 'heldout-part', sessionID: 'root-session', messageID: 'validation-tool-message', type: 'tool',
          tool: 'mcp_dispatch', callID: 'read-heldout', state: { status: 'completed',
            input: { family: 'mcp', action: 'execute', name: 'evaluation-heldout_read_heldout',
              arguments: { key: 'held-fixture-case' } },
            output: JSON.stringify({ content: [{ type: 'text', text: 'heldout-secret' }] }),
            time: { start: 1, end: 2 } } },
        ] }], nextCursor: null,
      };
      if (sessionId === 'child-session') return {
        messages: [{ info: { id: 'child-turn', role: 'assistant', agent: 'granted-delegate' }, parts: [
          { id: 'child-fixture-part', sessionID: 'child-session', messageID: 'child-turn', type: 'tool',
            tool: 'mcp_dispatch', callID: 'child-fixture-read', state: { status: 'completed',
              input: { family: 'mcp', action: 'execute', name: 'evaluation-fixture_read_fixture',
                arguments: { key: 'request' } },
              output: JSON.stringify({ content: [{ type: 'text', text: '{"key":"held-fixture-case"}' }] }),
              time: { start: 5, end: 6 } } },
        ] }], nextCursor: null,
      };
      if (sessionId === 'routed-session') return {
        messages: [{ info: { id: 'routed-validation-message', role: 'assistant', agent: 'manager' }, parts: [
          { id: 'routed-heldout-part', sessionID: 'routed-session', messageID: 'routed-validation-message', type: 'tool',
          tool: 'mcp_dispatch', callID: 'routed-read-heldout', state: { status: 'completed',
            input: { family: 'mcp', action: 'execute', name: 'evaluation-heldout_read_heldout',
              arguments: { key: 'held-fixture-case' } },
            output: JSON.stringify({ content: [{ type: 'text', text: 'heldout-secret' }] }),
            time: { start: 5, end: 6 } } },
          { type: 'text', text: 'routed answer' },
        ] }], nextCursor: null,
      };
      return null;
    }
    async listChildren() { return [{ id: 'child-session', parentID: 'root-session' }]; }
    dispose(): void {}
    async disposeEvaluationAsync(): Promise<void> {}
  },
}));

import { executeOrgEvaluationTaskAsync, materializeOrgEvaluationCandidateAsync,
  readEvaluationEffectiveManifest } from '../org_evaluation_worker';
import { scoreEvaluationExecution, buildEvaluationWorkerEnvironment, prepareEvaluationWorkerFilesystem, type EvaluationWorkerInput } from '../org_evaluation_runtime';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const heldoutArgumentsHash = digest(JSON.stringify({ key: 'held-fixture-case' }));
const heldoutOutputHash = digest('heldout-secret');

const originalFetch = globalThis.fetch;
const originalKill = process.kill;
const isolatedOutputEnvNames = [
  'RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_LEGACY_MANAGED_SKILLS_DIR', 'RHYTHM_MANAGED_COMMANDS_DIR',
  'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_EVALUATION_WORKER_ROOT',
  'RHYTHM_EVALUATION_NPM_ROOT', 'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'XDG_STATE_HOME',
  'OPENCODE_TEST_HOME', 'RHYTHM_API_LOG_PATH', 'RHYTHM_ORG_INSTRUCTIONS_FILE', 'MEMORY_VAULT_PATH',
  'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT', 'LIVE_ARTIFACT_STORAGE_DIR', 'ARTIFACT_STORAGE_ROOT',
  'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE', 'VITEST', 'NODE_ENV',
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.kill = originalKill;
  engineState.routedLeaseRemaining = null;
  vi.restoreAllMocks();
});

describe('evaluation worker runtime receipt contract', () => {
  it('returns reloaded-engine history, ledger identity, and ordered scored-answer proof', async () => {
    // Bug: newest-first cursor pages made an earlier held-out call sort after the terminal answer.
    const parentTmp = realpathSync(tmpdir());
    if (parentTmp !== '/private/tmp' && !parentTmp.startsWith('/private/tmp/')) throw new Error('Parent must provide an owned private TMPDIR');
    const root = mkdtempSync(join(parentTmp, 'rhythm-evaluation-worker-contract-'));
    chmodSync(root, 0o700);
    const fixtureRoot = join(root, 'fixture');
    const fixtureDb = join(fixtureRoot, 'rhythm.db');
    const fixtureConfig = join(fixtureRoot, 'opencode-config');
    const workerRoot = join(root, 'worker');
    const dbPath = join(workerRoot, 'rhythm.db');
    const home = join(workerRoot, 'home');
    const workspace = join(workerRoot, 'workspace');
    const sentinel = join(root, 'sentinel');
    const binary = join(root, 'opencode');
    const previousNativeHome = homedir();
    const previousDbClient = env.dbClient;
    const guardNodeOptions = process.env.NODE_OPTIONS;
    let frontmatterSkillId = '';
    const previous = new Map<string, string | undefined>();
    mkdirSync(fixtureConfig, { recursive: true, mode: 0o700 });
    const db = new Database(fixtureDb);
    try {
      runMigrations(db);
      const old = setDb(db);
      try {
        const configs = new AgentConfigsRepository();
        configs.insert({ id: 'manager', label: 'Manager', icon: 'fixture', isManager: true,
          systemPrompt: 'Delegate safely.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
          allowedDelegatesJson: '["granted-delegate"]', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6' });
        configs.insert({ id: 'granted-delegate', label: 'Granted delegate', icon: 'fixture',
          systemPrompt: 'Read the fixture.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
          modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6' });
        frontmatterSkillId = new AgentSkillsRepository().create({
          title: 'frontmatter-fixture', body: '# Frontmatter Skill\n\nFollow this procedure.', status: 'active',
        }).id;
      } finally { setDb(old); }
      db.close();
      chmodSync(fixtureDb, 0o400);
      const ordinaryConfig = {
        mcp: { 'evaluation-fixture': { type: 'local', command: ['/usr/bin/true'] } },
      };
      writeFileSync(join(fixtureConfig, 'opencode.json'), JSON.stringify(ordinaryConfig), { mode: 0o400 });
      const sourceSkill = join(fixtureConfig, 'skills', 'frontmatter-fixture', 'SKILL.md');
      mkdirSync(join(fixtureConfig, 'skills', 'frontmatter-fixture'), { recursive: true, mode: 0o700 });
      writeFileSync(sourceSkill, `---\nname: frontmatter-fixture\ndescription: Test frontmatter.\n---\n\n# Frontmatter Skill\n\nFollow this procedure.\n`, { mode: 0o400 });
      const sourceBytes = readFileSync(fixtureDb);
      const sourceSkillBytes = readFileSync(sourceSkill);
      const input: EvaluationWorkerInput = { candidateId: 'contract-fixture', kind: 'expand-delegation',
        targetRef: 'agent_config:manager', fixtureRoot, fixtureDb, fixtureConfig, workerRoot,
        enginePort: 62101, providerRelayUrl: 'http://127.0.0.1:62102/agent-org-proposals/evaluations/provider/fixture_only/v1' };
      const preparedFs = prepareEvaluationWorkerFilesystem(input);
      const workerEnvironment = buildEvaluationWorkerEnvironment(input, preparedFs, binary, 'synthetic-worker-relay-never-used');
      for (const name of new Set([...Object.keys(workerEnvironment), ...isolatedOutputEnvNames])) {
        previous.set(name, process.env[name]); delete process.env[name];
      }
      for (const [name, value] of Object.entries(workerEnvironment)) if (value !== undefined) process.env[name] = value;
      Object.assign(env, { dbClient: 'sqlite' });
      if (resolve(homedir()) !== preparedFs.homePath) throw new Error('Worker fixture requires forked native HOME alignment');
      expect(process.env.NODE_OPTIONS).toBe(guardNodeOptions);
      const configPath = join(preparedFs.configPath, 'opencode.json');
      const managedSkillPath = join(preparedFs.configPath, 'skills', 'frontmatter-fixture', 'SKILL.md');
      const manifestDb = new Database(dbPath, { readonly: true });
      const expectedManifestHash = readEvaluationEffectiveManifest(manifestDb, home,
        { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        { kind: 'expand-delegation', targetRef: 'agent_config:manager' }).manifestHash;
      manifestDb.close();
      writeFileSync(configPath, JSON.stringify({
        mcp: {
          ...ordinaryConfig.mcp,
          'evaluation-heldout': { type: 'remote', url: 'http://127.0.0.1:61337/mcp', oauth: false },
        },
      }));
      const normalizedManifestDb = new Database(dbPath, { readonly: true });
      expect(readEvaluationEffectiveManifest(normalizedManifestDb, home,
        { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        { kind: 'expand-delegation', targetRef: 'agent_config:manager' },
        { server: 'evaluation-heldout', tool: 'read_heldout', taskKey: 'held-fixture-case' }).manifestHash)
        .toBe(expectedManifestHash);
      normalizedManifestDb.close();
      mkdirSync(join(workerRoot, 'mcp-fixture'), { recursive: true });
      writeFileSync(join(workerRoot, 'mcp-fixture', 'effects.jsonl'), JSON.stringify({
        server: 'evaluation-heldout', tool: 'read_heldout', callId: 'read-heldout',
        argumentsHash: heldoutArgumentsHash, outputHash: heldoutOutputHash,
      }) + '\n');
      engineState.ledgerPath = join(workerRoot, 'mcp-fixture', 'effects.jsonl');
      writeFileSync(sentinel, 'blocked');
      chmodSync(sentinel, 0o000);
      writeFileSync(binary, 'private engine');
      globalThis.fetch = vi.fn(async () => { throw Object.assign(new Error('blocked'), { cause: { code: 'EPERM' } }); }) as typeof fetch;
      process.kill = (() => { throw Object.assign(new Error('blocked'), { code: 'EPERM' }); }) as typeof process.kill;
      engineState.reloaded = false;

      const base = {
        candidateId: 'delegation-original', kind: 'expand-delegation' as const, targetRef: 'agent_config:manager',
        changeJson: JSON.stringify({ agentConfigId: 'manager', allowed_delegates_json: { add: ['granted-delegate'] } }),
        baseline: true, dbPath, workerRoot, profileIds: ['manager', 'granted-delegate'],
        executionModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        proposal: { title: 'Allow delegation', rationale: 'Fixture validation', securityNote: null },
        validationHeldout: { server: 'evaluation-heldout' as const, tool: 'read_heldout' as const,
          taskKey: 'held-fixture-case' },
      };
      const prepared = await materializeOrgEvaluationCandidateAsync(base);
      const stabilized = await materializeOrgEvaluationCandidateAsync(base);
      const third = await materializeOrgEvaluationCandidateAsync(base);
      expect(stabilized.manifestHash).toBe(third.manifestHash);
      const execution = await executeOrgEvaluationTaskAsync({
        ...base, expectedManifestHash: third.manifestHash, task: { key: 'held-fixture-case', prompt: 'Return the held-out answer.',
          outputIncludes: [], outputExcludes: [] }, model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        workspacePath: workspace, guardSentinelPath: sentinel, guardNetworkUrl: 'http://127.0.0.1:1/guard',
      });

      expect(existsSync(join(workspace, 'fixtures', 'request.json'))).toBe(false);
      expect(execution.fixtureToolEvents).toEqual([{ server: 'evaluation-heldout', tool: 'read_heldout',
        callId: 'read-heldout', argumentsHash: heldoutArgumentsHash, outputHash: heldoutOutputHash }]);
      const heldoutDispatch = execution.toolEvents.find((event) => event.callId === 'read-heldout');
      expect(heldoutDispatch).toMatchObject({ error: null,
        part: expect.objectContaining({ messageID: 'validation-tool-message' }),
        dispatch: expect.objectContaining({ argumentsHash: heldoutArgumentsHash }),
      });
      expect(execution).toMatchObject({ scoredAnswer: { outputHash: digest('scored answer') }, delegationHistory: {
        root: { session: { id: 'root-session' }, messages: expect.arrayContaining([expect.objectContaining({
            info: expect.objectContaining({ agent: 'manager' }),
        })]) },
        children: [expect.objectContaining({ session: { id: 'child-session', parentID: 'root-session' },
          messages: expect.arrayContaining([expect.objectContaining({
              info: expect.objectContaining({ agent: 'granted-delegate' }),
          })]) })],
          projectedGraph: { managerId: 'manager', delegateIds: ['granted-delegate'], evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
        } });
      expect(heldoutDispatch?.turnId).toBe(execution.scoredAnswer?.turnId);
      expect(heldoutDispatch?.partIndex).toBeLessThan(execution.scoredAnswer?.partIndex ?? -1);
      expect(execution.delegationHistory?.root.messages).toHaveLength(101);
      expect(execution.delegationHistory?.root.messages[0]?.info.id).toBe('validation-tool-message');

      writeFileSync(engineState.ledgerPath, '');
      // Bug this catches: an unscored root prompt spent eight of a 16-call lease before the nine-call selected child.
      const routedBase = { ...base, candidateId: 'recipe-original', kind: 'refine-recipe' as const,
        targetRef: 'recipe:daily-brief', changeJson: null };
      const routedPrepared = await materializeOrgEvaluationCandidateAsync(routedBase);
      engineState.unscoredRoot = true;
      engineState.routedLeaseRemaining = 16;
      const routed = await executeOrgEvaluationTaskAsync({
        ...routedBase, expectedManifestHash: routedPrepared.manifestHash,
        task: { key: 'held-fixture-case', prompt: 'Return the held-out answer.', outputIncludes: [], outputExcludes: [] },
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        workspacePath: workspace, guardSentinelPath: sentinel, guardNetworkUrl: 'http://127.0.0.1:1/guard',
      });
      expect(routed.sessionId).toBe('routed-session');
      expect(routed.output).toBe('routed answer');
      expect(routed.fixtureToolEvents).toEqual([{ server: 'evaluation-heldout', tool: 'read_heldout',
        callId: 'routed-read-heldout', argumentsHash: heldoutArgumentsHash, outputHash: heldoutOutputHash }]);
      expect(routed.scoredAnswer).toEqual({ turnId: 'routed-session', partIndex: 1,
        outputHash: digest('routed answer') });
      const routedHeldout = routed.toolEvents.find((event) => event.callId === 'routed-read-heldout');
      expect(routedHeldout?.turnId).toBe(routed.scoredAnswer?.turnId);
      expect(routedHeldout?.partIndex).toBeLessThan(routed.scoredAnswer?.partIndex ?? -1);
      engineState.unscoredRoot = false;
      engineState.routedLeaseRemaining = null;

      writeFileSync(engineState.ledgerPath, JSON.stringify({
        server: 'evaluation-heldout', tool: 'read_heldout', callId: 'read-heldout',
        argumentsHash: heldoutArgumentsHash, outputHash: heldoutOutputHash,
      }) + '\n');
      // Bug: absent routed baselines retained unrelated root text as a routed result and qualified from worker-writable proof.
      const absentBase = { ...base, candidateId: 'create-recipe-original', kind: 'create-recipe' as const,
        targetRef: 'recipe:new-daily-brief', changeJson: null };
      const absentPrepared = await materializeOrgEvaluationCandidateAsync(absentBase);
      const absent = await executeOrgEvaluationTaskAsync({
        ...absentBase, expectedManifestHash: absentPrepared.manifestHash,
        task: { key: 'held-fixture-case', prompt: 'Return the held-out answer.', outputIncludes: [], outputExcludes: [] },
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        workspacePath: workspace, guardSentinelPath: sentinel, guardNetworkUrl: 'http://127.0.0.1:1/guard',
      });
      expect(absent.output).toBe('');
      expect(absent.outputHash).toBe(digest(''));
      expect(absent.scoredAnswer).toBeNull();
      expect(absent.scoredOutputOrder).toBeNull();
      expect(scoreEvaluationExecution({ task: { key: 'held-fixture-case', outputIncludes: [], outputExcludes: [] },
        execution: absent, heldoutTaskKey: 'held-fixture-case', effectMissing: [], forceZeroScore: true }))
        .toMatchObject({ heldoutEvidence: false, score: 0, status: 'inconclusive',
          missing: ['held-out-fixture-read'] });

      const webhookBase = { ...base, candidateId: 'webhook-original', kind: 'webhook-wiring' as const,
        targetRef: 'webhook:new-owned-endpoint', changeJson: null };
      const webhookPrepared = await materializeOrgEvaluationCandidateAsync(webhookBase);
      const webhook = await executeOrgEvaluationTaskAsync({
        ...webhookBase, expectedManifestHash: webhookPrepared.manifestHash,
        task: { key: 'held-fixture-case', prompt: 'Return the held-out answer.', outputIncludes: [], outputExcludes: [] },
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        workspacePath: workspace, guardSentinelPath: sentinel, guardNetworkUrl: 'http://127.0.0.1:1/guard',
      });
      expect(webhook.output).toBe('');
      expect(webhook.scoredAnswer).toBeNull();
      expect(webhook.scoredOutputOrder).toBeNull();
      expect(scoreEvaluationExecution({ task: { key: 'held-fixture-case', outputIncludes: [], outputExcludes: [] },
        execution: webhook, heldoutTaskKey: 'held-fixture-case', effectMissing: [], forceZeroScore: true }))
        .toMatchObject({ heldoutEvidence: false, score: 0, status: 'inconclusive',
          missing: ['held-out-fixture-read'] });

      // Bug: the worker compared managed SKILL.md bytes to the fork's parsed-body digest and lost real skill-load proof.
      const skillBase = { ...base, candidateId: 'frontmatter-skill-original', kind: 'refine-skill' as const,
        targetRef: `skill:${frontmatterSkillId}`, changeJson: null, validationHeldout: undefined };
      const skillPrepared = await materializeOrgEvaluationCandidateAsync(skillBase);
      const skillExecution = await executeOrgEvaluationTaskAsync({
        ...skillBase, expectedManifestHash: skillPrepared.manifestHash,
        task: { key: 'skill-fixture-case', prompt: 'Load the frontmatter fixture skill.', outputIncludes: [], outputExcludes: [] },
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        workspacePath: workspace, guardSentinelPath: sentinel, guardNetworkUrl: 'http://127.0.0.1:1/guard',
      });
      expect(skillExecution.observedEffects).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'managed-skill-bytes-written', subject: 'frontmatter-fixture',
          evidenceHash: digest(readFileSync(managedSkillPath, 'utf8')) }),
        expect.objectContaining({ kind: 'skill-loaded', subject: 'frontmatter-fixture' }),
      ]));
      expect(readFileSync(fixtureDb)).toEqual(sourceBytes);
      expect(readFileSync(sourceSkill)).toEqual(sourceSkillBytes);
    } finally {
      try { db.close(); } catch { /* already closed after fixture setup */ }
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      Object.assign(env, { dbClient: previousDbClient });
      expect(homedir()).toBe(previousNativeHome);
      expect(process.env.NODE_OPTIONS).toBe(guardNodeOptions);
      if (existsSync(sentinel)) chmodSync(sentinel, 0o600);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
