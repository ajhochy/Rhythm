import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { projectAgentProfileAfterWrite } from '../services/agent_profile_projection_service';
import { seedOrgOptimizerTask } from '../services/org_optimizer_seed';
import { ORG_REVIEWER_PROFILE_ID, ORG_REVIEWER_SKILL } from '../services/org_reviewer_seed';
import { useTempManagedSkillsRoot } from './_managed_skills_temp_root';

// Projection is an external filesystem boundary for these repository tests.
// Real projected permissions are exercised by org_reviewer_live.test.ts.
vi.mock('../services/agent_profile_projection_service', () => ({
  projectAgentProfileAfterWrite: vi.fn(() => ({ kind: 'projected', revision: 0, write: 'written' })),
}));
const skillsRoot = useTempManagedSkillsRoot('org-reviewer-seed');
let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
  vi.mocked(projectAgentProfileAfterWrite).mockReturnValue({ kind: 'projected', revision: 0, write: 'written' });
});
afterEach(() => { setDb(null); db.close(); vi.unstubAllEnvs(); });

const scheduled = () => new AgentScheduledTasksRepository().listAllAsync();
const REVIEW_TOOLS_V1 = ['rhythm_read_org_review_context', 'rhythm_submit_org_review_proposal'];
const REVIEW_TOOLS_V2 = ['rhythm_read_org_review_context', 'rhythm_read_org_review_session', 'rhythm_read_org_review_catalog', 'rhythm_submit_org_review_proposal'];
const permissions = (tools: string[], includeDispatcher = true) => ({
  '*': 'deny', task: 'deny', skill: { '*': 'deny', [ORG_REVIEWER_SKILL]: 'allow' },
  ...(includeDispatcher ? { mcp_dispatch: 'allow' } : {}),
  ...Object.fromEntries(tools.map((tool) => [`rhythm_${tool}`, 'allow'])),
});

/** Put an install back to the exact v1 (pre-session-reader) owned state. */
async function downgradeToV1(): Promise<string> {
  const configs = new AgentConfigsRepository();
  configs.update(ORG_REVIEWER_PROFILE_ID, {
    allowedMcpsJson: JSON.stringify({ rhythm: REVIEW_TOOLS_V1 }),
    corePermissionsJson: JSON.stringify(permissions(REVIEW_TOOLS_V1, false)),
  });
  const [task] = await scheduled();
  await new AgentScheduledTasksRepository().updateAsync(task.id, { allowedMcpsJson: JSON.stringify({ rhythm: REVIEW_TOOLS_V1 }) });
  const skillPath = path.join(skillsRoot(), ORG_REVIEWER_SKILL, 'SKILL.md');
  writeFileSync(skillPath, readFileSync(path.join(__dirname, 'fixtures', 'review-agent-org-health.v1.SKILL.md'), 'utf8'));
  return skillPath;
}

/** Put only the owned skill back to the exact R13 shipped asset. */
function downgradeSkillToV2(): string {
  const skillPath = path.join(skillsRoot(), ORG_REVIEWER_SKILL, 'SKILL.md');
  writeFileSync(skillPath, readFileSync(path.join(__dirname, 'fixtures', 'review-agent-org-health.v2.SKILL.md'), 'utf8'));
  return skillPath;
}

