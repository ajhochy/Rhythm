import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import { env } from '../../config/env';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import type { RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';
import { AgentConfigsRepository, type AgentConfig } from '../../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { PostApplyEventsRepository } from '../../repositories/post_apply_events_repository';
import { UsersRepository } from '../../repositories/users_repository';
import { applyApprovedProposalAsync, resetProposalPluginsForTests } from '../../services/org_proposal_apply_service';
import { registerAllProposalAppliers } from '../../services/org_proposal_appliers_wiring';
import { readAgentProfileProjectionSnapshot, writeAgentProfileFile } from '../../services/opencode_agent_writer';
import { revertProposal } from '../../services/org_proposal_apply';
import { createOrgProposalApplicationHuman } from './org_proposal_application_human';

/** Actual SQLite, P-256 authority, registered writers and canonical files.
 * Only the owning suites' engine/catalog transport is inert. Run in forks:
 * thread-local process.env.HOME is not the native homedir used by file writers.
 */
export async function createG3HumanFixture() {
  if (!resolve(tmpdir()).startsWith('/private/tmp/')) throw new Error('Parent-owned private TMPDIR required');
  const priorEnv = { ...process.env }; const priorMode = env.dbClient;
  const root = mkdtempSync(join(tmpdir(), 'g3-human-')); chmodSync(root, 0o700);
  const home = join(root, 'home'); const config = join(home, '.config', 'opencode');
  mkdirSync(config, { recursive: true, mode: 0o700 });
  writeFileSync(join(config, 'opencode.json'), '{}\n', { mode: 0o600 });
  Object.assign(process.env, { HOME: home, OPENCODE_CONFIG_DIR: config,
    RHYTHM_OPENCODE_CONFIG_PATH: join(config, 'opencode.json'), MCP_ROLES_DIR: join(root, 'mcp-roles'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'), NODE_ENV: 'development' });
  delete process.env.VITEST; delete process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(homedir(), 'G3 actual canonical file fixtures require --pool=forks').toBe(home);
  env.dbClient = 'sqlite';
  const db = new Database(':memory:'); db.pragma('foreign_keys = ON'); runMigrations(db);
  const oldDb = setDb(db);
  const actor = new UsersRepository().create({ name: 'G3 human', email: `g3-${crypto.randomUUID()}@fixture.invalid`, role: 'admin' });
  const human = await createOrgProposalApplicationHuman(actor.id, 'admin');
  resetProposalPluginsForTests(); registerAllProposalAppliers();
  const proposals = new AgentOrgProposalsRepository(db); const configs = new AgentConfigsRepository();
  const events = new PostApplyEventsRepository(db);
  function project(value: AgentConfig) {
    expect(value.isAgent).toBe(true); writeAgentProfileFile(value);
    // Existing-file canonical rendering (including options-line placement) is
    // the same path used by actual update/rollback; retain these exact bytes.
    writeAgentProfileFile(value);
    const snapshot = readAgentProfileProjectionSnapshot(value.id);
    expect(snapshot.file).not.toBeNull(); return snapshot;
  }
  function bytes(id: string) {
    const snapshot = readAgentProfileProjectionSnapshot(id);
    if (!snapshot.file) throw new Error('Owned canonical file missing');
    return readFileSync(snapshot.path, 'utf8');
  }
  async function approve(proposal: RevisionedAgentOrgProposal,
    mode: 'post-apply-lifecycle' | 'direct-scope-measurement' = 'post-apply-lifecycle') {
    const directScope = mode === 'direct-scope-measurement';
    // This legacy measurement tier calls the real scope telemetry evaluator
    // directly. D2-enrolled proposals deliberately skip that separate path.
    if (directScope) expect(proposal.kind).toBe('prune-scope');
    const result = await applyApprovedProposalAsync({ proposal, decidedByUserId: actor.id,
      authority: await human.authority(proposal), requirePostApplyEnrollment: !directScope,
      ...(directScope ? { finalizePostApply: async () => null } : {}),
      measure: async () => 'skipped' });
    expect(result.kind).toBe('applied');
    if (directScope) expect(await events.findByProposalIdAsync(proposal.id)).toBeNull();
    return (await proposals.findByIdAsync(proposal.id))!;
  }
  async function rollback(id: string) {
    const proposal = (await proposals.findByIdAsync(id))!;
    const outcome = await revertProposal(proposal, { rollbackAuthority: await human.rollbackAuthority(proposal) });
    expect(outcome).toBe('reverted'); return (await proposals.findByIdAsync(id))!;
  }
  return { root, db, actor, human, proposals, configs, events, project, bytes, approve, rollback,
    restore() {
      human.restore(); resetProposalPluginsForTests(); setDb(oldDb); db.close(); env.dbClient = priorMode;
      for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
      Object.assign(process.env, priorEnv);
      // Synthetic files are retained under the parent's private TMPDIR for custody.
    },
  };
}
export type G3HumanFixture = Awaited<ReturnType<typeof createG3HumanFixture>>;
