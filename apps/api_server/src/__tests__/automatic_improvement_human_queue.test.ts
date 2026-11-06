import Database from 'better-sqlite3';
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Close only the unrelated singleton engine transport in these source/HTTP
// contracts, including old-writer RED reload attempts. Actual authority, file
// writers, SQLite and generated preview validation remain real.
vi.mock('../services/opencode_engine', () => ({
  opencodeClient: { isReady: false, listSkills: vi.fn(async () => []),
    reloadSkills: vi.fn(async () => undefined), reloadConfig: vi.fn(async () => undefined) },
  opencodeSessionMap: new Map<string, string>(),
}));

// Real SQLite + owned synthetic files, injected judges only. No model/engine calls.
describe('all automatic improvements await exact human review', () => {
  let db: Database.Database;
  let root: string;
  let ownerId: number;
  let sessionId: string;
  let configId: string;
  let proposals: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;
  let skills: import('../repositories/agent_skills_repository').AgentSkillsRepository;
  let configs: import('../repositories/agent_configs_repository').AgentConfigsRepository;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('AGENT_LOCAL', 'true');
    vi.stubEnv('AGENT_SKILL_REFINEMENT_ENABLED', 'true');
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'human-queue-contract-')));
    // Read-only publication capture requires an existing canonical owned root.
    mkdirSync(join(root, 'managed'), { mode: 0o700 });
    vi.stubEnv('RHYTHM_MANAGED_SKILLS_DIR', join(root, 'managed'));
    const { runMigrations } = await import('../database/migrations');
    const { setDb } = await import('../database/db');
    const { UsersRepository } = await import('../repositories/users_repository');
    const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
    const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
    const { AgentSkillsRepository } = await import('../repositories/agent_skills_repository');
    const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository');
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);
    ownerId = new UsersRepository().create({ name: 'Source owner', email: 'source-owner@example.invalid' }).id;
    configs = new AgentConfigsRepository();
    configId = configs.insert({ label: 'Source agent', icon: 'x', allowedSkillsJson: '[]' }).id;
    sessionId = new AgentSessionsRepository().insert({ agentKind: 'codex', taskId: null, profileId: configId as never,
      cwd: root, name: 'Owned source', ownerUserId: ownerId }).id;
    proposals = new AgentOrgProposalsRepository(db);
    skills = new AgentSkillsRepository();
  });
  afterEach(async () => {
    const { setDb } = await import('../database/db');
    setDb(null);
    db?.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules();
  });

  it('auto-c1: auto policy never authorizes autonomous application while retaining generation and monitoring', async () => {
    const policy = await import('../services/org_optimizer_policy');
    const settings = { mode: 'auto' as const, disabledFamilies: new Set<never>() };
    expect(policy.mayAutoApply(settings)).toBe(false);
    expect(policy.isGenerationAllowedForKind(settings, 'refine-skill')).toBe(true);
    expect(policy.mayMutateLifecycle(settings)).toBe(true);
  });

  it('auto-c2: direct unattended low-risk apply cannot mutate targets or proposal lifecycle', async () => {
    const { applyProposal } = await import('../services/org_proposal_apply');
    const proposal = await proposals.createAsync({ kind: 'refine-skill', risk: 'low', title: 'Autonomous candidate',
      ownerUserId: ownerId, changeJson: JSON.stringify({ skillName: 'sample', priorBody: 'OLD', revisedBody: 'NEW' }) });
    const before = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id);
    const result = await applyProposal(proposal, { proposalsRepo: proposals, configsRepo: configs, skillsRepo: skills });
    expect(result).toMatchObject({ status: 'refused-high-risk', reason: 'human-approval-required' });
    expect(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id)).toEqual(before);
    expect(configs.getById(configId)?.allowedSkillsJson).toBe('[]');
  });

  it('auto-c3: verified globally enabled promotion remains a proposal and reports human approval required', async () => {
    const { attemptAutoPromotionAsync } = await import('../services/auto_promotion_gate');
    const proposal = await proposals.createAsync({ kind: 'create-agent', risk: 'low', title: 'Verified candidate', ownerUserId: ownerId });
    db.prepare("UPDATE agent_org_proposals SET outcome_status='verified' WHERE id=?").run(proposal.id);
    const result = await attemptAutoPromotionAsync(proposal.id, {
      availability: { isAvailable: () => true }, proposalsRepo: proposals,
      trustStateRepo: { getSingletonAsync: async () => ({ autoPromotionEligible: true, autoPromotionEnabled: true, totalRegressions: 0, enabledAt: '2026-11-05T00:00:00Z' }) } as never,
    });
    expect(result.status).toBe('human-approval-required');
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
    expect((await proposals.findByIdAsync(proposal.id))?.decidedByUserId).toBeNull();
  });

  it('auto-c4: a better skill candidate queues its exact bytes for the source owner without invoking apply', async () => {
    const { writeManagedSkill } = await import('../services/rhythm_managed_skills');
    const { refineExistingSkill } = await import('../services/skill_refiner');
    const location = writeManagedSkill({ name: 'sample', body: 'OLD', description: 'Existing' });
    skills.create({ title: 'sample', body: 'OLD', confidence: 0.5, status: 'active' });
    const applyToEngine = vi.fn(async () => 'applied-managed' as const);
    const result = await refineExistingSkill({ title: 'sample', body: 'NEW', confidence: 0.9 }, {
      repo: skills, sourceSessionId: sessionId, judge: async () => ({ verdict: 'better', reason: 'Clearer' }), applyToEngine,
    });
    expect(result).toBe('proposed');
    expect(applyToEngine).not.toHaveBeenCalled();
    expect(readFileSync(location, 'utf8')).toContain('OLD');
    const [proposal] = await proposals.listProposedAsync();
    expect(proposal).toMatchObject({ kind: 'refine-skill', ownerUserId: ownerId, status: 'proposed' });
    expect(JSON.parse(proposal.changeJson!)).toMatchObject({ skillName: 'sample', priorBody: 'OLD', revisedBody: 'NEW' });
  });

  it('auto-c5: unknown source ownership never becomes a global skill proposal', async () => {
    const { writeManagedSkill } = await import('../services/rhythm_managed_skills');
    const { refineExistingSkill } = await import('../services/skill_refiner');
    const location = writeManagedSkill({ name: 'unknown-owner', body: 'OLD' });
    skills.create({ title: 'unknown-owner', body: 'OLD', confidence: 0.5, status: 'active' });
    const applyToEngine = vi.fn(async () => 'applied-managed' as const);
    expect(await refineExistingSkill({ title: 'unknown-owner', body: 'NEW', confidence: 0.9 }, {
      repo: skills, judge: async () => ({ verdict: 'better', reason: 'Clearer' }), applyToEngine,
    })).toBe('kept');
    expect(applyToEngine).not.toHaveBeenCalled();
    expect(await proposals.listProposedAsync()).toEqual([]);
    expect(readFileSync(location, 'utf8')).toContain('OLD');
  });

  it('auto-c6: a resumed proposed repair never lands config or becomes applied', async () => {
    const { PostApplyEventsRepository } = await import('../repositories/post_apply_events_repository');
    const { runAutoRepairAsync } = await import('../services/auto_repair_service');
    const original = await proposals.createAsync({ id: 'original', kind: 'refine-config', risk: 'high', title: 'Original', ownerUserId: ownerId });
    const events = new PostApplyEventsRepository();
    await events.createAsync({ proposalId: original.id, profileId: configId, changeType: 'prompt', preChangeSnapshotJson: '{}',
      monitoringWindowStart: '2026-11-05T00:00:00Z', monitoringWindowEnd: '2099-01-01T00:00:00Z' });
    const event = (await events.updateStatusAsync(original.id, { guardrailStatus: 'tripped' }))!;
    const repair = await proposals.createAsync({ kind: 'refine-config', risk: 'high', title: 'Queued repair', ownerUserId: ownerId,
      dedupKey: `post-apply-repair:${original.id}:attempt:1`,
      changeJson: JSON.stringify({ configPatch: { agentConfigId: configId, field: 'system_prompt', value: 'NEW' } }),
      beforeSnapshotJson: JSON.stringify({ agentConfigId: configId, field: 'system_prompt', priorValue: configs.getById(configId)?.systemPrompt ?? null, expectedAppliedValue: 'NEW' }) });
    const before = configs.getById(configId);
    const diagnose = vi.fn(async () => null);
    const triggerAutoRevert = vi.fn();
    const result = await runAutoRepairAsync(event, { diagnosis: { diagnose, configsRepo: configs }, proposalsRepo: proposals, eventsRepo: events, triggerAutoRevert });
    expect(result.outcome).toBe('awaiting-human');
    expect(configs.getById(configId)).toEqual(before);
    expect((await proposals.findByIdAsync(repair.id))?.status).toBe('proposed');
    expect(diagnose).not.toHaveBeenCalled(); expect(triggerAutoRevert).not.toHaveBeenCalled();
    expect(result.event.repairRecheckAfter).toBeNull();
  });

  it('auto-c7: extracted new skill remains solely an owned review payload with no engine file, bind or reload', async () => {
    const { distillFromSession } = await import('../services/skill_extractor');
    const { AgentSessionMessagesRepository } = await import('../repositories/agent_session_messages_repository');
    const messages = new AgentSessionMessagesRepository();
    for (let index = 0; index < 3; index++) {
      messages.append(sessionId, 'input', `Please explain a reusable synthetic procedure in detail, round ${index}.`, `Please explain a reusable synthetic procedure in detail, round ${index}.`);
      messages.append(sessionId, 'output', `A long reusable synthetic answer with clear steps and a distinct result for round ${index}.`, `A long reusable synthetic answer with clear steps and a distinct result for round ${index}.`);
    }
    vi.stubEnv('VITEST', ''); vi.stubEnv('NODE_ENV', 'development');
    const llmCall = vi.fn(async () => JSON.stringify({ title: 'New owned procedure', problem: 'Repeat work', solution: 'Perform the safe procedure', confidence: 0.9, steps: ['First step', 'Second step'] }));
    await distillFromSession(sessionId, { llmCall });
    expect(llmCall).toHaveBeenCalledTimes(1);
    const [proposal] = await proposals.listProposedAsync();
    expect(proposal).toMatchObject({ ownerUserId: ownerId, status: 'proposed' });
    expect(proposal.changeJson).toContain('Perform the safe procedure');
    expect(configs.getById(configId)?.allowedSkillsJson).toBe('[]');
    expect(existsSync(join(root, 'managed', 'drafts'))).toBe(false);
    expect(existsSync(join(root, 'managed', 'new-owned-procedure'))).toBe(false);
    expect(skills.list()).toEqual([]);
  });

  it('auto-c8: harvested scoring and rewrite produce review evidence without changing a live draft body/status', async () => {
    const { writeDraftManagedSkill } = await import('../services/rhythm_managed_skills');
    const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator');
    const location = writeDraftManagedSkill({ name: 'legacy-draft', body: 'OLD', confidence: 0.9, sourceSessionId: sessionId, description: 'Legacy generated skill' });
    const before = readFileSync(location);
    const reload = vi.fn();
    const summary = await evaluateHarvestedDrafts({ scorer: async () => ({ score: 95, reason: 'Complete' }), countUses: () => new Map([['legacy-draft', 99]]),
      rewriter: async () => 'NEW', reload, proposalsRepo: proposals });
    expect(summary.evaluated).toBe(1);
    expect(summary.kept).toBe(0); expect(summary.disabled).toBe(0); expect(summary.rewritten).toBe(0);
    expect(readFileSync(location)).toEqual(before);
    expect(reload).not.toHaveBeenCalled();
    const [proposal] = await proposals.listProposedAsync();
    expect(proposal).toMatchObject({ ownerUserId: ownerId, status: 'proposed' });
  });
  it('auto-c9: fresh diagnosis retains a machine-applicable owned repair and repeated sweeps wait for human approval', async () => {
    const { PostApplyEventsRepository } = await import('../repositories/post_apply_events_repository');
    const { runAutoRepairAsync } = await import('../services/auto_repair_service');
    const original = await proposals.createAsync({ id: 'diagnosed-original', kind: 'refine-config', risk: 'high', title: 'Applied original', status: 'measuring', ownerUserId: ownerId });
    const events = new PostApplyEventsRepository();
    await events.createAsync({ proposalId: original.id, profileId: configId, changeType: 'prompt', preChangeSnapshotJson: '{}',
      monitoringWindowStart: '2026-08-18T00:00:00Z', monitoringWindowEnd: '2099-01-01T00:00:00Z' });
    const event = (await events.updateStatusAsync(original.id, { guardrailStatus: 'tripped' }))!;
    for (let i = 0; i < 6; i++) db.prepare(`INSERT INTO agent_run_outcomes
      (id,session_id,root_session_id,profile_id,terminal_status,objective_verdict,finalized_at)
      VALUES (?,?,?,?,'error','success','2026-08-18T00:00:01Z')`).run(`failure-${i}`, `failure-${i}`, `failure-${i}`, configId);
    const diagnose = vi.fn(async () => ({ diagnosis: 'Repair prompt', rootCause: 'config' as const,
      fixType: 'config-change' as const, concreteFix: 'Use exact heading', confidence: 'high' as const,
      configPatch: { agentConfigId: 'hostile-target', field: 'system_prompt' as const, value: 'NEW' } }));
    const before = configs.getById(configId);
    expect((await runAutoRepairAsync(event, { diagnosis: { diagnose, configsRepo: configs }, proposalsRepo: proposals, eventsRepo: events })).outcome).toBe('awaiting-human');
    const [repair] = await proposals.listProposedAsync();
    expect(repair).toMatchObject({ kind: 'refine-config', ownerUserId: ownerId, status: 'proposed' });
    expect(JSON.parse(repair.changeJson!)).toMatchObject({ configPatch: { agentConfigId: configId, field: 'system_prompt', value: 'NEW' } });
    expect(configs.getById(configId)).toEqual(before);
    expect((await runAutoRepairAsync(event, { diagnosis: { diagnose, configsRepo: configs }, proposalsRepo: proposals, eventsRepo: events })).outcome).toBe('awaiting-human');
    expect(diagnose).toHaveBeenCalledTimes(1);
  });

  it('auto-c10: an exhausted repair count conveys no blanket rollback authority', async () => {
    const { PostApplyEventsRepository } = await import('../repositories/post_apply_events_repository');
    const { runAutoRepairAsync } = await import('../services/auto_repair_service');
    const original = await proposals.createAsync({ id: 'exhausted-original', kind: 'refine-config', risk: 'high', title: 'Original', ownerUserId: ownerId });
    const events = new PostApplyEventsRepository();
    await events.createAsync({ proposalId: original.id, profileId: configId, changeType: 'prompt', preChangeSnapshotJson: '{}',
      monitoringWindowStart: '2026-08-18T00:00:00Z', monitoringWindowEnd: '2099-01-01T00:00:00Z' });
    const event = (await events.updateStatusAsync(original.id, { guardrailStatus: 'tripped', repairAttemptCount: 3 }))!;
    const triggerAutoRevert = vi.fn();
    await runAutoRepairAsync(event, { diagnosis: { diagnose: async () => null, configsRepo: configs }, proposalsRepo: proposals, eventsRepo: events, triggerAutoRevert });
    expect(triggerAutoRevert).not.toHaveBeenCalled();
    expect((await events.findByProposalIdAsync(original.id))?.guardrailStatus).toBe('tripped');
  });

  it('auto-c11: quarantined candidate scoring records evidence once without activating or rewriting the candidate', async () => {
    const { writeManagedSkill } = await import('../services/rhythm_managed_skills');
    const { refineExistingSkill } = await import('../services/skill_refiner');
    const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator');
    const location = writeManagedSkill({ name: 'score-pending', body: 'OLD' });
    skills.create({ title: 'score-pending', body: 'OLD', status: 'active', confidence: 0.5 });
    expect(await refineExistingSkill({ title: 'score-pending', body: 'NEW', confidence: 0.9 }, { repo: skills, sourceSessionId: sessionId,
      judge: async () => ({ verdict: 'better', reason: 'Clearer' }), applyToEngine: async () => 'applied-managed' })).toBe('proposed');
    const [before] = await proposals.listProposedAsync();
    const scorer = vi.fn(async () => ({ score: 95, reason: 'Candidate score only' }));
    await evaluateHarvestedDrafts({ scorer, proposalsRepo: proposals });
    await evaluateHarvestedDrafts({ scorer, proposalsRepo: proposals, ownerUserId: ownerId + 1 });
    expect(scorer).not.toHaveBeenCalled();
    const first = await evaluateHarvestedDrafts({ scorer, proposalsRepo: proposals, ownerUserId: ownerId });
    expect(first.evaluated).toBe(1);
    const current = (await proposals.findByIdAsync(before.id))!;
    expect(current.status).toBe('proposed');
    expect(current.changeJson).toBe(before.changeJson);
    expect(current.revision).toBe(before.revision + 1);
    expect(JSON.parse(current.provenanceJson!).review).toMatchObject({ kind: 'candidate-body-score', score: 95 });
    await evaluateHarvestedDrafts({ scorer, proposalsRepo: proposals, ownerUserId: ownerId });
    expect(scorer).toHaveBeenCalledTimes(1);
    expect(readFileSync(location, 'utf8')).toContain('OLD');
  });

  it('auto-c12: improving a flagged legacy harvest queues exact replacement bytes and never rewrites its file', async () => {
    const { writeDraftManagedSkill } = await import('../services/rhythm_managed_skills');
    const { evaluateHarvestedDrafts } = await import('../services/harvested_skill_evaluator');
    const location = writeDraftManagedSkill({ name: 'flagged-legacy', body: 'OLD', confidence: 0.9, sourceSessionId: sessionId,
      status: 'rewrite-needed', postScore: 10, description: 'Improve this procedure' });
    const before = readFileSync(location);
    const result = await evaluateHarvestedDrafts({ scorer: async () => ({ score: 95, reason: 'Better' }), rewriter: async () => 'NEW', proposalsRepo: proposals });
    expect(result.rewriteAttempted).toBe(1); expect(result.rewritten).toBe(0);
    expect(readFileSync(location)).toEqual(before);
    const [proposal] = await proposals.listProposedAsync();
    expect(proposal.ownerUserId).toBe(ownerId);
    expect(JSON.parse(proposal.changeJson!)).toMatchObject({ priorBody: 'OLD', revisedBody: 'NEW' });
  });

  it('auto-c13: existing library reuse queues an owned exact scope delta without changing the profile', async () => {
    const { writeManagedSkill } = await import('../services/rhythm_managed_skills');
    const { distillFromSession } = await import('../services/skill_extractor');
    const { AgentSessionMessagesRepository } = await import('../repositories/agent_session_messages_repository');
    writeManagedSkill({ name: 'existing-procedure', body: 'Existing safe procedure' });
    const messages = new AgentSessionMessagesRepository();
    for (let index = 0; index < 3; index++) {
      messages.append(sessionId, 'input', 'Explain the complete reusable procedure with concrete steps.', 'Explain the complete reusable procedure with concrete steps.');
      messages.append(sessionId, 'output', 'A long reusable synthetic answer with clear steps and a distinct result.', 'A long reusable synthetic answer with clear steps and a distinct result.');
    }
    const before = configs.getById(configId);
    vi.stubEnv('VITEST', ''); vi.stubEnv('NODE_ENV', 'development');
    await distillFromSession(sessionId, { llmCall: async () => JSON.stringify({ title: 'Existing procedure', problem: 'Repeat work', solution: 'Perform the safe procedure', confidence: 0.9, steps: ['First step', 'Second step'] }) });
    const [proposal] = await proposals.listProposedAsync();
    expect(proposal).toMatchObject({ kind: 'broaden-scope', ownerUserId: ownerId, status: 'proposed', targetRef: `agent_config:${configId}` });
    expect(JSON.parse(proposal.changeJson!)).toEqual({ agentConfigId: configId, field: 'allowedSkillsJson', add: ['existing-procedure'] });
    expect(JSON.parse(proposal.provenanceJson!)).toMatchObject({ expectedTargetRevision: before?.revision, expectedPriorValue: '[]' });
    expect(configs.getById(configId)).toEqual(before);
    expect(skills.list()).toEqual([]);
  });

});
