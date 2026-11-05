import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORG_EVALUATION_PROPOSAL_KINDS } from '../../models/org_evaluation';
import {
  assertEvaluationWorkerInput,
  requiredEffectEvidence,
  verifyObservedEffects,
  prepareEvaluationWorkerFilesystem,
  buildEvaluationWorkerEnvironment,
  evaluationSandboxPolicy,
  evaluationArmModel,
  originalArmRequiredEffects,
  buildEvaluationWorkerRequest,
  startEvaluationHeldOutFixtureAsync,
  assertEvaluationLiveArtifactFreshness,
  createEvaluationHeldOutOracleAuthority,
  scoreEvaluationExecution,
} from '../org_evaluation_runtime';
import type { OrgEvaluationTargetSnapshot } from '../org_evaluation_fixture';
import { readEvaluationEffectiveManifest } from '../org_evaluation_worker';
import { createIsolatedTrustedMcpVerifier } from '../../security/trusted_mcp_call';
import { createTrustedMcpTestSigner } from '../../__tests__/helpers/trusted_mcp_test_proof';

const base = {
  candidateId: 'candidate-1',
  kind: 'refine-config' as const,
  targetRef: 'agent_config:fixture-agent',
  fixtureRoot: '/private/tmp/evaluation-fixture',
  fixtureDb: '/private/tmp/evaluation-fixture/rhythm.db',
  fixtureConfig: '/private/tmp/evaluation-fixture/opencode-config',
  workerRoot: '/private/tmp/evaluation-worker-1',
  enginePort: 4797,
  providerRelayUrl: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider/lease_1/v1',
};

