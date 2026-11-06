import { copyFileSync, chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../config/env';
import { runMigrations } from '../database/migrations';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { ToolSafetyReportsRepository } from '../repositories/tool_safety_reports_repository';
import { applyVettedToolInstallAsync } from '../services/tool_install_apply';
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

describe('O9 copied-worker authority is an actual connection capability', () => {
  it('W01 accepts the admitted copied connection and changes only its private DB', () => {
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') });
    setDb(db);
    const authority = authorizeIsolatedOrgProposalApplication(db, proposal);
    consumeOrgProposalApplicationAuthority(authority, proposal, 0, false);
    db.prepare('UPDATE target SET value = ?').run('candidate');
    const original = new Database(join(root, 'fixture.db'), { readonly: true, fileMustExist: true });
    try { expect(original.prepare('SELECT value FROM target').pluck().get()).toBe('original'); }
    finally { original.close(); }
    expect(db.prepare('SELECT value FROM target').pluck().get()).toBe('candidate');
    expect(() => consumeOrgProposalApplicationAuthority(authority, proposal, 0, false)).toThrow(/authority/i);
  });

  it('W02 an ordinary connection with the same filename and worker-looking env cannot mint', () => {
    db = new Database(join(worker, 'rhythm.db')); setDb(db);
    expect(() => authorizeIsolatedOrgProposalApplication(db!, proposal)).toThrow(/authority|copied/i);
  });

  it.each(['flag', 'home', 'config', 'database', 'mode'])(
    'W03 mismatched runtime %s refuses before opening a candidate connection', (field) => {
      if (field === 'flag') process.env.RHYTHM_EVALUATION_WORKER = '0';
      if (field === 'home') process.env.HOME = root;
      if (field === 'config') process.env.OPENCODE_CONFIG_DIR = root;
      if (field === 'database') process.env.DB_PATH = join(root, 'fixture.db');
      if (field === 'mode') process.env.RHYTHM_OPTIMIZER_MODE = 'auto';
      expect(() => openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') })).toThrow(/copied|authority/i);
    });

  it('W04 a symlinked database is refused without opening its target', () => {
    renameSync(join(worker, 'rhythm.db'), join(worker, 'original.db'));
    symlinkSync(join(worker, 'original.db'), join(worker, 'rhythm.db'));
    expect(() => openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') })).toThrow(/copied|authority/i);
  });

  it.each(['root', 'database'])('W05 non-private %s is refused', (field) => {
    chmodSync(field === 'root' ? worker : join(worker, 'rhythm.db'), field === 'root' ? 0o755 : 0o644);
    expect(() => openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') })).toThrow(/copied|authority/i);
  });

  it('W06 replacing the global database retires the copied authority', () => {
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
    const authority = authorizeIsolatedOrgProposalApplication(db, proposal);
    const other = new Database(':memory:'); setDb(other);
    try { expect(() => assertOrgProposalApplicationAuthority(authority, proposal, 0, false)).toThrow(/authority|copied/i); }
    finally { setDb(db); other.close(); }
  });

  it('W07 same-path inode replacement retires an already minted authority', () => {
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
    const authority = authorizeIsolatedOrgProposalApplication(db, proposal);
    const before = lstatSync(join(worker, 'rhythm.db'));
    renameSync(join(worker, 'rhythm.db'), join(worker, 'retained-open.db'));
    copyFileSync(join(root, 'fixture.db'), join(worker, 'rhythm.db')); chmodSync(join(worker, 'rhythm.db'), 0o600);
    expect(lstatSync(join(worker, 'rhythm.db')).ino).not.toBe(before.ino);
    expect(() => assertOrgProposalApplicationAuthority(authority, proposal, 0, false)).toThrow(/authority|copied/i);
  });
});

// V2 controls use the actual opener and consumed authority; no substituted validator.
describe('O9 v2 isolated output tuple', () => {
  it.each(['TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'OPENCODE_DB', 'MCP_ROLES_DIR', 'OPENCODE_TEST_HOME', 'RHYTHM_MANAGED_SKILLS_DIR',
    'RHYTHM_LEGACY_MANAGED_SKILLS_DIR', 'RHYTHM_MANAGED_COMMANDS_DIR', 'RHYTHM_MANAGED_TOOL_ROOT',
    'RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_EVALUATION_WORKER_ROOT', 'RHYTHM_EVALUATION_NPM_ROOT',
    'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'RHYTHM_API_LOG_PATH', 'RHYTHM_ORG_INSTRUCTIONS_FILE',
    'MEMORY_VAULT_PATH', 'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT', 'LIVE_ARTIFACT_STORAGE_DIR',
    'ARTIFACT_STORAGE_ROOT', 'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE'])('V2-W01 foreign %s cannot open copied authority', (key) => {
    process.env[key] = join(root, 'foreign-output');
    expect(() => { db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); })
      .toThrow(/authority|copied|output/i);
  });
  it('V2-W02 an effective output override retires already minted authority before target writes', () => {
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
    const authority = authorizeIsolatedOrgProposalApplication(db, proposal);
    process.env.RHYTHM_MANAGED_SKILLS_DIR = join(root, 'foreign-skills');
    expect(() => { consumeOrgProposalApplicationAuthority(authority, proposal, 0, false);
      db!.prepare('UPDATE target SET value = ?').run('escaped'); }).toThrow(/authority|output|copied/i);
    expect(db.prepare('SELECT value FROM target').pluck().get()).toBe('original');
  });
  it('V2-W03 an output-directory symlink refuses before opening the copied DB', () => {
    mkdirSync(join(root, 'foreign-skills')); symlinkSync(join(root, 'foreign-skills'), join(worker, 'home', '.config', 'opencode', 'skills'));
    expect(() => { db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); })
      .toThrow(/authority|output|custody/i);
  });
  it('V2-W04 absent MCP_ROLES_DIR cannot fall back to the program checkout', () => {
    delete process.env.MCP_ROLES_DIR;
    expect(() => { db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); })
      .toThrow(/authority|output|copied/i);
  });
  it('V2-W05 exact private managed roots remain admitted', () => {
    process.env.RHYTHM_MANAGED_SKILLS_DIR = join(worker, 'home', '.config', 'opencode', 'skills');
    process.env.RHYTHM_MANAGED_TOOL_ROOT = join(worker, 'managed-tools');
    process.env.RHYTHM_TOOL_ARTIFACT_ROOT = join(worker, 'artifacts');
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
    consumeOrgProposalApplicationAuthority(authorizeIsolatedOrgProposalApplication(db, proposal), proposal, 0, false);
    expect(db.prepare('SELECT value FROM target').pluck().get()).toBe('original');
  });
  it('V2-W06 config symlink is refused without reading its bytes', () => {
    const config = join(worker, 'home', '.config', 'opencode', 'opencode.json');
    renameSync(config, join(root, 'public-config.json')); symlinkSync(join(root, 'public-config.json'), config);
    expect(() => { db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); })
      .toThrow(/authority|custody|output/i);
  });
  it('V2-W07 hardlinked copied DB refuses before authority admission', () => {
    linkSync(join(worker, 'rhythm.db'), join(root, 'second-db-link'));
    expect(() => { db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); })
      .toThrow(/authority|custody|copied/i);
  });
  it('V2-W08 an added SQLite attachment retires a consumed worker context', () => {
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
    const authority = authorizeIsolatedOrgProposalApplication(db, proposal);
    db.exec("ATTACH DATABASE ':memory:' AS other");
    expect(() => consumeOrgProposalApplicationAuthority(authority, proposal, 0, false)).toThrow(/authority|attachment/i);
  });
});

