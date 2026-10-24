import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { setDb } from '../../database/db';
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
const envNames = ['HOME', 'DB_CLIENT', 'DB_PATH', 'RHYTHM_EVALUATION_WORKER',
  'MCP_ROLES_DIR', 'VITEST', 'NODE_ENV'] as const;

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
  const previous = new Map(envNames.map((name) => [name, process.env[name]]));
  const root = mkdtempSync('/private/tmp/rhythm-evaluation-create-agent-');
  const dbPath = join(root, 'rhythm.db');
  const home = join(root, 'home');
  const db = new Database(dbPath);
  try {
    runMigrations(db);
    const old = setDb(db);
    try {
      new AgentConfigsRepository().insert({ id: 'baseline-agent', label: 'Baseline agent', icon: 'fixture',
        systemPrompt: 'Answer only from the fixture.', allowedMcpsJson: '[]', allowedSkillsJson: '[]',
        modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6' });
    } finally { setDb(old); }
  } finally { db.close(); }
  try {
    process.env.HOME = home;
    process.env.DB_CLIENT = 'sqlite';
    process.env.DB_PATH = dbPath;
    process.env.RHYTHM_EVALUATION_WORKER = '1';
    process.env.MCP_ROLES_DIR = join(root, 'mcp-roles');
    process.env.VITEST = 'false';
    process.env.NODE_ENV = 'development';
    engine.listMcp.mockResolvedValue({});
    engine.listSkills.mockResolvedValue([]);
    engine.reloadConfig.mockResolvedValue(true);
    await run({ root, dbPath, home });
  } finally {
    for (const name of envNames) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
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
