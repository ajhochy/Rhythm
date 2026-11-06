import Database from 'better-sqlite3';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { setDb } from '../../database/db';
import { env } from '../../config/env';
import { buildEvaluationWorkerEnvironment, prepareEvaluationWorkerFilesystem, type EvaluationWorkerInput } from '../org_evaluation_runtime';
import { runMigrations } from '../../database/migrations';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { materializeOrgEvaluationCandidateAsync, type EvaluationMaterializeRequest } from '../org_evaluation_worker';

const engine = vi.hoisted(() => ({
  listMcp: vi.fn(),
  listSkills: vi.fn(),
  reloadConfig: vi.fn(),
}));

vi.mock('../opencode_engine', () => ({
  opencodeClient: {
    get isReady() { return true; },
    listMcp: (...args: unknown[]) => engine.listMcp(...args),
    listSkills: (...args: unknown[]) => engine.listSkills(...args),
    reloadConfig: (...args: unknown[]) => engine.reloadConfig(...args),
  },
}));

type WorkerFixture = { root: string; dbPath: string; home: string };
const isolatedOutputEnvNames = [
  'RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_LEGACY_MANAGED_SKILLS_DIR', 'RHYTHM_MANAGED_COMMANDS_DIR',
  'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_EVALUATION_WORKER_ROOT',
  'RHYTHM_EVALUATION_NPM_ROOT', 'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'XDG_STATE_HOME',
  'OPENCODE_TEST_HOME', 'RHYTHM_API_LOG_PATH', 'RHYTHM_ORG_INSTRUCTIONS_FILE', 'MEMORY_VAULT_PATH',
  'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT', 'LIVE_ARTIFACT_STORAGE_DIR', 'ARTIFACT_STORAGE_ROOT',
  'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE', 'VITEST', 'NODE_ENV',
] as const;

function request(fixture: WorkerFixture, baseline: boolean): EvaluationMaterializeRequest {
  return {
    candidateId: baseline ? 'create-agent-original' : 'create-agent-candidate',
    kind: 'create-agent',
    targetRef: 'agent_config:new-helper',
    changeJson: baseline ? '{}' : JSON.stringify({
      agentSlug: 'new-helper', label: 'New helper',
      systemPrompt: 'Use the approved fixture only.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
    }),
    baseline, dbPath: fixture.dbPath, workerRoot: fixture.root, profileIds: ['baseline-agent'],
    executionModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
    proposal: { title: 'Create helper', rationale: 'Covered by the disposable fixture.', securityNote: null },
  };
}