describe('isolated org evaluation runtime contract', () => {
  it('rejects live paths, host endpoints and engine port before worker launch', () => {
    expect(() => assertEvaluationWorkerInput({ ...base, fixtureDb: '/Users/user/.config/rhythm/rhythm.db' })).toThrow();
    expect(() => assertEvaluationWorkerInput({ ...base, workerRoot: '/Users/user/Documents/Rhythm' })).toThrow();
    expect(() => assertEvaluationWorkerInput({ ...base, providerRelayUrl: 'https://api.openai.com' })).toThrow();
    expect(() => assertEvaluationWorkerInput({ ...base, enginePort: 4096 })).toThrow();
    expect(() => assertEvaluationWorkerInput(base)).not.toThrow();
  });

  it('requires an actual observable effect for every proposal kind', () => {
    for (const kind of ORG_EVALUATION_PROPOSAL_KINDS) {
      expect(requiredEffectEvidence(kind).length, kind).toBeGreaterThan(0);
      expect(verifyObservedEffects(kind, [])).toEqual({ verified: false, missing: requiredEffectEvidence(kind) });
    }
  });

  it('never treats a written permission map or installed tool metadata as behavioral proof', () => {
    expect(verifyObservedEffects('refine-scope', ['profile-projected'])).toMatchObject({ verified: false });
    expect(verifyObservedEffects('tool-install', ['tool-installed'])).toMatchObject({ verified: false });
    expect(verifyObservedEffects('refine-config', ['profile-projected', 'agent-output'])).toEqual({ verified: true, missing: [] });
  });

  it('withholds an original create-agent arm until both target absence and its actual output are observed', () => {
    // Regression: original create-agent arms could qualify after output alone even when target absence was unproven.
    expect(originalArmRequiredEffects('create-agent')).toEqual(['target-absent', 'agent-output']);
  });

  it('copies only an approved read-only fixture into a private worker root', () => {
    const root = mkdtempSync('/private/tmp/rhythm-eval-test-');
    const fixtureRoot = join(root, 'fixture');
    const workerRoot = join(root, 'worker');
    const fixtureConfig = join(fixtureRoot, 'opencode-config');
    const fixtureDb = join(fixtureRoot, 'rhythm.db');
    try {
      const skillDirectory = join(fixtureConfig, 'skills', 'fixture-skill');
      const sourceSkill = join(skillDirectory, 'SKILL.md');
      mkdirSync(skillDirectory, { recursive: true });
      writeFileSync(sourceSkill, '# Frozen skill\n', { mode: 0o400 });
      writeFileSync(join(skillDirectory, 'reference.md'), '# Reference\n', { mode: 0o400 });
      writeFileSync(fixtureDb, 'fixture-database');
      writeFileSync(join(fixtureConfig, 'opencode.json'), JSON.stringify({ mcp: { safe: { type: 'local', command: ['true'] } } }));
      chmodSync(fixtureDb, 0o400);
      chmodSync(join(fixtureConfig, 'opencode.json'), 0o400);
      const prepared = prepareEvaluationWorkerFilesystem({ ...base, fixtureRoot, fixtureDb, fixtureConfig, workerRoot });
      expect(readFileSync(prepared.dbPath, 'utf8')).toBe('fixture-database');
      expect(existsSync(join(prepared.homePath, '.config', 'opencode', 'opencode.json'))).toBe(true);
      expect(prepared.dbPath).toContain(workerRoot);

      const workerSkillDirectory = join(prepared.configPath, 'skills', 'fixture-skill');
      const workerSkill = join(workerSkillDirectory, 'SKILL.md');
      expect(readFileSync(workerSkill, 'utf8')).toBe('# Frozen skill\n');
      expect(statSync(workerSkill).mode & 0o777).toBe(0o600);
      expect(statSync(join(workerSkillDirectory, 'reference.md')).mode & 0o777).toBe(0o400);
      writeFileSync(workerSkill, '# Candidate skill\n');
      expect(readFileSync(workerSkill, 'utf8')).toBe('# Candidate skill\n');
      expect(readFileSync(sourceSkill, 'utf8')).toBe('# Frozen skill\n');
      expect(statSync(sourceSkill).mode & 0o777).toBe(0o400);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a symlink to live files inside an otherwise approved fixture', () => {
    const root = mkdtempSync('/private/tmp/rhythm-eval-test-');
    const fixtureRoot = join(root, 'fixture');
    const workerRoot = join(root, 'worker');
    const fixtureConfig = join(fixtureRoot, 'opencode-config');
    const fixtureDb = join(fixtureRoot, 'rhythm.db');
    try {
      mkdirSync(fixtureConfig, { recursive: true });
      writeFileSync(fixtureDb, 'fixture-database');
      symlinkSync('/Users/user/.config/opencode/opencode.json', join(fixtureConfig, 'opencode.json'));
      chmodSync(fixtureDb, 0o400);
      expect(() => prepareEvaluationWorkerFilesystem({ ...base, fixtureRoot, fixtureDb, fixtureConfig, workerRoot })).toThrow();
      expect(existsSync(workerRoot)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes only worker paths and a local relay to the child engine', () => {
    const environment = buildEvaluationWorkerEnvironment(base, {
      homePath: '/private/tmp/evaluation-worker-1/home',
      dbPath: '/private/tmp/evaluation-worker-1/rhythm.db',
      configPath: '/private/tmp/evaluation-worker-1/home/.config/opencode',
      workspacePath: '/private/tmp/evaluation-worker-1/workspace',
    }, '/private/tmp/evaluation-engine/opencode', 'ephemeral-relay-token');
    expect(environment.HOME).toBe('/private/tmp/evaluation-worker-1/home');
    expect(environment.DB_CLIENT).toBe('sqlite');
    expect(environment.DB_PATH).toBe('/private/tmp/evaluation-worker-1/rhythm.db');
    expect(environment.RHYTHM_OPENCODE_ENGINE_PORT).toBe('4797');
    expect(environment.PROD_API_URL).toBeUndefined();
    expect(environment.OPENAI_API_KEY).toBeUndefined();
    expect(environment.RHYTHM_EVALUATION_PROVIDER_RELAY_URL).toBe('http://127.0.0.1:4796/agent-org-proposals/evaluations/provider/lease_1/v1');
  });

  it('binds adopted-skill engine proof to parsed content while retaining the raw source digest', () => {
    // Bug: comparing the wrapped managed file's raw bytes to the frozen source made external skill adoption impossible to prove.
    const worker = { ...base, externalSource: { url: 'https://raw.githubusercontent.com/org/skills/commit/source/SKILL.md',
      sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64), receiverURL: 'http://127.0.0.1:50124', token: 'c'.repeat(64) } };
    const environment = buildEvaluationWorkerEnvironment(worker, {
      homePath: '/private/tmp/evaluation-worker-1/home',
      dbPath: '/private/tmp/evaluation-worker-1/rhythm.db',
      configPath: '/private/tmp/evaluation-worker-1/home/.config/opencode',
      workspacePath: '/private/tmp/evaluation-worker-1/workspace',
    }, '/private/tmp/evaluation-engine/opencode', 'ephemeral-relay-token');
    expect(environment.RHYTHM_EVALUATION_EXTERNAL_SOURCE_SHA256).toBe(worker.externalSource.sha256);
    expect(environment.RHYTHM_EVALUATION_EXTERNAL_SOURCE_CONTENT_SHA256).toBe(worker.externalSource.contentSha256);
  });

  it('passes a pinned npm tree only to a private tool worker', () => {
    const worker = { ...base, kind: 'tool-install' as const };
    const prepared = {
      homePath: '/private/tmp/evaluation-worker-1/home',
      dbPath: '/private/tmp/evaluation-worker-1/rhythm.db',
      configPath: '/private/tmp/evaluation-worker-1/home/.config/opencode',
      workspacePath: '/private/tmp/evaluation-worker-1/workspace',
    };
    const privateNpm = { npmRoot: '/private/tmp/evaluation-worker-1/npm-runtime',
      treeSha256: 'a'.repeat(64) };
    const environment = buildEvaluationWorkerEnvironment(worker, prepared,
      '/private/tmp/evaluation-engine/opencode', 'ephemeral-relay-token', undefined, privateNpm);
    expect(environment.RHYTHM_EVALUATION_NPM_ROOT).toBe(privateNpm.npmRoot);
    expect(environment.RHYTHM_EVALUATION_NPM_TREE_SHA256).toBe(privateNpm.treeSha256);
    expect(() => buildEvaluationWorkerEnvironment(worker, prepared,
      '/private/tmp/evaluation-engine/opencode', 'ephemeral-relay-token', undefined,
      { ...privateNpm, npmRoot: '/Users/user/.npm' })).toThrow('outside the private tool worker');
    expect(() => buildEvaluationWorkerEnvironment(base, prepared,
      '/private/tmp/evaluation-engine/opencode', 'ephemeral-relay-token', undefined,
      privateNpm)).toThrow('outside the private tool worker');
  });

  it('binds a publication receiver to only its private loopback port and synthetic token', () => {
    const worker = { ...base, publicationBaseURL: 'http://127.0.0.1:50123',
      publicationToken: 'a'.repeat(64) };
    expect(() => assertEvaluationWorkerInput(worker)).not.toThrow();
    expect(() => assertEvaluationWorkerInput({ ...worker,
      publicationBaseURL: 'http://127.0.0.1:4001' })).toThrow();
    const environment = buildEvaluationWorkerEnvironment(worker, {
      homePath: '/private/tmp/evaluation-worker-1/home',
      dbPath: '/private/tmp/evaluation-worker-1/rhythm.db',
      configPath: '/private/tmp/evaluation-worker-1/home/.config/opencode',
      workspacePath: '/private/tmp/evaluation-worker-1/workspace',
    }, '/private/tmp/evaluation-engine/opencode', 'ephemeral-relay-token');
    expect(environment.PROD_API_URL).toBe(worker.publicationBaseURL);
    expect(environment.PROD_AUTH_TOKEN).toBe(worker.publicationToken);
    const root = mkdtempSync('/private/tmp/rhythm-eval-policy-');
    try {
      const policy = evaluationSandboxPolicy({ workerRoot: root,
        programRoots: ['/usr/local/bin/node'], enginePort: 49011, relayPort: 49012,
        publicationPort: 50123 });
      expect(policy).toContain('(allow network-outbound (remote ip "localhost:50123"))');
      expect(policy).not.toContain('(allow network-outbound (remote ip "localhost:4001"))');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('denies cross-process signals and local IPC in the worker policy', () => {
    const root = mkdtempSync('/private/tmp/rhythm-eval-policy-');
    try {
      const policy = evaluationSandboxPolicy({ workerRoot: root,
        programRoots: ['/usr/local/bin/node'], enginePort: 49011, relayPort: 49012 });
      expect(policy).toContain('(deny process-info*)');
      expect(policy).toContain('(allow process-info* (target self))');
      expect(policy).toContain('(allow process-info* (target children))');
      expect(policy).toContain('(deny signal)');
      expect(policy).toContain('(deny mach-lookup)');
      expect(policy).toContain('(deny mach-task*)');
      expect(policy).toContain('(deny iokit*)');
      expect(policy).toContain('(deny appleevent-send)');
      expect(policy).toContain('(allow signal (target self))');
      expect(policy).toContain('(allow signal (target children))');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the validation oracle out of config and worker-visible task bytes while serving it only through heldout MCP', async () => {
    // Regression: a workspace request fixture exposed the held-out oracle before evaluation-heldout was called.
    const root = mkdtempSync('/private/tmp/rhythm-eval-heldout-runtime-');
    const taskKey = 'heldout-runtime-key';
    const oracle = 'runtime-memory-only-oracle';
    const signer = createTrustedMcpTestSigner();
    const verifier = createIsolatedTrustedMcpVerifier(signer.publicDocument);
    try {
      const fixture = await startEvaluationHeldOutFixtureAsync({
        workerRoot: root, jobId: 'heldout-runtime-job', taskKey, oracle, verifier,
      });
      const configPath = join(root, 'opencode.json');
      writeFileSync(configPath, JSON.stringify({ mcp: {
        'evaluation-fixture': { type: 'local', command: ['node', 'fixture.js'] },
      } }));
      fixture.configure(configPath);
      const workerVisible = buildEvaluationWorkerRequest({
        request: { candidateId: 'heldout-candidate', kind: 'refine-config', targetRef: 'agent_config:heldout',
          changeJson: '{}', baseline: false, profileIds: ['heldout'],
          executionModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
          proposal: { title: 'Held-out', rationale: 'Fixture boundary', securityNote: null } },
        prepared: { dbPath: join(root, 'rhythm.db'), workspacePath: join(root, 'workspace') },
        workerRoot: root,
        execution: { expectedManifestHash: 'a'.repeat(64), task: { key: taskKey,
          prompt: 'Use evaluation-heldout.', outputIncludes: [], outputExcludes: [] },
          model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
          guardSentinelPath: join(root, 'guard'), guardNetworkUrl: 'http://127.0.0.1:49012/guard' },
        validationHeldout: fixture.validationHeldout,
      });
      expect(readFileSync(configPath, 'utf8')).not.toContain(oracle);
      expect(JSON.stringify(workerVisible)).toContain(taskKey);
      expect(JSON.stringify(workerVisible)).not.toContain(oracle);
      const signed = signer.signCall({ sdkSessionId: 'evaluation-session', turnId: 'evaluation-turn',
        agentName: 'evaluation-agent', toolCallId: 'heldout-runtime-call' }, 'read_heldout', { key: taskKey });
      const response = await fetch(fixture.baseURL, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: 'read_heldout', arguments: { key: taskKey },
          _meta: { 'com.vcrc.rhythm/security-context': { ...signed.context, proof: signed.proof } },
        } }), });
      expect(response.status).toBe(200);
      expect(JSON.parse(await response.text())).toMatchObject({ result: { content: [{ text: JSON.stringify({ key: oracle }) }] } });
      expect(fixture.receipts()).toEqual([{
        jobId: 'heldout-runtime-job', sessionId: 'evaluation-session', turnId: 'evaluation-turn',
        callId: 'heldout-runtime-call', taskKey,
        argumentsHash: createHash('sha256').update(JSON.stringify({ key: taskKey })).digest('hex'),
        outputHash: createHash('sha256').update(JSON.stringify({ key: oracle })).digest('hex'),
      }]);
      const ledger = readFileSync(join(root, 'mcp-fixture', 'effects.jsonl'), 'utf8');
      expect(ledger).not.toContain(oracle);
      const policy = evaluationSandboxPolicy({ workerRoot: root, programRoots: ['/usr/local/bin/node'],
        enginePort: 49011, relayPort: 49012, heldoutPort: fixture.port });
      expect(policy).toContain(`(allow network-outbound (remote ip "localhost:${fixture.port}"))`);
      await fixture.close();
    } finally {
      verifier.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scores frozen normal output assertions while requiring held-out call evidence separately', () => {
    // Bug: validation replaced the frozen task assertions with the oracle, so untested answers could score as a pass.
    const output = 'ACTIONS: preserve the reviewed service details.';
    const outputHash = createHash('sha256').update(output).digest('hex');
    const heldoutOutputHash = createHash('sha256').update('{"key":"opaque-heldout-value"}').digest('hex');
    const task = { key: 'heldout-scoring-case', prompt: 'Return ACTIONS.',
      outputIncludes: ['ACTIONS'], outputExcludes: ['OMIT_ACTIONS'] };
    const execution = {
      sessionId: 'logical-validation-turn', output, outputHash,
      scoredAnswer: { turnId: 'logical-validation-turn', partIndex: 2, outputHash },
      toolEvents: [{ type: 'tool' as const, name: 'mcp_dispatch', status: 'completed',
        callId: 'heldout-read', turnId: 'logical-validation-turn', partIndex: 1,
        resultContentHashes: [heldoutOutputHash], dispatch: { family: 'mcp', action: 'execute',
          name: 'evaluation-heldout_read_heldout',
          argumentsHash: createHash('sha256').update(JSON.stringify({ key: task.key })).digest('hex') },
        part: { type: 'tool', tool: 'mcp_dispatch', callID: 'heldout-read',
          sessionID: 'logical-validation-turn', messageID: 'heldout-tool-turn',
          state: { status: 'completed' } } }],
      fixtureToolEvents: [{ server: 'evaluation-heldout', tool: 'read_heldout', callId: 'heldout-read',
        argumentsHash: createHash('sha256').update(JSON.stringify({ key: task.key })).digest('hex'),
        outputHash: heldoutOutputHash }],
      parentHeldoutReceipts: [{ jobId: 'heldout-scoring-job', sessionId: 'logical-validation-turn',
        turnId: 'heldout-tool-turn', callId: 'heldout-read', taskKey: task.key,
        argumentsHash: createHash('sha256').update(JSON.stringify({ key: task.key })).digest('hex'),
        outputHash: heldoutOutputHash }],
      parentRouteAttestation: { jobId: 'heldout-scoring-job', taskKey: task.key,
        route: 'root' as const, sessionId: 'logical-validation-turn', outputHash },
    };
    expect(scoreEvaluationExecution({ task, execution, heldoutTaskKey: task.key,
      jobId: 'heldout-scoring-job', effectMissing: [] })).toEqual({
      positiveChecksMatched: ['ACTIONS'], forbiddenChecksMatched: [], heldoutEvidence: true,
      missing: [], score: 1, status: 'pass',
    });
    expect(scoreEvaluationExecution({ task, execution: { ...execution, parentHeldoutReceipts: [] },
      heldoutTaskKey: task.key, jobId: 'heldout-scoring-job', effectMissing: [] })).toMatchObject({
      positiveChecksMatched: ['ACTIONS'], heldoutEvidence: false,
      missing: ['held-out-fixture-read'], score: 1, status: 'inconclusive',
    });
    expect(scoreEvaluationExecution({ task, execution: { ...execution, toolEvents: execution.toolEvents.map((event) => ({
      ...event, part: { ...event.part, sessionID: 'other-engine-session' },
    })) }, heldoutTaskKey: task.key, jobId: 'heldout-scoring-job', effectMissing: [] })).toMatchObject({
      // Bug: a receipt from one engine session could be paired with forged history from another session.
      heldoutEvidence: false, missing: ['held-out-fixture-read'], score: 1, status: 'inconclusive',
    });
    expect(scoreEvaluationExecution({ task, execution: {
      ...execution,
      // Bug: a real held-out call from an unselected session could be relabeled by mutable worker JSON.
      parentRouteAttestation: { ...execution.parentRouteAttestation, route: 'routed' as const,
        sessionId: 'selected-routed-session' },
    }, heldoutTaskKey: task.key, jobId: 'heldout-scoring-job', effectMissing: [] })).toMatchObject({
      heldoutEvidence: false, missing: ['held-out-fixture-read'], score: 1, status: 'inconclusive',
    });
  });

  it('checks forbidden terms outside the required tokens, so a case cannot be unsatisfiable by construction', () => {
    // Bug: the Reviewer wrote includes READY-2753178d4e39 / excludes "4"; every candidate scored 0 forever.
    const task = { key: 'arbitrary-question', outputIncludes: ['READY-2753178d4e39'], outputExcludes: ['WRONG-2753178d4e39', '4', 'four'] };
    const score = (output: string) => scoreEvaluationExecution({ task,
      execution: { output, toolEvents: [], parentHeldoutReceipts: [] } as never, effectMissing: [] });
    expect(score('READY-2753178d4e39')).toMatchObject({ forbiddenChecksMatched: [], score: 1, status: 'pass' });
    expect(score('READY-2753178d4e39 4')).toMatchObject({ forbiddenChecksMatched: ['4'], score: 0 });
    expect(score('ready-2753178d4e39, the answer is four')).toMatchObject({ forbiddenChecksMatched: ['four'], score: 0 });
    expect(score('WRONG-2753178d4e39')).toMatchObject({ forbiddenChecksMatched: ['WRONG-2753178d4e39', '4'], score: 0 });
  });

  it('binds frozen normal assertions to one parent-memory oracle authority across validation arms', () => {
    // Bug: validation rejected normal assertions and minted separate oracles for original/final arms.
    const authority = createEvaluationHeldOutOracleAuthority();
    const original = authority.acquire('evaluation-job', 'heldout-authority-case');
    const final = authority.acquire('evaluation-job', 'heldout-authority-case');
    const otherTask = authority.acquire('evaluation-job', 'other-heldout-case');
    expect(final).toBe(original);
    expect(otherTask).not.toBe(original);
    expect(original.oracle).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    authority.release('evaluation-job', 'heldout-authority-case');
  });

  it('refuses a held-out network exception for a reserved or existing worker port', () => {
    // Regression: an arbitrary heldoutPort could reopen the live API or engine through the worker sandbox.
    const root = mkdtempSync('/private/tmp/rhythm-eval-policy-');
    try {
      expect(() => evaluationSandboxPolicy({ workerRoot: root, programRoots: ['/usr/local/bin/node'],
        enginePort: 49011, relayPort: 49012, heldoutPort: 4001 })).toThrow('held-out port');
      expect(() => evaluationSandboxPolicy({ workerRoot: root, programRoots: ['/usr/local/bin/node'],
        enginePort: 49011, relayPort: 49012, heldoutPort: 49011 })).toThrow('held-out port');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects a stale dynamic timing artifact and a mismatched fork binary before a gated live evaluation can import them', () => {
    // Bug: touched top-level dist files could hide stale routed timing modules and an unrelated fork binary.
    const root = mkdtempSync('/private/tmp/rhythm-eval-artifact-');
    const sourceRoot = join(root, 'src', 'services');
    const artifactRoot = join(root, 'dist', 'services');
    const engineBinary = join(root, 'opencode');
    const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const forkSourceTree = execFileSync('git', ['rev-parse', `${sourceRevision}:apps/opencode_fork`], {
      encoding: 'utf8',
    }).trim();
    try {
      const sources = new Map([
        ['services/org_evaluation_runtime.ts', 'export const runtime = true;'],
        ['services/org_evaluation_worker_entry.ts', 'export const workerEntry = true;'],
        ['services/org_evaluation_worker.ts', 'export const worker = true;'],
        ['services/org_evaluation_recipe_schedule_effects.ts', 'export const recipeEffects = true;'],
        ['services/org_evaluation_schedule_timing.ts', 'export const timing = true;'],
        ['services/schedule_next_run.ts', 'export const nextRun = true;'],
        ['models/org_evaluation_effect_evidence.ts', 'export const evidence = true;'],
      ]);
      const artifacts = new Map([
        ['services/org_evaluation_runtime.js', "require('../models/org_evaluation_effect_evidence');"],
        ['services/org_evaluation_worker_entry.js', "require('./org_evaluation_worker');"],
        ['services/org_evaluation_worker.js', "require('./org_evaluation_recipe_schedule_effects');"],
        ['services/org_evaluation_recipe_schedule_effects.js', "require('./org_evaluation_schedule_timing');"],
        ['services/org_evaluation_schedule_timing.js', "require('./schedule_next_run');"],
        ['services/schedule_next_run.js', 'exports.nextRun = true;'],
        ['models/org_evaluation_effect_evidence.js', 'exports.evidence = true;'],
      ]);
      for (const [path, content] of sources) {
        const file = join(root, 'src', path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content);
      }
      for (const [path, content] of artifacts) {
        const file = join(root, 'dist', path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content);
      }
      writeFileSync(engineBinary, 'actual fork binary');
      const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
      const entries = [...artifacts.keys()].sort((left, right) => left.localeCompare(right)).map((artifact) => {
        const source = artifact.replace(/\.js$/, '.ts');
        return { source, artifact, sourceSha256: sha256(sources.get(source)!),
          artifactSha256: sha256(artifacts.get(artifact)!) };
      });
      const identity = { schemaVersion: 1, sourceRevision, entries: entries.map((entry) =>
        entry.artifact === 'services/schedule_next_run.js'
          ? { ...entry, artifactSha256: sha256('stale dynamic dependency') } : entry),
      forkSourceTree, forkBinarySha256: sha256('reviewed fork binary') };
      const contentDigest = sha256(JSON.stringify({ sourceRevision: identity.sourceRevision,
        entries: identity.entries, forkSourceTree: identity.forkSourceTree,
        forkBinarySha256: identity.forkBinarySha256 }));
      const identityPath = join(root, 'dist', 'org-evaluation-live-build-identity.json');
      writeFileSync(identityPath, JSON.stringify({ ...identity, contentDigest }));
      expect(() => assertEvaluationLiveArtifactFreshness({ sourceRoot, artifactRoot,
        modules: ['org_evaluation_runtime'], identityPath, engineBinary, sourceRevision } as never))
        .toThrow('artifact digest mismatch');
      const binaryIdentity = { schemaVersion: 1 as const, sourceRevision, entries,
        forkSourceTree, forkBinarySha256: sha256('reviewed fork binary') };
      writeFileSync(identityPath, JSON.stringify({ ...binaryIdentity,
        contentDigest: sha256(JSON.stringify({ sourceRevision: binaryIdentity.sourceRevision,
          entries: binaryIdentity.entries, forkSourceTree: binaryIdentity.forkSourceTree,
          forkBinarySha256: binaryIdentity.forkBinarySha256 })) }));
      expect(() => assertEvaluationLiveArtifactFreshness({ sourceRoot, artifactRoot,
        modules: ['org_evaluation_runtime'], identityPath, engineBinary, sourceRevision } as never))
        .toThrow('fork binary digest mismatch');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects a fork binary identity bound to a different reviewed source or stale provenance marker', () => {
    // Bug: an old fork binary could be hashed into a current-tree identity without proving which source built it.
    const root = mkdtempSync('/private/tmp/rhythm-eval-fork-source-');
    const sourceRoot = join(root, 'src', 'services');
    const artifactRoot = join(root, 'dist', 'services');
    const engineBinary = join(root, 'opencode');
    const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const currentForkSourceTree = execFileSync('git', ['rev-parse', `${sourceRevision}:apps/opencode_fork`], {
      encoding: 'utf8',
    }).trim();
    try {
      const sources = new Map([
        ['services/org_evaluation_runtime.ts', 'export const runtime = true;'],
        ['services/org_evaluation_worker_entry.ts', 'export const workerEntry = true;'],
      ]);
      const artifacts = new Map([
        ['services/org_evaluation_runtime.js', 'exports.runtime = true;'],
        ['services/org_evaluation_worker_entry.js', 'exports.workerEntry = true;'],
      ]);
      for (const [path, content] of sources) {
        const file = join(root, 'src', path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content);
      }
      for (const [path, content] of artifacts) {
        const file = join(root, 'dist', path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content);
      }
      const expectedVersion = `0.0.0-rhythm-${sourceRevision}-${currentForkSourceTree}`;
      const writeEngine = (version: string): string => {
        if (existsSync(engineBinary)) chmodSync(engineBinary, 0o700);
        writeFileSync(engineBinary, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
        chmodSync(engineBinary, 0o500);
        return sha256(readFileSync(engineBinary));
      };
      const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
      const entries = [...artifacts.keys()].sort((left, right) => left.localeCompare(right)).map((artifact) => {
        const source = artifact.replace(/\.js$/, '.ts');
        return { source, artifact, sourceSha256: sha256(sources.get(source)!),
          artifactSha256: sha256(artifacts.get(artifact)!) };
      });
      const identity = { schemaVersion: 1 as const, sourceRevision, entries,
        forkSourceTree: 'f'.repeat(40), forkBinarySha256: writeEngine(`0.0.0-rhythm-${'f'.repeat(40)}-${'e'.repeat(40)}`) };
      const contentDigest = () => sha256(JSON.stringify({ sourceRevision: identity.sourceRevision,
        entries: identity.entries, forkSourceTree: identity.forkSourceTree,
        forkBinarySha256: identity.forkBinarySha256 }));
      const identityPath = join(root, 'dist', 'org-evaluation-live-build-identity.json');
      writeFileSync(identityPath, JSON.stringify({ ...identity, contentDigest: contentDigest() }));
      expect(() => assertEvaluationLiveArtifactFreshness({ sourceRoot, artifactRoot,
        identityPath, engineBinary, sourceRevision })).toThrow('fork source tree differs from reviewed source');

      identity.forkSourceTree = currentForkSourceTree;
      writeFileSync(identityPath, JSON.stringify({ ...identity, contentDigest: contentDigest() }));
      expect(() => assertEvaluationLiveArtifactFreshness({ sourceRoot, artifactRoot,
        identityPath, engineBinary, sourceRevision })).toThrow('fork binary provenance differs from reviewed source');

      identity.forkBinarySha256 = writeEngine(expectedVersion);
      writeFileSync(identityPath, JSON.stringify({ ...identity, contentDigest: contentDigest() }));
      const assertFreshness = () => assertEvaluationLiveArtifactFreshness({ sourceRoot, artifactRoot,
        identityPath, engineBinary, sourceRevision });
      const repositoryRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
      const dirtyForkSource = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'apps/opencode_fork'], {
        cwd: repositoryRoot, encoding: 'utf8',
      }).trim();
      if (dirtyForkSource) {
        expect(assertFreshness).toThrow('Live evaluation fork source has uncommitted changes');
      } else {
        expect(assertFreshness()).toBe(join(artifactRoot, 'org_evaluation_runtime.js'));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('uses the verified old agent for a create-agent control and the new agent fallback for candidates', () => {
    const snapshot = {
      schemaVersion: 1, kind: 'create-agent', targetRef: 'agent_config:new-agent', targetRevision: 'absent',
      effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      profiles: [{ id: 'old-agent', label: 'Old agent', systemPrompt: null, revision: 1,
        allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
        allowedDelegatesJson: '[]', isManager: false,
        modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5' }],
      skills: [], schedules: [], recipes: [], managedSkillFiles: [],
      creationControl: { targetName: 'new-agent', absenceKind: 'agent_configs', baselineProfileId: 'old-agent',
        evidenceSessionIds: ['one', 'two'], catalogFingerprint: 'x', dependencyFingerprints: {} },
    } as OrgEvaluationTargetSnapshot;
    expect(evaluationArmModel(snapshot, 'create-agent', '{}', 'original')).toEqual({
      providerID: 'anthropic', modelID: 'claude-sonnet-4-5',
    });
    expect(evaluationArmModel(snapshot, 'create-agent', '{}', 'variant')).toEqual({
      providerID: 'anthropic', modelID: 'claude-sonnet-4-6',
    });
    expect(evaluationArmModel({ ...snapshot, kind: 'refine-config' }, 'refine-config', JSON.stringify({
      configPatch: { field: 'model', value: 'openai/gpt-6.1-sol' },
    }), 'variant')).toEqual({ providerID: 'openai', modelID: 'gpt-6.1-sol' });
  });

  it('binds generated creation rows by logical identity while retaining behavioral fields', () => {
    const home = mkdtempSync('/private/tmp/rhythm-eval-manifest-');
    const left = new Database(':memory:');
    const right = new Database(':memory:');
    const model = { providerID: 'anthropic' as const, modelID: 'claude-sonnet-4-5' };
    try {
      for (const db of [left, right]) db.exec(`
        CREATE TABLE agent_cookbook (id TEXT, title TEXT, steps_json TEXT, bound_config_id TEXT);
        CREATE TABLE agent_webhook_endpoints (id TEXT, name TEXT, secret TEXT, target_prompt TEXT);
      `);
      left.prepare('INSERT INTO agent_cookbook VALUES (?,?,?,?)')
        .run('11111111-1111-4111-8111-111111111111', 'Launch', '["step"]', 'agent-1');
      right.prepare('INSERT INTO agent_cookbook VALUES (?,?,?,?)')
        .run('22222222-2222-4222-8222-222222222222', 'Launch', '["step"]', 'agent-1');
      const recipeTarget = { kind: 'create-recipe' as const, targetRef: 'recipe:Launch' };
      expect(readEvaluationEffectiveManifest(left, home, model, recipeTarget).manifestHash)
        .toBe(readEvaluationEffectiveManifest(right, home, model, recipeTarget).manifestHash);
      right.prepare('UPDATE agent_cookbook SET steps_json=?').run('["different"]');
      expect(readEvaluationEffectiveManifest(left, home, model, recipeTarget).manifestHash)
        .not.toBe(readEvaluationEffectiveManifest(right, home, model, recipeTarget).manifestHash);
      left.prepare('DELETE FROM agent_cookbook').run();
      right.prepare('DELETE FROM agent_cookbook').run();
      left.prepare('INSERT INTO agent_webhook_endpoints VALUES (?,?,?,?)')
        .run('33333333-3333-4333-8333-333333333333', 'Launch hook', 'a'.repeat(32), 'Run task');
      right.prepare('INSERT INTO agent_webhook_endpoints VALUES (?,?,?,?)')
        .run('44444444-4444-4444-8444-444444444444', 'Launch hook', 'b'.repeat(32), 'Run task');
      const webhookTarget = { kind: 'webhook-wiring' as const, targetRef: 'webhook:Launch hook' };
      expect(readEvaluationEffectiveManifest(left, home, model, webhookTarget).manifestHash)
        .toBe(readEvaluationEffectiveManifest(right, home, model, webhookTarget).manifestHash);
      right.prepare('UPDATE agent_webhook_endpoints SET target_prompt=?').run('Different task');
      expect(readEvaluationEffectiveManifest(left, home, model, webhookTarget).manifestHash)
        .not.toBe(readEvaluationEffectiveManifest(right, home, model, webhookTarget).manifestHash);
    } finally {
      left.close(); right.close(); rmSync(home, { recursive: true, force: true });
    }
  });

  it('includes observed remote publication state in the exact effective manifest', () => {
    const home = mkdtempSync('/private/tmp/rhythm-eval-publication-manifest-');
    const db = new Database(':memory:');
    const model = { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' };
    try {
      const target = { kind: 'publish-skill-to-org' as const, targetRef: 'skill:sample',
        publicationStateHash: 'a'.repeat(64) };
      const first = readEvaluationEffectiveManifest(db, home, model, target);
      const second = readEvaluationEffectiveManifest(db, home, model,
        { ...target, publicationStateHash: 'b'.repeat(64) });
      expect(first.manifestHash).not.toBe(second.manifestHash);
    } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
  });
});
