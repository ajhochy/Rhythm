import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runMigrations } from '../../database/migrations';
import { setDb } from '../../database/db';
import type { AgentOrgProposal } from '../../models/agent_org_proposal';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { AgentScheduledTasksRepository } from '../../repositories/agent_scheduled_tasks_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { armOrgEvaluationApplyFence, assertOrgEvaluationApplyFenceSync } from '../org_evaluation_apply_fence';
import { useTempManagedSkillsRoot } from '../../__tests__/_managed_skills_temp_root';
import { registerAllProposalAppliers } from '../org_proposal_appliers_wiring';
import { applyApprovedProposalAsync, registerProposalValidator, type ProposalApplier } from '../org_proposal_apply_service';
import { applyApprovedScopeProposal } from '../org_proposal_scope_lifecycle';

import { createHumanApplierFixture, type HumanApplierFixture } from '../../__tests__/helpers/org_proposal_human_applier_fixture';
import { consumeOrgProposalApplicationAuthority } from '../../security/org_proposal_human_authority';
let humanFixture: HumanApplierFixture | undefined;
let db: Database.Database;
const managedRoot = useTempManagedSkillsRoot('rhythm-evaluation-fence');
afterEach(() => { humanFixture?.dispose(); humanFixture = undefined; setDb(null); db?.close(); });

