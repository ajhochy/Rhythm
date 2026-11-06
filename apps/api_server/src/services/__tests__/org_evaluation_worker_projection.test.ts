import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb, setDb } from '../../database/db';
import { env } from '../../config/env';
import { buildEvaluationWorkerEnvironment, prepareEvaluationWorkerFilesystem, type EvaluationWorkerInput } from '../org_evaluation_runtime';
import { runMigrations } from '../../database/migrations';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import * as projection from '../agent_profile_projection_service';
import { materializeOrgEvaluationCandidateAsync, type EvaluationMaterializeRequest } from '../org_evaluation_worker';

const engine = vi.hoisted(() => ({ initialize: vi.fn(), dispose: vi.fn() }));
vi.mock('../opencode_engine', () => ({
  opencodeClient: { isReady: true, listMcp: async () => ({}), listSkills: async () => [], reloadConfig: async () => true },
}));
vi.mock('../opencode_client_service', () => ({
  OpencodeClientService: class {
    initialize = engine.initialize;
    disposeEvaluationAsync = engine.dispose;
  },
}));

const isolatedOutputEnvNames = [
  'RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_LEGACY_MANAGED_SKILLS_DIR', 'RHYTHM_MANAGED_COMMANDS_DIR',
  'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_EVALUATION_WORKER_ROOT',
  'RHYTHM_EVALUATION_NPM_ROOT', 'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'XDG_STATE_HOME',
  'OPENCODE_TEST_HOME', 'RHYTHM_API_LOG_PATH', 'RHYTHM_ORG_INSTRUCTIONS_FILE', 'MEMORY_VAULT_PATH',
  'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT', 'LIVE_ARTIFACT_STORAGE_DIR', 'ARTIFACT_STORAGE_ROOT',
  'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE', 'VITEST', 'NODE_ENV',
] as const;
type ProjectionFixture = {
  dbPath: string;
  profilePath: string;
  revision: number;
  request: EvaluationMaterializeRequest;
};

