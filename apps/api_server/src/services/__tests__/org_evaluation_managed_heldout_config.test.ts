import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../org_evaluation_fixture', () => ({
  prepareOrgEvaluationFixture: () => { throw new Error('fixture construction is not part of this filesystem regression'); },
}));
vi.mock('../../utils/logger', () => ({ logger: { warn: () => undefined } }));
vi.mock('../../config/env', () => ({
  GEMINI_CODE_ASSIST_PROJECT_ID: 'unused-test-project',
  opencodeConfigFile: () => '/private/tmp/unused-opencode.json',
}));
vi.mock('../org_evaluation_publication_state', () => ({}));
vi.mock('../org_evaluation_scope_effects', () => ({}));
vi.mock('../org_evaluation_external_source', () => ({}));
vi.mock('../org_evaluation_external_effects', () => ({}));

import { ensureGeminiProjectConfig } from '../gemini_project_config';
import { prepareEvaluationWorkerFilesystem, startEvaluationHeldOutFixtureAsync } from '../org_evaluation_runtime';

const target = { kind: 'tool-install' as const, targetRef: 'agent_config:smoke-managed-profile' };
const relayUrl = 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider/lease_1/v1';

describe('managed held-out evaluation configuration', () => {
  it('keeps normal startup configuration equal between prepare and held-out execution', async () => {
    // Regression: held-out injection sealed opencode.json before normal startup persisted Gemini configuration, so prepare and execution manifests diverged.
    const root = mkdtempSync('/private/tmp/rhythm-evaluation-managed-heldout-config-');
    const fixtureRoot = join(root, 'fixture');
    const fixtureConfig = join(fixtureRoot, 'opencode-config');
    const fixtureDb = join(fixtureRoot, 'rhythm.db');
    const prepareWorkerRoot = join(root, 'prepare-worker');
    const executeWorkerRoot = join(root, 'execute-worker');
    let heldout: Awaited<ReturnType<typeof startEvaluationHeldOutFixtureAsync>> | null = null;
    try {
      mkdirSync(fixtureConfig, { recursive: true });
      const fixture = new Database(fixtureDb);
      fixture.close();
      writeFileSync(join(fixtureConfig, 'opencode.json'), JSON.stringify({
        mcp: {
          'evaluation-fixture': { type: 'local', command: [process.execPath, 'fixture.js'],
            environment: { RHYTHM_EVALUATION_FIXTURE_SERVER: 'evaluation-fixture' } },
          rhythm: { type: 'local', command: [process.execPath, 'org_evaluation_managed_mcp_shim.js'] },
          'evaluation-control': { type: 'local', command: [process.execPath, 'fixture.js'],
            environment: { RHYTHM_EVALUATION_FIXTURE_SERVER: 'evaluation-control' } },
        },
        provider: { anthropic: { options: { baseURL: relayUrl, apiKey: 'prepare-only-no-provider-access' } } },
      }));
      chmodSync(fixtureDb, 0o400);
      chmodSync(join(fixtureConfig, 'opencode.json'), 0o400);

      const prepared = prepareEvaluationWorkerFilesystem({
        candidateId: 'managed-heldout-prepare', kind: target.kind, targetRef: target.targetRef,
        fixtureRoot, fixtureDb, fixtureConfig, workerRoot: prepareWorkerRoot, enginePort: 4797,
        providerRelayUrl: relayUrl,
      });
      expect(ensureGeminiProjectConfig({ configPath: join(prepared.configPath, 'opencode.json'),
        projectId: 'evaluation-heldout-project' })).toEqual({ changed: true, projectId: 'evaluation-heldout-project' });
      const preparedConfig = JSON.parse(readFileSync(join(prepared.configPath, 'opencode.json'), 'utf8')) as {
        provider: Record<string, unknown>;
      };

      const execution = prepareEvaluationWorkerFilesystem({
        candidateId: 'managed-heldout-execute', kind: target.kind, targetRef: target.targetRef,
        fixtureRoot, fixtureDb, fixtureConfig, workerRoot: executeWorkerRoot, enginePort: 4798,
        providerRelayUrl: relayUrl,
      });
      heldout = await startEvaluationHeldOutFixtureAsync({
        workerRoot: executeWorkerRoot, jobId: 'managed-heldout-config', taskKey: 'managed-heldout-scope',
        verifier: { verify: async () => { throw new Error('held-out test fixture received an unexpected tool call'); } },
      });
      heldout.configure(join(execution.configPath, 'opencode.json'));
      const injectedConfig = JSON.parse(readFileSync(join(execution.configPath, 'opencode.json'), 'utf8')) as {
        mcp: Record<string, unknown>;
      };
      expect(injectedConfig.mcp['evaluation-heldout']).toEqual({
        type: 'remote', url: heldout.baseURL, oauth: false,
      });
      const executionConfigPath = join(execution.configPath, 'opencode.json');
      expect(statSync(executionConfigPath).mode & 0o777).toBe(0o600);
      expect(ensureGeminiProjectConfig({ configPath: executionConfigPath,
        projectId: 'evaluation-heldout-project' })).toEqual({ changed: true, projectId: 'evaluation-heldout-project' });
      const executionConfig = JSON.parse(readFileSync(join(execution.configPath, 'opencode.json'), 'utf8')) as {
        provider: Record<string, unknown>;
      };

      expect(executionConfig.provider,
        'Evaluation candidate effective configuration changed between prepare and run').toEqual(preparedConfig.provider);
    } finally {
      await heldout?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
