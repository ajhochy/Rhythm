import { createHumanApplierFixture, type HumanApplierFixture } from './helpers/org_proposal_human_applier_fixture';
import { applyApprovedProposalAsync } from '../services/org_proposal_apply_service';
let humanFixture: HumanApplierFixture;
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';

const effects = vi.hoisted(() => ({
  listMcp: vi.fn(),
  listSkills: vi.fn(),
  project: vi.fn(),
  reloadConfig: vi.fn(),
}));

vi.mock('../services/opencode_engine', () => ({
  opencodeClient: {
    isReady: true,
    listMcp: (...args: unknown[]) => effects.listMcp(...args),
    listSkills: (...args: unknown[]) => effects.listSkills(...args),
    reloadConfig: (...args: unknown[]) => effects.reloadConfig(...args),
  },
}));

vi.mock('../services/agent_profile_projection_service', () => ({
  projectAgentProfileAfterWrite: (...args: unknown[]) => effects.project(...args),
  isProjectionSettled: (outcome: { kind: string }) => outcome.kind === 'projected' || outcome.kind === 'stale' || outcome.kind === 'not-applicable',
}));

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('create-agent projection rollback', () => {
  let db: Database.Database;
  let home: string;
  let rolesDir: string;
  let engineVisibleProfile: string | null;
  const originalHome = process.env.HOME;
  const originalVitest = process.env.VITEST;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalRolesDir = process.env.MCP_ROLES_DIR;

  const profilePath = (agentId: string) =>
    join(home, '.config', 'opencode', 'agents', `${agentId}.md`);

  beforeEach(async () => {
    db = makeDb();
    setDb(db);
    humanFixture=await createHumanApplierFixture();await humanFixture.registerAll();
    home=humanFixture.home;rolesDir=join(humanFixture.root,'roles');mkdirSync(rolesDir,{mode:0o700});
    process.env.HOME = home;
    process.env.VITEST = 'false';
    process.env.NODE_ENV = 'development';
    process.env.MCP_ROLES_DIR = rolesDir;
    engineVisibleProfile = null;

    effects.listMcp.mockReset().mockResolvedValue({ rhythm: {} });
    effects.listSkills.mockReset().mockResolvedValue([]);
    effects.reloadConfig.mockReset().mockImplementation(async () => {
      const id = 'rollback-specialist';
      engineVisibleProfile = existsSync(profilePath(id)) ? readFileSync(profilePath(id), 'utf8') : null;
      return true;
    });
    effects.project.mockReset().mockImplementation((config: { id: string; revision: number }) => {
      const path = profilePath(config.id);
      mkdirSync(join(home, '.config', 'opencode', 'agents'), { recursive: true });
      writeFileSync(path, 'PARTIAL PROFILE FROM FAILED PROJECTION\n', 'utf8');
      engineVisibleProfile = readFileSync(path, 'utf8');
      return { kind: 'failed', revision: config.revision };
    });
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = originalVitest;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalRolesDir === undefined) delete process.env.MCP_ROLES_DIR;
    else process.env.MCP_ROLES_DIR = originalRolesDir;
    humanFixture.dispose();
    setDb(null);
    db.close();
  });

  async function applyFailedCreate(agentId = 'rollback-specialist') {
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      kind: 'create-agent',
      risk: 'high',
      status: 'proposed',
      title: 'Create rollback specialist',
      changeJson: JSON.stringify({
        agentSlug: agentId,
        label: 'Rollback Specialist',
        systemPrompt: 'Safely repair the requested service.',
        allowedMcpsJson: JSON.stringify(['rhythm']),
        allowedSkillsJson: JSON.stringify([]),
      }),
      dedupKey: `create-agent:rollback:${agentId}`,
    });
    const authority=await humanFixture.human.authority(proposal);
    await expect(applyApprovedProposalAsync({proposal,authority,decidedByUserId:humanFixture.actorId})).rejects.toMatchObject({code:'RECONCILIATION_REQUIRED',statusCode:409});
    expect(effects.project).toHaveBeenCalledTimes(1);
    expect(effects.reloadConfig).toHaveBeenCalled();
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('reconciliation-required');
    return proposal;
  }

  it('removes a profile written by a failed projection before the engine can keep loading it', async () => {
    // Bug this catches: failed create-agent rollback deletes only the row and role file, leaving its engine-readable profile live.
    await applyFailedCreate();

    expect(new AgentConfigsRepository().getById('rollback-specialist')).toBeNull();
    expect(existsSync(join(rolesDir, 'rollback-specialist.mcp.json'))).toBe(false);
    expect(existsSync(profilePath('rollback-specialist'))).toBe(false);
    expect(engineVisibleProfile).toBeNull();
  });

  it('removes partial profile bytes when projection throws after writing them', async () => {
    // Bug this catches: a throwing projection skipped postimage capture and left a partial engine-readable profile behind.
    effects.project.mockImplementationOnce((config: { id: string }) => {
      const path = profilePath(config.id);
      mkdirSync(join(home, '.config', 'opencode', 'agents'), { recursive: true });
      writeFileSync(path, 'PARTIAL PROFILE BEFORE THROW\n', 'utf8');
      engineVisibleProfile = readFileSync(path, 'utf8');
      throw new Error('projection interrupted after write');
    });

    await applyFailedCreate();

    expect(existsSync(profilePath('rollback-specialist'))).toBe(false);
    expect(engineVisibleProfile).toBeNull();
  });

  it('restores a pre-existing profile instead of leaving failed projection bytes behind', async () => {
    const original = '---\ndescription: "Pre-existing profile"\n---\nKeep this profile.\n';
    mkdirSync(join(home, '.config', 'opencode', 'agents'), { recursive: true });
    writeFileSync(profilePath('rollback-specialist'), original, 'utf8');

    await applyFailedCreate();

    expect(readFileSync(profilePath('rollback-specialist'), 'utf8')).toBe(original);
    expect(engineVisibleProfile).toBe(original);
  });
});