async function withProjectionWorker(check: (fixture: ProjectionFixture) => Promise<void>): Promise<void> {
  const previous = new Map<string, string | undefined>();
  const previousDbClient = env.dbClient;
  const guardNodeOptions = process.env.NODE_OPTIONS;
  const previousNativeHome = homedir();
  const parentTmp = realpathSync(tmpdir());
  if (parentTmp !== '/private/tmp' && !parentTmp.startsWith('/private/tmp/')) throw new Error('Parent must provide an owned private TMPDIR');
  // Retain all owned fixture/copy evidence on every outcome, as before.
  const root = mkdtempSync(join(parentTmp, 'rhythm-worker-projection-'));
  chmodSync(root, 0o700);
  const fixtureRoot = join(root, 'fixture');
  const fixtureDb = join(fixtureRoot, 'rhythm.db');
  const fixtureConfig = join(fixtureRoot, 'opencode-config');
  const workerRoot = join(root, 'worker');
  mkdirSync(fixtureConfig, { recursive: true, mode: 0o700 });
  const source = new Database(fixtureDb);
  let revision: number;
  try {
    runMigrations(source);
    const before = setDb(source);
    try {
      const configs = new AgentConfigsRepository();
      configs.insert({ id: 'captured-profile', label: 'Captured profile', icon: 'fixture',
        systemPrompt: 'Use only the captured fixture.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
        modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6' });
      configs.update('captured-profile', { systemPrompt: 'Use the latest captured revision only.' });
      revision = configs.getById('captured-profile')!.revision;
    } finally { setDb(before); }
  } finally { source.close(); }
  chmodSync(fixtureDb, 0o400);
  writeFileSync(join(fixtureConfig, 'opencode.json'), JSON.stringify({ mcp: {
    'fixture-noop': { type: 'local', command: ['/usr/bin/true'] },
  } }), { mode: 0o400 });
  const sourceBytes = readFileSync(fixtureDb);
  try {
    const input: EvaluationWorkerInput = { candidateId: 'projection-fixture', kind: 'refine-config',
      targetRef: 'agent_config:captured-profile', fixtureRoot, fixtureDb, fixtureConfig, workerRoot,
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
    engine.initialize.mockReset().mockResolvedValue(undefined);
    engine.dispose.mockReset().mockResolvedValue(undefined);
    await check({ dbPath: prepared.dbPath, revision,
      profilePath: join(prepared.homePath, '.config', 'opencode', 'agents', 'captured-profile.md'),
      request: { candidateId: 'projection-original', kind: 'refine-config', targetRef: 'agent_config:captured-profile',
        changeJson: null, baseline: true, dbPath: prepared.dbPath, workerRoot, profileIds: ['captured-profile'],
        executionModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        bootstrapEngine: true, workspacePath: prepared.workspacePath,
        proposal: { title: 'Private projection', rationale: 'Controlled materializer regression.', securityNote: null } } });
    expect(readFileSync(fixtureDb)).toEqual(sourceBytes);
  } finally {
    vi.restoreAllMocks();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    Object.assign(env, { dbClient: previousDbClient });
    expect(homedir()).toBe(previousNativeHome);
    expect(process.env.NODE_OPTIONS).toBe(guardNodeOptions);
  }
}

afterEach(() => vi.restoreAllMocks());

describe('evaluation worker profile projection boundary', () => {
  it('records the latest captured revision in the private ledger before engine bootstrap', async () => {
    // The old direct writer produced a file while silently bypassing the
    // durable projection ledger used to detect an unmaterialized revision.
    await withProjectionWorker(async fixture => {
      engine.initialize.mockImplementation(async () => {
        expect(getDb().name).toBe(fixture.dbPath);
        expect(getDb().prepare(`SELECT profile_id, file_projected_revision, projection_state, last_error_code
          FROM agent_profile_projections WHERE profile_id = ?`).get('captured-profile')).toEqual({
          profile_id: 'captured-profile', file_projected_revision: fixture.revision,
          projection_state: 'projected', last_error_code: null,
        });
        expect(readFileSync(fixture.profilePath, 'utf8')).toContain('Use the latest captured revision only.');
      });
      const result = await materializeOrgEvaluationCandidateAsync(fixture.request);
      expect(result.applied).toBe(false);
      expect(engine.initialize).toHaveBeenCalledTimes(1);
      expect(engine.dispose).toHaveBeenCalledTimes(1);
      const copied = new Database(fixture.dbPath, { readonly: true });
      try {
        expect(copied.prepare('SELECT revision FROM agent_configs WHERE id = ?').get('captured-profile'))
          .toEqual({ revision: fixture.revision });
      } finally { copied.close(); }
    });
  });

  it.each<projection.ProjectionOutcome>([
    { kind: 'missing' },
    { kind: 'blocked', revision: 1 },
    { kind: 'failed', revision: 1 },
    { kind: 'not-applicable', revision: 1 },
    { kind: 'stale', requestedRevision: 0, currentRevision: 1 },
    { kind: 'projected', revision: 1, write: 'skipped' },
  ])('refuses bootstrap and materialization when projection returns $kind/$write', async outcome => {
    await withProjectionWorker(async fixture => {
      const intent = vi.spyOn(projection, 'projectLatestAgentProfile').mockReturnValue(outcome);
      await expect(materializeOrgEvaluationCandidateAsync(fixture.request))
        .rejects.toThrow("Evaluation baseline profile 'captured-profile' could not be projected");
      expect(intent).toHaveBeenCalledWith({ profileId: 'captured-profile', expectedRevision: fixture.revision, cause: 'sync' });
      expect(existsSync(fixture.profilePath)).toBe(false);
      expect(engine.initialize).not.toHaveBeenCalled();
      expect(engine.dispose).not.toHaveBeenCalled();
    });
  });
});