describe('O9 v2 copied DB handoff', () => {
  it.each(['claim', 'second-validator'] as const)('V2-W09 copied connection swap during %s cannot reach the applier', async boundary => {
    db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
    const repo = new AgentOrgProposalsRepository(db);
    const row = await repo.createAsync({ kind: 'worker-authority-fixture', title: 'Copied handoff', risk: 'high', changeJson: '{}' });
    const authority = authorizeIsolatedOrgProposalApplication(db, row);
    let entered!: () => void; let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let validated = 0; let writes = 0;
    registerProposalValidator(row.kind, async () => {
      if (boundary === 'second-validator' && ++validated === 2) { entered(); await held; }
      return { valid: true };
    });
    registerProposalApplier(row.kind, () => { writes++; db!.prepare('UPDATE target SET value=?').run('changed'); return { measurable: false }; });
    if (boundary === 'claim') {
      const actual = repo.updateStatusAtRevisionAsync.bind(repo);
      repo.updateStatusAtRevisionAsync = async (...args) => { const claimed = await actual(...args);
        if (args[2] === 'approved') { entered(); await held; } return claimed; };
    }
    const other = new Database(':memory:');
    try {
      const attempt = Promise.allSettled([applyApprovedProposalAsync({ proposal: row, proposalsRepo: repo,
        decidedByUserId: 0, authority, finalizePostApply: async () => null })]);
      await reached; setDb(other); release(); const [result] = await attempt;
      expect(writes).toBe(0); expect(result.status).toBe('rejected');
      expect(db.prepare('SELECT value FROM target').pluck().get()).toBe('original');
    } finally { setDb(db); other.close(); resetProposalPluginsForTests(); }
  });
});