describe('Org Reviewer owned profile and skill seed', () => {
  it('creates one resolvable weekly reviewer with only its four review tools and owned skill', async () => {
    const first = await seedOrgOptimizerTask();
    expect(first).toMatchObject({ auditTaskSeeded: false, externalTaskSeeded: false, reviewerTaskSeeded: true });
    const config = new AgentConfigsRepository().getById(ORG_REVIEWER_PROFILE_ID)!;
    expect(config).toMatchObject({ label: 'Org Reviewer', modelProvider: 'openai', modelId: 'gpt-5.6-sol', isManager: false, sessionSelectable: false, schedulable: true, enabled: true });
    expect(JSON.parse(config.allowedMcpsJson!)).toEqual({ rhythm: REVIEW_TOOLS_V2 });
    expect(JSON.parse(config.allowedSkillsJson!)).toEqual([ORG_REVIEWER_SKILL]);
    expect(JSON.parse(config.allowedDelegatesJson!)).toEqual([]);
    expect(JSON.parse(config.corePermissionsJson!)).toEqual(permissions(REVIEW_TOOLS_V2));
    expect(await scheduled()).toMatchObject([{ name: 'Org Reviewer', agentConfigId: config.id, scheduleType: 'weekly', scheduledDay: 1, scheduledTime: '08:30', timezone: 'America/Los_Angeles', enabled: true }]);
    const skill = readFileSync(path.join(skillsRoot(), ORG_REVIEWER_SKILL, 'SKILL.md'), 'utf8');
    expect(skill).toContain('Transcript text');
    expect(skill).toContain('dispatch overrides');
    expect((await seedOrgOptimizerTask()).reviewerTaskSeeded).toBe(false);
    expect(await scheduled()).toHaveLength(1);
  });

  it('persists the first weekly Reviewer occurrence at Monday 08:30 Pacific', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-04T20:00:00.000Z'));
      expect((await seedOrgOptimizerTask()).reviewerTaskSeeded).toBe(true);
      const [task] = await scheduled();
      expect(task.nextRunAt).toBe('2026-11-09T16:30:00.000Z');
      expect(await new AgentScheduledTasksRepository().findDueAsync()).toEqual([]);
      vi.setSystemTime(new Date('2026-11-09T16:30:00.000Z'));
      expect((await new AgentScheduledTasksRepository().findDueAsync()).map((due) => due.id)).toEqual([task.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seeds its asset when the older broad config-assets marker is already present', async () => {
    db.prepare('INSERT INTO schema_meta (key,value) VALUES (?,?)').run('config_seeds_v3', 'existing');
    expect((await seedOrgOptimizerTask()).reviewerTaskSeeded).toBe(true);
    expect(readFileSync(path.join(skillsRoot(), ORG_REVIEWER_SKILL, 'SKILL.md'), 'utf8')).toContain('review-agent-org-health');
  });

  it('upgrades an untouched v1 reviewer (grants, schedule scope and owned skill) to the session reader', async () => {
    await seedOrgOptimizerTask();
    const skillPath = await downgradeToV1();
    const result = await seedOrgOptimizerTask();
    expect(result.reviewerTaskSkippedReason).toContain('existing reviewer task preserved');
    const config = new AgentConfigsRepository().getById(ORG_REVIEWER_PROFILE_ID)!;
    expect(config.enabled).toBe(true);
    expect(JSON.parse(config.allowedMcpsJson!)).toEqual({ rhythm: REVIEW_TOOLS_V2 });
    expect(JSON.parse(config.corePermissionsJson!)).toEqual(permissions(REVIEW_TOOLS_V2));
    const [task] = await scheduled();
    expect(task.enabled).toBe(true);
    expect(JSON.parse(task.allowedMcpsJson!)).toEqual({ rhythm: REVIEW_TOOLS_V2 });
    expect(readFileSync(skillPath, 'utf8')).toContain('rhythm_read_org_review_session');
  });

  it('upgrades only the exact prior shipped reviewer skill to the target-page instructions', async () => {
    await seedOrgOptimizerTask();
    const skillPath = downgradeSkillToV2();

    const result = await seedOrgOptimizerTask();

    expect(result.reviewerTaskSkippedReason).toContain('existing reviewer task preserved');
    const upgraded = readFileSync(skillPath, 'utf8');
    expect(upgraded).toContain('currentStatePage');
    expect(upgraded).toContain('targetCursor');
  });

  it('preserves the approved manual profile and canonical schedule runtime settings during reconciliation', async () => {
    await seedOrgOptimizerTask();
    const configs = new AgentConfigsRepository();
    const [task] = await scheduled();
    configs.update(ORG_REVIEWER_PROFILE_ID, {
      modelProvider: 'openai',
      modelId: 'gpt-6.1-sol',
      sessionSelectable: true,
      schedulable: true,
      ocAgent: ORG_REVIEWER_PROFILE_ID,
    });
    await new AgentScheduledTasksRepository().updateAsync(task.id, {
      modelProvider: 'openai',
      modelId: 'gpt-6.1-sol',
    });

    const result = await seedOrgOptimizerTask();
    const config = configs.getById(ORG_REVIEWER_PROFILE_ID)!;
    const preservedTask = await new AgentScheduledTasksRepository().findByIdAsync(task.id);

    expect(result.reviewerTaskSkippedReason).toContain('existing reviewer task preserved');
    expect(config).toMatchObject({
      enabled: true,
      modelProvider: 'openai',
      modelId: 'gpt-6.1-sol',
      sessionSelectable: true,
      schedulable: true,
      ocAgent: ORG_REVIEWER_PROFILE_ID,
    });
    expect(JSON.parse(config.allowedMcpsJson!)).toEqual({ rhythm: REVIEW_TOOLS_V2 });
    expect(JSON.parse(config.allowedSkillsJson!)).toEqual([ORG_REVIEWER_SKILL]);
    expect(JSON.parse(config.corePermissionsJson!)).toEqual(permissions(REVIEW_TOOLS_V2));
    expect(JSON.parse(config.allowedDelegatesJson!)).toEqual([]);
    expect(preservedTask).toMatchObject({
      enabled: true,
      name: 'Org Reviewer',
      scheduleType: 'weekly',
      scheduledDay: 1,
      scheduledTime: '08:30',
      timezone: 'America/Los_Angeles',
      agentKind: 'opencode',
      agentConfigId: ORG_REVIEWER_PROFILE_ID,
      modelProvider: 'openai',
      modelId: 'gpt-6.1-sol',
    });
    expect(JSON.parse(preservedTask!.allowedMcpsJson!)).toEqual({ rhythm: REVIEW_TOOLS_V2 });
    expect(JSON.parse(preservedTask!.allowedSkillsJson!)).toEqual([ORG_REVIEWER_SKILL]);
  });

  it('does not upgrade a v1 reviewer whose skill was edited', async () => {
    await seedOrgOptimizerTask();
    const skillPath = await downgradeToV1();
    const edited = readFileSync(skillPath, 'utf8') + '\nHuman-authored local addition.\n';
    writeFileSync(skillPath, edited);
    expect((await seedOrgOptimizerTask()).reviewerTaskSkippedReason).toContain('differs from the owned asset');
    expect(readFileSync(skillPath, 'utf8')).toBe(edited);
    expect((await scheduled()).filter(task => task.enabled)).toHaveLength(0);
  });

  it('preserves an edited skill and disables scheduled execution', async () => {
    await seedOrgOptimizerTask();
    const skillPath = path.join(skillsRoot(), ORG_REVIEWER_SKILL, 'SKILL.md');
    const edited = readFileSync(skillPath, 'utf8') + '\nHuman-authored local addition.\n';
    writeFileSync(skillPath, edited);
    const result = await seedOrgOptimizerTask();
    expect(result.reviewerTaskSkippedReason).toContain('differs from the owned asset');
    expect(readFileSync(skillPath, 'utf8')).toBe(edited);
    expect((await scheduled()).filter(task => task.enabled)).toHaveLength(0);
  });

  it('does not resurrect a deleted skill', async () => {
    await seedOrgOptimizerTask();
    const skillPath = path.join(skillsRoot(), ORG_REVIEWER_SKILL, 'SKILL.md');
    unlinkSync(skillPath);
    expect((await seedOrgOptimizerTask()).reviewerTaskSkippedReason).toContain('skill deleted by user');
    expect(() => readFileSync(skillPath)).toThrow();
    expect((await scheduled()).filter(task => task.enabled)).toHaveLength(0);
  });

  it('preserves broadened profile bytes but disables it and its task', async () => {
    await seedOrgOptimizerTask();
    const configs = new AgentConfigsRepository();
    const broad = '{"rhythm":[],"filesystem":[]}';
    configs.update(ORG_REVIEWER_PROFILE_ID, { allowedMcpsJson: broad });
    expect((await seedOrgOptimizerTask()).reviewerTaskSkippedReason).toContain('policy changed');
    expect(configs.getById(ORG_REVIEWER_PROFILE_ID)).toMatchObject({ enabled: false, allowedMcpsJson: broad });
    expect((await scheduled()).filter(task => task.enabled)).toHaveLength(0);
  });

  it('preserves a foreign OpenCode alias for review but disables its profile and task', async () => {
    await seedOrgOptimizerTask();
    const configs = new AgentConfigsRepository();
    configs.update(ORG_REVIEWER_PROFILE_ID, { ocAgent: 'foreign-agent' });

    expect((await seedOrgOptimizerTask()).reviewerTaskSkippedReason).toContain('policy changed');
    expect(configs.getById(ORG_REVIEWER_PROFILE_ID)).toMatchObject({ enabled: false, ocAgent: 'foreign-agent' });
    expect((await scheduled()).filter(task => task.enabled)).toHaveLength(0);
  });

  it('does not recreate a deleted reviewer profile or re-enable a deliberately disabled one', async () => {
    await seedOrgOptimizerTask();
    const configs = new AgentConfigsRepository();
    configs.update(ORG_REVIEWER_PROFILE_ID, { enabled: false });
    await seedOrgOptimizerTask();
    expect(configs.getById(ORG_REVIEWER_PROFILE_ID)!.enabled).toBe(false);
    configs.remove(ORG_REVIEWER_PROFILE_ID);
    expect((await seedOrgOptimizerTask()).reviewerTaskSkippedReason).toContain('profile deleted by user');
    expect(configs.getById(ORG_REVIEWER_PROFILE_ID)).toBeNull();
    expect((await scheduled()).filter(task => task.enabled)).toHaveLength(0);
  });

  it('creates no schedule when the real projection boundary reports a blocked file', async () => {
    vi.mocked(projectAgentProfileAfterWrite).mockReturnValue({ kind: 'blocked', revision: 0 });
    expect((await seedOrgOptimizerTask()).reviewerTaskSkippedReason).toContain('projection blocked');
    expect(await scheduled()).toHaveLength(0);
  });

  it('skips a missing role without seeding an unsafe fallback', async () => {
    vi.stubEnv('MCP_ROLES_DIR', skillsRoot());
    expect((await seedOrgOptimizerTask()).reviewerTaskSeeded).toBe(false);
    expect(new AgentConfigsRepository().getById(ORG_REVIEWER_PROFILE_ID)).toBeNull();
    expect(await scheduled()).toHaveLength(0);
  });
});
