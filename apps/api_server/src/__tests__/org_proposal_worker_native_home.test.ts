import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { env } from '../config/env';
import { openIsolatedOrgEvaluationDatabase } from '../security/org_proposal_human_authority';

// Actual thread-local process.env versus native node:os behavior. No os mock,
// child spawn, grant mint, target writer, engine, network, or listener is used.
it('WNH01 refuses a valid copied root when native HOME differs from thread-local HOME', function nativeHomeMismatchControl() {
  expect(isMainThread, 'This one-case control requires --pool=threads').toBe(false);
  const priorEnv = { ...process.env }; const priorClient = env.dbClient;
  const nativeHome = homedir();
  expect(nativeHome).toBe(process.env.HOME);
  if (!resolve(tmpdir()).startsWith('/private/tmp/')) throw new Error('Requires parent-owned private TMPDIR');
  const root = mkdtempSync(join(tmpdir(), 'native-home-control-')); chmodSync(root, 0o700);
  const worker = join(root, 'worker'); const home = join(worker, 'home');
  const config = join(home, '.config', 'opencode');
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(join(worker, 'workspace'), { mode: 0o700 });
  writeFileSync(join(config, 'opencode.json'), '{}\n', { mode: 0o600 });
  const source = new Database(join(root, 'source.db'));
  source.exec('CREATE TABLE synthetic_fixture (value TEXT)'); source.close();
  const dbPath = join(worker, 'rhythm.db');
  copyFileSync(join(root, 'source.db'), dbPath); chmodSync(dbPath, 0o600);
  let accepted: Database.Database | undefined;
  let error: unknown;
  try {
    Object.assign(process.env, { RHYTHM_EVALUATION_WORKER: '1', DB_CLIENT: 'sqlite', DB_PATH: dbPath,
      HOME: home, OPENCODE_CONFIG_DIR: config, RHYTHM_OPENCODE_CONFIG_PATH: join(config, 'opencode.json'),
      RHYTHM_OPTIMIZER_MODE: 'shadow', TMPDIR: join(worker, 'tmp'), XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: join(home, '.cache'),
      OPENCODE_DB: join(worker, 'opencode.db'), MCP_ROLES_DIR: join(worker, 'mcp-roles') });
    for (const name of ['RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_LEGACY_MANAGED_SKILLS_DIR', 'RHYTHM_MANAGED_COMMANDS_DIR',
      'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_EVALUATION_WORKER_ROOT', 'RHYTHM_EVALUATION_NPM_ROOT',
      'RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'XDG_STATE_HOME', 'OPENCODE_TEST_HOME', 'RHYTHM_API_LOG_PATH',
      'RHYTHM_ORG_INSTRUCTIONS_FILE', 'MEMORY_VAULT_PATH', 'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT',
      'LIVE_ARTIFACT_STORAGE_DIR', 'ARTIFACT_STORAGE_ROOT', 'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE',
      'RHYTHM_DECISION_ROUTER_FILE']) delete process.env[name];
    env.dbClient = 'sqlite';
    expect(process.env.HOME).toBe(home);
    expect(homedir(), 'The actual thread mismatch is the control prerequisite').toBe(nativeHome);
    expect(homedir()).not.toBe(home);
    try { accepted = openIsolatedOrgEvaluationDatabase({ workerRoot: worker, dbPath }); }
    catch (caught) { error = caught; }
    expect(error, 'Copied authority must reject before opening a mismatched native output root').toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/admitted runtime/i);
    expect(accepted).toBeUndefined();
  } finally {
    // The old source may accept; close only that exact synthetic handle even on RED.
    accepted?.close();
    for (const name of Object.keys(process.env)) if (!(name in priorEnv)) delete process.env[name];
    Object.assign(process.env, priorEnv); env.dbClient = priorClient;
    // Retain all synthetic files for parent custody. Never inspect native HOME.
  }
});
