import { createHash } from 'node:crypto';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { PROPOSAL_EVIDENCE_BUNDLE_VERSION } from '../models/proposal_evidence_bundle';
import { GUARDRAIL_NAMES } from '../models/guardrail_registry';
import { buildProfileRevisionFingerprint, toProfileTargetRef } from '../services/org_proposal_experiment_service';
import { applyPrivateManagedToolAsync, PRIVATE_EVALUATION_OWNER_ID } from '../services/org_evaluation_managed_lifecycle';
import { buildToolInstallProposalFingerprint } from '../services/tool_install_safety_policy';
import { existsSync, copyFileSync, chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env';
import { runMigrations } from '../database/migrations';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { applyApprovedProposalAsync, registerProposalApplier, registerProposalValidator, resetProposalPluginsForTests } from '../services/org_proposal_apply_service';
import { setDb } from '../database/db';
import { agentOrgProposalFromJson } from '../models/agent_org_proposal';
import {
  openIsolatedOrgEvaluationDatabase, authorizeIsolatedOrgProposalApplication,
  assertOrgProposalApplicationAuthority, consumeOrgProposalApplicationAuthority,
} from '../security/org_proposal_human_authority';

// Only parent-selected private TMPDIR. All files are new synthetic test data;
// retained on failure/success for the parent-owned fixture cleanup policy.
let root: string; let worker: string; let db: Database.Database | undefined;
let previous: Database.Database | null; let oldEnv: NodeJS.ProcessEnv;
let oldDbClient: typeof env.dbClient;
const proposal = agentOrgProposalFromJson({ id: 'copied-evaluation', kind: 'refine-task',
  risk: 'high', status: 'proposed', revision: 0, title: 'isolated candidate',
  changeJson: '{"value":"candidate"}', ownerUserId: null, createdAt: '', updatedAt: '' });

beforeEach(() => {
  if (!resolve(tmpdir()).startsWith('/private/tmp/')) throw new Error('Parent must provide a private /private/tmp TMPDIR');
  root = mkdtempSync(join(tmpdir(), 'org-authority-'));
  chmodSync(root, 0o700);
  worker = join(root, 'worker');
  mkdirSync(join(worker, 'home', '.config', 'opencode'), { recursive: true, mode: 0o700 });
  mkdirSync(join(worker, 'workspace'), { mode: 0o700 });
  writeFileSync(join(worker, 'home', '.config', 'opencode', 'opencode.json'), '{}\n', { mode: 0o600 });
  const source = new Database(join(root, 'fixture.db'));
  runMigrations(source);
  source.exec("CREATE TABLE target(value TEXT); INSERT INTO target VALUES ('original')"); source.close();
  copyFileSync(join(root, 'fixture.db'), join(worker, 'rhythm.db'));
  chmodSync(join(worker, 'rhythm.db'), 0o600);
  oldEnv = { ...process.env }; oldDbClient = env.dbClient;
  Object.assign(process.env, { RHYTHM_EVALUATION_WORKER: '1', DB_CLIENT: 'sqlite',
    DB_PATH: join(worker, 'rhythm.db'), HOME: join(worker, 'home'),
    OPENCODE_CONFIG_DIR: join(worker, 'home', '.config', 'opencode'),
    RHYTHM_OPENCODE_CONFIG_PATH: join(worker, 'home', '.config', 'opencode', 'opencode.json'),
    RHYTHM_OPTIMIZER_MODE: 'shadow', TMPDIR: join(worker, 'tmp'),
    XDG_CONFIG_HOME: join(worker, 'home', '.config'), XDG_DATA_HOME: join(worker, 'home', '.local', 'share'),
    XDG_CACHE_HOME: join(worker, 'home', '.cache'), OPENCODE_DB: join(worker, 'opencode.db'),
    MCP_ROLES_DIR: join(worker, 'mcp-roles') });
  for (const key of ['RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_LEGACY_MANAGED_SKILLS_DIR',
    'RHYTHM_MANAGED_COMMANDS_DIR', 'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_TOOL_ARTIFACT_ROOT',
    'RHYTHM_EVALUATION_WORKER_ROOT', 'RHYTHM_EVALUATION_NPM_ROOT', 'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST',
    'XDG_STATE_HOME', 'OPENCODE_TEST_HOME', 'RHYTHM_API_LOG_PATH', 'RHYTHM_ORG_INSTRUCTIONS_FILE',
    'MEMORY_VAULT_PATH', 'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT', 'LIVE_ARTIFACT_STORAGE_DIR',
    'ARTIFACT_STORAGE_ROOT', 'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE']) delete process.env[key];
  Object.assign(env, { dbClient: 'sqlite' });
  previous = setDb(null);
});
afterEach(() => {
  setDb(previous); db?.close(); db = undefined;
  for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
  Object.assign(process.env, oldEnv); Object.assign(env, { dbClient: oldDbClient });
});


const observed = vi.hoisted(() => ({ roots: [] as Array<{ artifactRoot: string; managedRoot: string }> }));
vi.mock('../services/tool_install_apply', () => ({
  applyVettedToolInstallAsync: async (row: any, installer: any, deps: any = {}) => {
    if (installer) return installer(row);
    observed.roots.push({ artifactRoot: deps.artifactRoot, managedRoot: deps.managedRoot });
    return { applied: true, reason: null };
  },
  inspectActivatedManagedToolAsync: async (row: any, profileId: string) => {
    const value = JSON.parse(row.changeJson);
    return { proposalId: row.id, agentConfigId: profileId, toolName: value.toolName,
      artifactDigest: value.packageSource.split(':').at(-1), proposalFingerprint: buildToolInstallProposalFingerprint(row) };
  },
}));

describe('O9 v2 private tool root entry boundary', () => {
  it.each(['current', 'other-root', 'traversal', 'unregistered-db'] as const)(
    'V2-T01 %s is checked before private owner/proposal/report/mkdir or installer', async mode => {
      observed.roots.length = 0;
      db = mode === 'unregistered-db' ? new Database(join(worker, 'rhythm.db'))
        : openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') });
      setDb(db);
      const config = new AgentConfigsRepository().insert({ label: 'Private tool target', icon: 'shield' });
      const changeJson = JSON.stringify({ toolName: 'fixture-tool', packageSource: `local-tarball:sha256:${'a'.repeat(64)}`,
        installMethod: 'local-tarball', agentConfigId: config.id, testPrompts: ['version-check', 'help-check'],
        evidenceBundle: { version: PROPOSAL_EVIDENCE_BUNDLE_VERSION, sourceEvidence: { sessionIds: ['fixture'], eventIds: [] },
          counterEvidenceSearch: { query: 'tool', searchedAt: '2026-11-05T00:00:00.000Z', contradictingCount: 0 },
          target: { ref: toProfileTargetRef(config.id), hash: buildProfileRevisionFingerprint(config) },
          expectedOutcome: 'fixture result', primaryMetric: { name: 'objective-success-rate', direction: 'increase' },
          guardrails: [...GUARDRAIL_NAMES], experimentAdapter: 'usage-count', rollbackRule: 'remove owned tool',
          generatorVersion: 'fixture', confidenceCalibrationVersion: 'uncalibrated' } });
      const report = { verdict: 'safe' as const, reason: null, sandboxDurationMs: 1, testPromptsRunCount: 2,
        forbiddenPathViolationsJson: '[]', networkCallsObservedJson: '[]', fileSystemWritesObservedJson: '[]',
        credentialAccessAttemptsCount: 0, evidenceJson: '{}' };
      const sha = (value: string) => createHash('sha256').update(value).digest('hex');
      const suppliedRoot = mode === 'other-root' ? join(root, 'foreign-worker')
        : mode === 'traversal' ? `${worker}/../foreign-worker` : worker;
      const before = ['users', 'agent_org_proposals', 'tool_safety_reports'].map(table =>
        db!.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get());
      const [result] = await Promise.allSettled([applyPrivateManagedToolAsync({ db, workerRoot: suppliedRoot,
        targetRef: `agent_config:${config.id}`, changeJson,
        vetting: { status: 'observed', changeHash: sha(changeJson), receiptHash: sha(JSON.stringify(report)), report } })]);
      if (mode === 'current') {
        expect(result.status).toBe('fulfilled');
        expect(observed.roots).toEqual([{ artifactRoot: join(worker, 'artifacts'), managedRoot: join(worker, 'managed-tools') }]);
        expect(db.prepare('SELECT id FROM users WHERE id=?').pluck().get(PRIVATE_EVALUATION_OWNER_ID)).toBe(PRIVATE_EVALUATION_OWNER_ID);
        expect(db.prepare('SELECT status FROM agent_org_proposals').pluck().all()).toEqual(['applied']);
      } else {
        expect(['users', 'agent_org_proposals', 'tool_safety_reports'].map(table =>
          db!.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get())).toEqual(before);
        expect(observed.roots).toEqual([]); expect(result.status).toBe('rejected');
        expect(existsSync(join(suppliedRoot, 'managed-tools'))).toBe(false);
      }
    });
});