async function withWorker(run: (fixture: WorkerFixture) => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  const previousDbClient = env.dbClient;
  const guardNodeOptions = process.env.NODE_OPTIONS;
  const previousNativeHome = homedir();
  const parentTmp = realpathSync(tmpdir());
  if (parentTmp !== '/private/tmp' && !parentTmp.startsWith('/private/tmp/')) throw new Error('Parent must provide an owned private TMPDIR');
  const root = mkdtempSync(join(parentTmp, 'rhythm-evaluation-create-agent-'));
  chmodSync(root, 0o700);
  const rootIdentity = lstatSync(root);
  const fixtureRoot = join(root, 'fixture');
  const fixtureDb = join(fixtureRoot, 'rhythm.db');
  const fixtureConfig = join(fixtureRoot, 'opencode-config');
  const workerRoot = join(root, 'worker');
  mkdirSync(fixtureConfig, { recursive: true, mode: 0o700 });
  const source = new Database(fixtureDb);
  try {
    runMigrations(source);
    const old = setDb(source);
    try {
      new AgentConfigsRepository().insert({ id: 'baseline-agent', label: 'Baseline agent', icon: 'fixture',
        systemPrompt: 'Answer only from the fixture.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
        modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6' });
    } finally { setDb(old); }
  } finally { source.close(); }
  chmodSync(fixtureDb, 0o400);
  writeFileSync(join(fixtureConfig, 'opencode.json'), JSON.stringify({ mcp: {
    'fixture-noop': { type: 'local', command: ['/usr/bin/true'] },
  } }), { mode: 0o400 });
  const sourceBytes = readFileSync(fixtureDb);
  let passed = false;
  try {
    const input: EvaluationWorkerInput = { candidateId: 'create-agent-fixture', kind: 'create-agent',
      targetRef: 'agent_config:new-helper', fixtureRoot, fixtureDb, fixtureConfig, workerRoot,
      enginePort: 62101, providerRelayUrl: 'http://127.0.0.1:62102/agent-org-proposals/evaluations/provider/fixture_only/v1' };
    const prepared = prepareEvaluationWorkerFilesystem(input);
    const workerEnvironment = buildEvaluationWorkerEnvironment(input, prepared,
      join(root, 'opencode'), 'synthetic-worker-relay-never-used');
    for (const name of new Set([...Object.keys(workerEnvironment), ...isolatedOutputEnvNames])) {
      previous.set(name, process.env[name]);
      delete process.env[name];
    }
    for (const [name, value] of Object.entries(workerEnvironment)) {
      if (value !== undefined) process.env[name] = value;
    }
    Object.assign(env, { dbClient: 'sqlite' });
    // Vitest threads only change their JS environment view; the real writer uses native homedir().
    // Require the parent's --pool=forks wrapper and fail BEFORE the trusted opener/materializer.
    if (resolve(homedir()) !== prepared.homePath) throw new Error('Worker fixture requires forked native HOME alignment');
    expect(process.env.NODE_OPTIONS).toBe(guardNodeOptions);
    engine.listMcp.mockReset().mockResolvedValue({});
    engine.listSkills.mockReset().mockResolvedValue([]);
    engine.reloadConfig.mockReset().mockResolvedValue(true);
    await run({ root: workerRoot, dbPath: prepared.dbPath, home: prepared.homePath });
    expect(readFileSync(fixtureDb)).toEqual(sourceBytes);
    passed = true;
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    Object.assign(env, { dbClient: previousDbClient });
    expect(homedir()).toBe(previousNativeHome);
    expect(process.env.NODE_OPTIONS).toBe(guardNodeOptions);
    // Retain failure evidence. Successful cleanup still requires our exact original directory inode.
    const current = lstatSync(root);
    if (passed && current.isDirectory() && !current.isSymbolicLink() && current.dev === rootIdentity.dev &&
        current.ino === rootIdentity.ino && current.uid === rootIdentity.uid && realpathSync(root) === root) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

describe('create-agent evaluation materialization', () => {
  it('proves the original arm has no target profile or projected target file', async () => {
    // Bug this catches: an original create-agent arm could silently run after its supposedly absent target appeared.
    await withWorker(async (fixture) => {
      const result = await materializeOrgEvaluationCandidateAsync(request(fixture, true));
      const copied = new Database(fixture.dbPath, { readonly: true });
      try {
        expect(copied.prepare('SELECT id FROM agent_configs WHERE id = ?').get('new-helper')).toBeUndefined();
      } finally { copied.close(); }
      expect(existsSync(join(fixture.home, '.config', 'opencode', 'agents', 'baseline-agent.md'))).toBe(true);
      expect(existsSync(join(fixture.home, '.config', 'opencode', 'agents', 'new-helper.md'))).toBe(false);
      expect(result.effectEvents).toContain('target-absent');
    });
  });

  it('projects the exact newly applied profile before the candidate can execute it', async () => {
    // Bug this catches: create-agent inserted the target row after the worker had projected only baseline profiles.
    await withWorker(async (fixture) => {
      const result = await materializeOrgEvaluationCandidateAsync(request(fixture, false));
      const copied = new Database(fixture.dbPath, { readonly: true });
      try {
        expect(copied.prepare('SELECT id, system_prompt, allowed_mcps_json, allowed_skills_json FROM agent_configs WHERE id = ?')
          .get('new-helper')).toEqual({ id: 'new-helper', system_prompt: 'Use the approved fixture only.',
            allowed_mcps_json: '[]', allowed_skills_json: '[]' });
      } finally { copied.close(); }
      const target = join(fixture.home, '.config', 'opencode', 'agents', 'new-helper.md');
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, 'utf8')).toContain('Use the approved fixture only.');
      expect(result.effectEvents).toContain('profile-projected');
    });
  });
});