// The real reusable installer owns this guard; the injected callback is only the
// irreversible side effect, so a wrong explicit root must never reach it.
describe('O9 v2 explicit copied installer destinations', () => {
  it.each(['current', 'artifact-root', 'managed-root'] as const)(
    'V2-W10 %s cannot redirect an admitted copied database through dependency roots', async mode => {
      db = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath: join(worker, 'rhythm.db') }); setDb(db);
      db.prepare('INSERT INTO users(id,name,email) VALUES(7,?,?)').run('Copied tool owner', 'copied-tool@fixture.invalid');
      const repo = new AgentOrgProposalsRepository(db);
      const row = await repo.createAsync({ kind: 'tool-install', status: 'sandbox-vetted', ownerUserId: 7,
        title: 'Copied destination', risk: 'high', changeJson: '{"toolName":"fixture-tool"}' });
      const reports = new ToolSafetyReportsRepository(db);
      const report = await reports.createAsync({ proposalId: row.id, proposalFingerprint: 'a'.repeat(64),
        toolName: 'fixture-tool', packageSource: 'fixture', installMethod: 'local-tarball',
        verdict: 'safe', reason: null, sandboxDurationMs: 1, testPromptsRunCount: 2,
        forbiddenPathViolationsJson: '[]', networkCallsObservedJson: '[]', fileSystemWritesObservedJson: '[]',
        credentialAccessAttemptsCount: 0, evidenceJson: '{}' });
      const authority = authorizeIsolatedOrgProposalApplication(db, row, 7, false, report);
      consumeOrgProposalApplicationAuthority(authority, row, 7, false, report);
      const approved = (await repo.updateStatusAsync(row.id, 'approved', { decidedByUserId: 7 }, row.revision))!;
      let calls = 0;
      const [result] = await Promise.allSettled([applyVettedToolInstallAsync(approved, async () => {
        calls++; db!.prepare('UPDATE target SET value=?').run('installed'); return { applied: true, reason: null };
      }, { authority, artifactRoot: join(mode === 'artifact-root' ? root : worker, 'artifacts'),
        managedRoot: join(mode === 'managed-root' ? root : worker, 'managed-tools') })]);
      expect(calls).toBe(mode === 'current' ? 1 : 0);
      expect(result.status).toBe(mode === 'current' ? 'fulfilled' : 'rejected');
      expect(db.prepare('SELECT value FROM target').pluck().get()).toBe(mode === 'current' ? 'installed' : 'original');
    });
});