describe('evaluated apply fence', () => {
  it('rejects a formerly absent managed skill appearing after approval recapture', () => {
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    const profile = new AgentConfigsRepository().insert({ label: 'Target', icon: 'x',
      allowedSkillsJson: '["was-absent"]' });
    const proposal = { id: 'absence-race', kind: 'refine-config', targetRef: `agent_config:${profile.id}`,
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }) } as AgentOrgProposal;
    armOrgEvaluationApplyFence(proposal, {
      schemaVersion: 1, effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'refine-config', targetRef: proposal.targetRef!, targetRevision: String(profile.revision),
      profiles: [{ id: profile.id, label: profile.label, systemPrompt: profile.systemPrompt,
        revision: profile.revision ?? 0, allowedMcpsJson: profile.allowedMcpsJson,
        allowedSkillsJson: profile.allowedSkillsJson, corePermissionsJson: profile.corePermissionsJson,
        allowedDelegatesJson: profile.allowedDelegatesJson, isManager: profile.isManager,
        modelProvider: profile.modelProvider, modelId: profile.modelId }],
      skills: [], schedules: [], recipes: [], managedSkillFiles: [], managedSkillAbsences: ['was-absent'],
    });
    expect(assertOrgEvaluationApplyFenceSync(proposal)).not.toBeNull();
    const dir = join(managedRoot(), 'was-absent');
    mkdirSync(dir);
    writeFileSync(join(dir, 'SKILL.md'), '# New skill\n');
    expect(() => assertOrgEvaluationApplyFenceSync(proposal)).toThrow(/absent managed skill appeared/);
  });
  it('accepts a manager whose absent delegate roster was frozen as an empty graph, but still refuses a real roster change', () => {
    // Bug this catches: delegation snapshots freeze NULL as '[]', so every first delegation grant failed the fence.
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    const configs = new AgentConfigsRepository();
    const manager = configs.insert({ label: 'Manager', icon: 'x', isManager: true, allowedSkillsJson: '[]' });
    expect(manager.allowedDelegatesJson ?? null).toBeNull();
    const proposal = { id: 'null-roster', kind: 'grant-delegation', targetRef: `agent_config:${manager.id}`,
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }) } as AgentOrgProposal;
    armOrgEvaluationApplyFence(proposal, {
      schemaVersion: 1, effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'grant-delegation', targetRef: proposal.targetRef!, targetRevision: String(manager.revision),
      profiles: [{ id: manager.id, label: manager.label, systemPrompt: manager.systemPrompt,
        revision: manager.revision ?? 0, allowedMcpsJson: manager.allowedMcpsJson,
        allowedSkillsJson: manager.allowedSkillsJson, corePermissionsJson: manager.corePermissionsJson,
        allowedDelegatesJson: '[]', isManager: manager.isManager,
        modelProvider: manager.modelProvider, modelId: manager.modelId }],
      skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    });
    expect(assertOrgEvaluationApplyFenceSync(proposal)).not.toBeNull();
    db.prepare('UPDATE agent_configs SET allowed_delegates_json = ? WHERE id = ?').run('["someone-else"]', manager.id);
    expect(() => assertOrgEvaluationApplyFenceSync(proposal)).toThrow(/changed after approval/);
  });
  it('refuses an unrelated profile edit after the approved claim but before the scope pair', async () => {
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    humanFixture = await createHumanApplierFixture();
    await humanFixture.registerAll();
    const configs = new AgentConfigsRepository();
    const proposals = new AgentOrgProposalsRepository(db);
    const profile = configs.insert({ label: 'Scoped target', icon: 'x',
      systemPrompt: 'tested prompt', allowedSkillsJson: '["initial"]' });
    const proposal = await proposals.createAsync({
      kind: 'refine-scope', risk: 'high', title: 'Scoped improvement',
      targetRef: `agent_config:${profile.id}`,
      changeJson: JSON.stringify({ scopePatch: { agentConfigId: profile.id,
        field: 'allowedSkillsJson', add: ['reviewed-skill'] } }),
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }),
      dedupKey: 'evaluated-scope-unrelated-edit',
    });
    armOrgEvaluationApplyFence(proposal, {
      schemaVersion: 1, effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'refine-scope', targetRef: `agent_config:${profile.id}`,
      targetRevision: String(profile.revision), profiles: [{
        id: profile.id, label: profile.label, systemPrompt: profile.systemPrompt,
        revision: profile.revision ?? 0, allowedMcpsJson: profile.allowedMcpsJson,
        allowedSkillsJson: profile.allowedSkillsJson, corePermissionsJson: profile.corePermissionsJson,
        allowedDelegatesJson: profile.allowedDelegatesJson, isManager: profile.isManager,
        modelProvider: profile.modelProvider, modelId: profile.modelId,
      }], skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    });
    // Scope preparers are pure; capture the existing callback through its registrar.
    const scopeAppliers = new Map<string, ProposalApplier>();
    registerAllProposalAppliers({ registerProposalApplier: (kind, applier) => { scopeAppliers.set(kind, applier); }, registerProposalValidator });
    const prepared = await scopeAppliers.get('refine-scope')!(proposal);
    expect(prepared.scopePair).toBeDefined();
    const originalClaim = proposals.claimScopeApprovedWithSnapshotAsync.bind(proposals);
    proposals.claimScopeApprovedWithSnapshotAsync = async (input) => {
      const claimed = await originalClaim(input);
      if (claimed) configs.update(profile.id, { systemPrompt: 'operator changed prompt',
        modelProvider: 'openai', modelId: 'gpt-6.1-sol' });
      return claimed;
    };
    const authority = await humanFixture.human.authority(proposal);
    consumeOrgProposalApplicationAuthority(authority, proposal, humanFixture.actorId, false);
    const outcome = await applyApprovedScopeProposal({ proposal, authority,
      decidedByUserId: humanFixture.actorId, changeJson: prepared.changeJson!,
      beforeSnapshotJson: prepared.beforeSnapshotJson!, pair: prepared.scopePair!,
      deps: { proposalsRepo: proposals } });
    expect(outcome.kind).toBe('conflict');
    expect(configs.getById(profile.id)?.allowedSkillsJson).toBe('["initial"]');
    expect(configs.getById(profile.id)?.systemPrompt).toBe('operator changed prompt');
    expect(configs.getById(profile.id)?.modelId).toBe('gpt-6.1-sol');
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('failed');
  });

  it('rejects an operator edit made after approval recapture and preserves the live config', async () => {
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    humanFixture = await createHumanApplierFixture();
    const configs = new AgentConfigsRepository();
    const original = configs.insert({ label: 'Target', icon: 'x', systemPrompt: 'original' });
    const proposal = await humanFixture.persist({
      title: 'Exact evaluated writer fixture', risk: 'high',
      id: 'evaluated-race', kind: 'refine-config', targetRef: `agent_config:${original.id}`,
      changeJson: JSON.stringify({ configPatch: { agentConfigId: original.id,
        field: 'system_prompt', value: 'tested candidate' } }),
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }),
    });
    armOrgEvaluationApplyFence(proposal, {
      schemaVersion: 1, effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'refine-config', targetRef: proposal.targetRef!,
      targetRevision: String(original.revision), profiles: [{
        id: original.id, label: original.label, systemPrompt: original.systemPrompt,
        revision: original.revision ?? 0, allowedMcpsJson: original.allowedMcpsJson,
        allowedSkillsJson: original.allowedSkillsJson, corePermissionsJson: original.corePermissionsJson,
        allowedDelegatesJson: original.allowedDelegatesJson, isManager: original.isManager,
        modelProvider: original.modelProvider, modelId: original.modelId,
      }], skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    });
    const appliers = new Map<string, ProposalApplier>();
    registerAllProposalAppliers({ registerProposalApplier: (kind, applier) => { appliers.set(kind, applier); },
      registerProposalValidator });
    configs.update(original.id, { systemPrompt: 'operator edit' });
    humanFixture.registerProposalApplier('refine-config', appliers.get('refine-config')!);
    await expect(humanFixture.apply(proposal)).rejects.toThrow(/Evaluated profile changed/);
    expect(configs.getById(original.id)?.systemPrompt).toBe('operator edit');
  });

  it('blocks publishing a skill changed after recapture before making an outbound request', async () => {
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    humanFixture = await createHumanApplierFixture();
    const skills = new AgentSkillsRepository();
    const skill = skills.create({ title: 'Reviewed skill', body: 'reviewed bytes' });
    const proposal = await humanFixture.persist({
      title: 'Exact evaluated writer fixture', risk: 'high',
      id: 'evaluated-publish-race', kind: 'publish-skill-to-org', targetRef: `skill:${skill.id}`,
      changeJson: JSON.stringify({ skillName: skill.title, action: 'unpublish' }),
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }),
    });
    armOrgEvaluationApplyFence(proposal, {
      schemaVersion: 1, effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'publish-skill-to-org', targetRef: proposal.targetRef!,
      targetRevision: String(skill.version), profiles: [], skills: [{
        id: skill.id, title: skill.title, body: skill.body, description: skill.description,
        whenToUse: skill.whenToUse, version: skill.version,
      }], schedules: [], recipes: [], managedSkillFiles: [],
    });
    const appliers = new Map<string, ProposalApplier>();
    registerAllProposalAppliers({ registerProposalApplier: (kind, applier) => { appliers.set(kind, applier); },
      registerProposalValidator });
    const misbound = await humanFixture.persist({ ...proposal, id: 'evaluated-publish-wrong-target',
      changeJson: JSON.stringify({ skillName: 'Different skill', action: 'unpublish' }) });
    armOrgEvaluationApplyFence(misbound, {
      schemaVersion: 1, effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'publish-skill-to-org', targetRef: proposal.targetRef!,
      targetRevision: String(skill.version), profiles: [], skills: [{
        id: skill.id, title: skill.title, body: skill.body, description: skill.description,
        whenToUse: skill.whenToUse, version: skill.version,
      }], schedules: [], recipes: [], managedSkillFiles: [],
    });
    humanFixture.registerProposalApplier('publish-skill-to-org', appliers.get('publish-skill-to-org')!);
    await expect(humanFixture.apply(misbound)).rejects.toThrow(/publication target differs/);
    db.prepare('UPDATE agent_skills SET body = ? WHERE id = ?').run('operator edit', skill.id);
    await expect(humanFixture.apply(proposal)).rejects.toThrow(/Evaluated skill changed/);
  });

  it('uses the frozen scheduled-task revision and exact field preimage for evaluated edits', async () => {
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    humanFixture = await createHumanApplierFixture();
    const tasks = new AgentScheduledTasksRepository();
    const original = await tasks.createAsync({ name: 'Reviewed schedule', scheduleType: 'daily',
      prompt: 'original prompt' });
    const proposal = await humanFixture.persist({
      title: 'Exact evaluated writer fixture', risk: 'high',
      id: 'evaluated-task-race', kind: 'refine-task', targetRef: `scheduled_task:${original.id}`,
      changeJson: JSON.stringify({ taskPatch: { scheduledTaskId: original.id,
        field: 'prompt', value: 'tested prompt' } }),
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }),
    });
    const frozen = {
      schemaVersion: 1 as const, effectiveModel: { providerID: 'anthropic' as const,
        modelID: 'claude-sonnet-4-6' as const, source: 'hardcoded-default' as const },
      kind: 'refine-task' as const, targetRef: proposal.targetRef!,
      targetRevision: original.updatedAt, profiles: [], skills: [], recipes: [], managedSkillFiles: [],
      schedules: [{ id: original.id, name: original.name, description: original.description,
        prompt: original.prompt, agentKind: original.agentKind, agentConfigId: original.agentConfigId,
        modelProvider: original.modelProvider, modelId: original.modelId, enabled: original.enabled,
        scheduleType: original.scheduleType, scheduledTime: original.scheduledTime,
        scheduledDay: original.scheduledDay, timezone: original.timezone,
        cronExpression: original.cronExpression, runAt: original.runAt,
        allowedMcpsJson: original.allowedMcpsJson, allowedSkillsJson: original.allowedSkillsJson }],
    };
    armOrgEvaluationApplyFence(proposal, frozen);
    const appliers = new Map<string, ProposalApplier>();
    registerAllProposalAppliers({ registerProposalApplier: (kind, applier) => { appliers.set(kind, applier); },
      registerProposalValidator });
    humanFixture.registerProposalApplier('refine-task', appliers.get('refine-task')!);
    db.prepare('UPDATE agent_scheduled_tasks SET name=? WHERE id=?').run('operator renamed', original.id);
    await expect(humanFixture.apply(proposal)).rejects.toThrow(/Evaluated scheduled task changed/);
    db.prepare('UPDATE agent_scheduled_tasks SET name=? WHERE id=?').run(original.name, original.id);
    db.prepare('UPDATE agent_scheduled_tasks SET prompt=?, updated_at=? WHERE id=?')
      .run('operator edit', '2099-01-01T00:00:00.000Z', original.id);
    const retry = (await humanFixture.proposals.findByIdAsync(proposal.id))!;
    armOrgEvaluationApplyFence(retry, frozen);
    await expect(humanFixture.apply(retry)).rejects.toThrow(/Evaluated scheduled task changed/);
    expect((await tasks.findByIdAsync(original.id))?.prompt).toBe('operator edit');

    db.prepare('UPDATE agent_scheduled_tasks SET prompt=?, updated_at=? WHERE id=?')
      .run(original.prompt, original.updatedAt, original.id);
    const finalReview = (await humanFixture.proposals.findByIdAsync(proposal.id))!;
    armOrgEvaluationApplyFence(finalReview, frozen);
    await humanFixture.apply(finalReview);
    expect((await tasks.findByIdAsync(original.id))?.prompt).toBe('tested prompt');
  });

  it('rejects a delegation write when the frozen manager revision changes at the mutation boundary', async () => {
    // Bug this catches: delegation merged a stale evaluated graph over an authorized manager edit.
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    humanFixture = await createHumanApplierFixture();
    const configs = new AgentConfigsRepository();
    const manager = configs.insert({
      id: 'evaluated-delegation-manager', label: 'Evaluated manager', icon: 'manager', isAgent: true, isManager: true,
    });
    const delegate = configs.insert({
      id: 'evaluated-delegation-target', label: 'Evaluated delegate', icon: 'agent', isAgent: true,
    });
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      kind: 'grant-delegation', risk: 'high', title: 'Grant evaluated delegation',
      targetRef: `agent_config:${manager.id}`,
      changeJson: JSON.stringify({
        agentConfigId: manager.id,
        allowed_delegates_json: { add: [delegate.id] },
      }),
      provenanceJson: JSON.stringify({ source: 'org-reviewer-evaluated' }),
      dedupKey: 'evaluated-delegation-write-race',
    });
    armOrgEvaluationApplyFence(proposal, {
      schemaVersion: 1,
      effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
      kind: 'grant-delegation', targetRef: proposal.targetRef!, targetRevision: String(manager.revision),
      profiles: [{
        id: manager.id, label: manager.label, systemPrompt: manager.systemPrompt,
        revision: manager.revision ?? 0, allowedMcpsJson: manager.allowedMcpsJson,
        allowedSkillsJson: manager.allowedSkillsJson, corePermissionsJson: manager.corePermissionsJson,
        allowedDelegatesJson: manager.allowedDelegatesJson, isManager: manager.isManager,
        modelProvider: manager.modelProvider, modelId: manager.modelId,
      }],
      skills: [], schedules: [], recipes: [], managedSkillFiles: [],
    });

    // An independent operator edit must commit OUTSIDE the target transaction.
    // Capture the real registered callback; enter it through real human approval,
    // durable claim and consumed ALS. Never replace its authority/fence/SQL code.
    const appliers = new Map<string, ProposalApplier>();
    registerAllProposalAppliers({
      registerProposalApplier: (kind, applier) => { appliers.set(kind, applier); },
      registerProposalValidator,
    });
    const actualDelegation = appliers.get('grant-delegation');
    expect(typeof actualDelegation).toBe('function');
    if (!actualDelegation) throw new Error('Actual registered delegation callback is required');
    const observed: { injections: number; operatorRow?: unknown } = { injections: 0 };
    humanFixture.registerProposalApplier('grant-delegation', (claimed) => {
      expect(claimed).toMatchObject({ id: proposal.id, status: 'approved', decidedByUserId: humanFixture!.actorId });
      expect(db.inTransaction, 'operator action precedes the actual target transaction').toBe(false);
      expect(db.prepare('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id=?').get(proposal.id))
        .toEqual({ status: 'approved', decided_by_user_id: humanFixture!.actorId });
      expect(configs.update(manager.id, { systemPrompt: 'operator edit during delegation apply' }, manager.revision)).not.toBeNull();
      observed.injections++;
      observed.operatorRow = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(manager.id);
      return actualDelegation(claimed);
    });

    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: humanFixture.actorId,
      authority: await humanFixture.human.authority(proposal) })).rejects.toThrow(
      'Evaluated profile changed after approval validation',
    );
    expect(observed.injections, 'real post-approval independent operator write was reached exactly once').toBe(1);
    expect(db.prepare('SELECT * FROM agent_configs WHERE id=?').get(manager.id)).toEqual(observed.operatorRow);

    expect(configs.getById(manager.id)).toMatchObject({
      systemPrompt: 'operator edit during delegation apply',
      allowedDelegatesJson: null,
    });
    await expect(proposals.findByIdAsync(proposal.id)).resolves.toMatchObject({ status: 'failed' });
  });
});
