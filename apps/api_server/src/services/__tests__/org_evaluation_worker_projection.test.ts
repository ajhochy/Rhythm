import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb, setDb } from '../../database/db';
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

const envNames = ['HOME', 'DB_CLIENT', 'DB_PATH', 'RHYTHM_EVALUATION_WORKER',
  'MCP_ROLES_DIR', 'VITEST', 'NODE_ENV'] as const;
type ProjectionFixture = {
  dbPath: string;
  profilePath: string;
  revision: number;
  request: EvaluationMaterializeRequest;
};

async function withProjectionWorker(check: (fixture: ProjectionFixture) => Promise<void>): Promise<void> {
  const previous = new Map(envNames.map(name => [name, process.env[name]]));
  // Retain this small private fixture on every outcome; no teardown can remove
  // a root whose custody the regression is intended to inspect.
  const root = mkdtempSync('/private/tmp/rhythm-worker-projection-');
  const home = join(root, 'home');
  const workspacePath = join(root, 'workspace');
  const dbPath = join(root, 'rhythm.db');
  mkdirSync(workspacePath);
  const db = new Database(dbPath);
  let revision: number;
  try {
    runMigrations(db);
    const before = setDb(db);
    try {
      const configs = new AgentConfigsRepository();
      configs.insert({ id: 'captured-profile', label: 'Captured profile', icon: 'fixture',
        systemPrompt: 'Use only the captured fixture.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
        modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6' });
      configs.update('captured-profile', { systemPrompt: 'Use the latest captured revision only.' });
      revision = configs.getById('captured-profile')!.revision;
    } finally { setDb(before); }
  } finally { db.close(); }
  try {
    Object.assign(process.env, { HOME: home, DB_CLIENT: 'sqlite', DB_PATH: dbPath,
      RHYTHM_EVALUATION_WORKER: '1', MCP_ROLES_DIR: join(root, 'mcp-roles'),
      VITEST: 'false', NODE_ENV: 'development' });
    engine.initialize.mockReset().mockResolvedValue(undefined);
    engine.dispose.mockReset().mockResolvedValue(undefined);
    await check({ dbPath, revision, profilePath: join(home, '.config', 'opencode', 'agents', 'captured-profile.md'),
      request: { candidateId: 'projection-original', kind: 'refine-config', targetRef: 'agent_config:captured-profile',
        changeJson: null, baseline: true, dbPath, workerRoot: root, profileIds: ['captured-profile'],
        executionModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        bootstrapEngine: true, workspacePath,
        proposal: { title: 'Private projection', rationale: 'Controlled materializer regression.', securityNote: null } } });
  } finally {
    vi.restoreAllMocks();
    for (const name of envNames) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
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
