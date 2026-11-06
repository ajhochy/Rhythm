/**
 * Original #1434 trail, concurrent edit, secret preimage and projection scenarios
 * composed with explicit human rollback. Exhausted/legacy histories remain held
 * with exact audit evidence and untouched targets, never inferred actor authority.
 * Current scalar fixtures exercise actual signed rollback CAS, canonical files,
 * projection compensation, fresh review retry and byte-exact secret restoration.
 * Historical repair-chain restoration is not represented as a supported adapter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createOrgProposalApplicationHuman, type OrgProposalApplicationHuman } from '../../__tests__/helpers/org_proposal_application_human';
import { revertProposal } from '../org_proposal_apply';
import { orgProposalRollbackView } from '../../security/org_proposal_rollback_authority';
import { runMigrations } from '../../database/migrations';
import { setDb } from '../../database/db';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { PostApplyEventsRepository } from '../../repositories/post_apply_events_repository';
import { logger } from '../../utils/logger';
import { runAutoRevertAsync } from '../auto_revert_service';

let db: Database.Database;
let configsRepo: AgentConfigsRepository;
let proposalsRepo: AgentOrgProposalsRepository;
let eventsRepo: PostApplyEventsRepository;
let human: OrgProposalApplicationHuman | undefined;
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, reloadConfig: vi.fn(async () => true) } }));

/** Mirrors auto_revert_service.ts's `fingerprintOf` — independent computation for exact-hash assertions. */
function sha256Hex(material: string): string {
  return createHash('sha256').update(material).digest('hex');
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
  db.prepare('INSERT INTO users(id,name,email) VALUES(1,?,?)').run('Synthetic rollback human', 'rollback-human@fixture.invalid');
  configsRepo = new AgentConfigsRepository();
  proposalsRepo = new AgentOrgProposalsRepository(db);
  eventsRepo = new PostApplyEventsRepository(db);
});

afterEach(() => {
  human?.restore(); human = undefined;
  vi.unstubAllEnvs(); vi.restoreAllMocks();
});

/**
 * Seeds the exact shape the real pipeline produces by the time D2.4 fires:
 * an ORIGINAL `refine-config` proposal already `applied` (model swapped
 * from `priorModel` to `appliedModel`, `beforeSnapshotJson` recording the
 * real prior value — the codebase's established `ConfigFieldSnapshot`
 * shape), 3 exhausted repair proposals recorded on the PostApplyEvent (each
 * itself a real `applied` refine-config row, mirroring D2.3's own repair
 * proposals), and a `tripped` PostApplyEvent pointing at the original.
 */
async function seedExhaustedRepairScenario(over: {
  priorModel?: string;
  appliedModel?: string;
  lastRepairModel?: string;
  repairRationale?: (attempt: number) => string;
} = {}) {
  const priorModel = over.priorModel ?? 'anthropic/claude-haiku';
  const appliedModel = over.appliedModel ?? 'anthropic/claude-opus';
  const lastRepairModel = over.lastRepairModel ?? 'anthropic/claude-sonnet-3';

  const config = configsRepo.insert({ id: 'profile-1', label: 'Profile 1', icon: 'x', modelId: priorModel.split('/')[1], modelProvider: priorModel.split('/')[0] });

  const originalProposal = await proposalsRepo.createAsync({
    id: 'proposal-original',
    kind: 'refine-config',
    risk: 'high',
    status: 'applied',
    title: 'Swap model for profile-1',
    rationale: 'Original model caused guardrail regressions',
    targetRef: 'agent_config:profile-1',
    changeJson: JSON.stringify({ configPatch: { agentConfigId: 'profile-1', field: 'model', value: appliedModel } }),
    beforeSnapshotJson: JSON.stringify({ agentConfigId: 'profile-1', field: 'model', priorValue: priorModel }),
  });

  // Repairs actually mutate the live config (mirrors auto_repair_service.ts) —
  // by the time all 3 exhaust, the live value is whatever attempt 3 left it as.
  configsRepo.update('profile-1', { modelProvider: lastRepairModel.split('/')[0], modelId: lastRepairModel.split('/')[1] });

  const repairIds: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const repair = await proposalsRepo.createAsync({
      id: `repair-${i}`,
      kind: 'refine-config',
      risk: 'high',
      status: 'applied',
      title: `D2.3 auto-repair attempt ${i} for profile-1`,
      rationale: over.repairRationale ? over.repairRationale(i) : `Root cause for profile-1, attempt ${i}`,
      targetRef: 'agent_config:profile-1',
      changeJson: JSON.stringify({ configPatch: { agentConfigId: 'profile-1', field: 'model', value: `anthropic/claude-sonnet-${i}` } }),
    });
    repairIds.push(repair.id);
  }

  await eventsRepo.createAsync({
    proposalId: 'proposal-original',
    profileId: 'profile-1',
    changeType: 'prompt',
    preChangeSnapshotJson: JSON.stringify({ profileId: 'profile-1', revisionBefore: config.revision }),
    monitoringWindowStart: '2026-08-19T00:00:00.000Z',
    monitoringWindowEnd: '2026-08-19T01:00:00.000Z',
  });
  await eventsRepo.updateStatusAsync('proposal-original', {
    guardrailStatus: 'tripped',
    repairProposalIdsJson: JSON.stringify(repairIds),
  });
  const event = await eventsRepo.findByProposalIdAsync('proposal-original');
  return { event: event!, originalProposal, repairIds, priorModel, appliedModel, lastRepairModel };
}

/**
 * Second pass (independent review) — the CURRENT-shape scenario: every
 * snapshot (original apply AND each repair) carries `expectedAppliedValue`,
 * exactly what auto_repair_service.ts and org_proposal_appliers_wiring.ts's
 * refineConfigApplier both now write. Exercises the value+revision CAS path
 * in revertProposal's isConfigFieldSnapshot branch, unlike
 * seedExhaustedRepairScenario above (which pins backward-compat with
 * pre-existing legacy snapshots that never carried this field).
 */
async function seedCasProtectedRepairScenario(finalLiveModel = 'anthropic/claude-sonnet-3') {
  const priorModel = 'anthropic/claude-haiku';
  const appliedModel = 'anthropic/claude-opus';

  configsRepo.insert({ id: 'profile-cas', label: 'Profile CAS', icon: 'x', modelProvider: 'anthropic', modelId: 'claude-haiku' });

  await proposalsRepo.createAsync({
    id: 'proposal-cas-original',
    kind: 'refine-config',
    risk: 'high',
    status: 'applied',
    title: 'Swap model for profile-cas',
    targetRef: 'agent_config:profile-cas',
    changeJson: JSON.stringify({ configPatch: { agentConfigId: 'profile-cas', field: 'model', value: appliedModel } }),
    beforeSnapshotJson: JSON.stringify({
      agentConfigId: 'profile-cas', field: 'model', priorValue: priorModel, expectedAppliedValue: appliedModel,
    }),
  });

  // Each repair's OWN snapshot chains to the next: repair i expects the
  // PREVIOUS attempt's value live, and lands its own.
  const repairValues = ['anthropic/claude-sonnet-1', 'anthropic/claude-sonnet-2', finalLiveModel];
  let expectedBefore = appliedModel;
  const repairIds: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const repair = await proposalsRepo.createAsync({
      id: `repair-cas-${i + 1}`,
      kind: 'refine-config',
      risk: 'high',
      status: 'applied',
      title: `D2.3 auto-repair attempt ${i + 1} for profile-cas`,
      targetRef: 'agent_config:profile-cas',
      changeJson: JSON.stringify({ source: 'auto-repair-service', profileId: 'profile-cas', field: 'model' }),
      beforeSnapshotJson: JSON.stringify({
        agentConfigId: 'profile-cas',
        field: 'model',
        priorValue: expectedBefore,
        expectedAppliedValue: repairValues[i],
      }),
    });
    repairIds.push(repair.id);
    expectedBefore = repairValues[i];
  }
  configsRepo.update('profile-cas', {
    modelProvider: finalLiveModel.split('/')[0],
    modelId: finalLiveModel.split('/')[1],
  });

  await eventsRepo.createAsync({
    proposalId: 'proposal-cas-original',
    profileId: 'profile-cas',
    changeType: 'prompt',
    preChangeSnapshotJson: '{}',
    monitoringWindowStart: '2026-08-19T00:00:00.000Z',
    monitoringWindowEnd: '2026-08-19T01:00:00.000Z',
  });
  await eventsRepo.updateStatusAsync('proposal-cas-original', {
    guardrailStatus: 'tripped',
    repairProposalIdsJson: JSON.stringify(repairIds),
  });
  const event = await eventsRepo.findByProposalIdAsync('proposal-cas-original');
  return { event: event!, priorModel, appliedModel, repairIds };
}

/** Prepare exact canonical fixture bytes BEFORE the human review, never during restore. */
async function prepareHumanRollback(profileId: string) {
  const root = mkdtempSync(join(tmpdir(), 'automatic-held-manual-rollback-'));
  vi.stubEnv('HOME', root); vi.stubEnv('VITEST', 'false'); vi.stubEnv('NODE_ENV', 'development');
  for (const name of ['RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'RHYTHM_OPENCODE_CONFIG_PATH', 'OPENCODE_CONFIG_DIR', 'MCP_ROLES_DIR', 'RHYTHM_MANAGED_SKILLS_DIR', 'RHYTHM_ORG_INSTRUCTIONS_FILE']) vi.stubEnv(name, '');
  expect(homedir()).toBe(root);
  const writer = await import('../opencode_agent_writer');
  const snapshot = writer.readAgentProfileProjectionSnapshot(profileId);
  const config = configsRepo.getById(profileId)!;
  mkdirSync(dirname(snapshot.path), { recursive: true, mode: 0o700 });
  writeFileSync(snapshot.path, writer.renderAgentProfileContents(config, null, writer.agentProfileRenderInputs(config)), { flag: 'wx', mode: 0o600 });
  human ??= await createOrgProposalApplicationHuman(1, 'admin');
  return snapshot.path;
}
async function currentScalarScenario(id = 'manual-current') {
  const profileId = `profile-${id}`;
  configsRepo.insert({ id: profileId, label: 'Current scalar rollback', icon: 'x', isAgent: true, systemPrompt: 'NEW' });
  const proposal = await proposalsRepo.createAsync({ id, kind: 'refine-config', risk: 'high', status: 'measuring', title: 'Current scalar rollback', ownerUserId: 1,
    targetRef: `agent_config:${profileId}`, changeJson: JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: 'NEW' } }),
    beforeSnapshotJson: JSON.stringify({ agentConfigId: profileId, field: 'system_prompt', priorValue: 'OLD', expectedAppliedValue: 'NEW' }) });
  await eventsRepo.createAsync({ proposalId: id, profileId, changeType: 'prompt', preChangeSnapshotJson: '{}', monitoringWindowStart: '2026-08-19T00:00:00Z', monitoringWindowEnd: '2026-08-19T01:00:00Z' });
  const event = (await eventsRepo.updateStatusAsync(id, { guardrailStatus: 'tripped' }))!;
  const file = await prepareHumanRollback(profileId);
  return { proposal, event, profileId, file };
}

describe('D2.4 runAutoRevertAsync', () => {
  it('CAS override (second pass): an exhausted repair chain is held without guessing current human rollback authority', async () => {
    const { event } = await seedCasProtectedRepairScenario();
    const before = configsRepo.getById('profile-cas');

    const result = await runAutoRevertAsync(event, {});

    expect(result.outcome).toBe('awaiting-human');
    const restored = configsRepo.getById('profile-cas');
    expect(restored).toEqual(before);
  });

  it('CAS override (second pass): a genuine concurrent edit AFTER the repair chain is detected and refused, never overwritten', async () => {
    const { event } = await seedCasProtectedRepairScenario();
    // An operator (or an unrelated automation) edits the SAME field to a
    // value the repair chain never produced — this must NOT be silently
    // clobbered by the revert.
    configsRepo.update('profile-cas', { modelProvider: 'openai', modelId: 'human-edit' });

    const result = await runAutoRevertAsync(event, {});

    expect(result.outcome).toBe('awaiting-human');
    expect(result.conflict?.reason).toBe('human-approval-required');
    const untouched = configsRepo.getById('profile-cas');
    expect(`${untouched?.modelProvider}/${untouched?.modelId}`).toBe('openai/human-edit');
  });


  it('finding #3: held automation never projects; signed manual rollback compensates a blocked projection and requires a fresh signed retry', async () => {
    const { event, proposal, profileId, file } = await currentScalarScenario();
    const before = configsRepo.getById(profileId), bytes = readFileSync(file);
    const held = await runAutoRevertAsync(event, {});
    expect(held.outcome).toBe('awaiting-human'); expect(configsRepo.getById(profileId)).toEqual(before);
    expect(readFileSync(file)).toEqual(bytes);
    const writer = await import('../opencode_agent_writer');
    const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection').mockImplementationOnce(() => ({ status: 'blocked' }));
    const token = await human!.rollbackAuthority(proposal);
    expect(await revertProposal(proposal, { rollbackAuthority: token })).toBe('conflict');
    expect(projection).toHaveBeenCalledTimes(1);
    expect(configsRepo.getById(profileId)?.systemPrompt).toBe('NEW');
    expect((await proposalsRepo.findByIdAsync(proposal.id))?.status).toBe('measuring');
    expect(readFileSync(file)).toEqual(bytes);
    const current = (await proposalsRepo.findByIdAsync(proposal.id))!;
    const revisionBeforeRetry = configsRepo.getById(profileId)!.revision;
    expect(await revertProposal(current, { rollbackAuthority: await human!.rollbackAuthority(current) })).toBe('reverted');
    expect(configsRepo.getById(profileId)?.revision).toBe(revisionBeforeRetry + 1);
    expect(configsRepo.getById(profileId)?.systemPrompt).toBe('OLD');
    expect(readFileSync(file, 'utf8')).toContain('OLD');
  });

  it('all 3 repairs fail: holds legacy restoration and preserves the last repair value and full trail', async () => {
    const { event, lastRepairModel } = await seedExhaustedRepairScenario();
    const before = configsRepo.getById('profile-1');

    const result = await runAutoRevertAsync(event, {});

    expect(result.outcome).toBe('awaiting-human');
    expect(result.event.revertStatus).toBe('revert_failed');

    const restored = configsRepo.getById('profile-1');
    expect(`${restored?.modelProvider}/${restored?.modelId}`).toBe(lastRepairModel);
    expect(restored).toEqual(before);

    const originalProposal = await proposalsRepo.findByIdAsync('proposal-original');
    expect(originalProposal?.status).toBe('applied');

    const persisted = await eventsRepo.findByProposalIdAsync('proposal-original');
    expect(persisted?.revertStatus).toBe('revert_failed');
  });

  it('proposal CAS race after an actual displayed human rollback decision leaves target/file untouched and retains the held alert', async () => {
    const { event, proposal, profileId, file } = await currentScalarScenario('manual-race');
    const before = configsRepo.getById(profileId), bytes = readFileSync(file);
    const held = await runAutoRevertAsync(event, { proposalsRepo, configsRepo, eventsRepo });
    expect(held.outcome).toBe('awaiting-human');
    const authority = await human!.rollbackAuthority(proposal);
    // Real durable competing proposal transition; no mock result or actor shortcut.
    await proposalsRepo.updateStatusAsync(proposal.id, 'active', undefined, proposal.revision);
    expect(await revertProposal(proposal, { rollbackAuthority: authority })).toBe('conflict');
    expect(configsRepo.getById(profileId)).toEqual(before); expect(readFileSync(file)).toEqual(bytes);
    const persisted = await eventsRepo.findByProposalIdAsync(proposal.id);
    expect(persisted?.revertStatus).toBe('revert_failed');
    const alert = JSON.parse(persisted!.alertPayloadJson!);
    expect(alert.revert.outcome).toBe('revert_failed');
    expect(alert.revert.conflict.reason).toBe('human-approval-required');
  });

  it('generates an alert with the full trail: original change, all 3 repair attempts, and the revert outcome', async () => {
    const { event, repairIds } = await seedExhaustedRepairScenario();

    await runAutoRevertAsync(event, {});

    const persisted = await eventsRepo.findByProposalIdAsync('proposal-original');
    expect(persisted?.alertPayloadJson).toBeTruthy();
    const alert = JSON.parse(persisted!.alertPayloadJson!);
    expect(alert.proposalId).toBe('proposal-original');
    expect(alert.profileId).toBe('profile-1');
    // issue-1434 full-trail fingerprints: computable for the original (a
    // legacy snapshot, no expectedAppliedValue — falls back to priorValue as
    // the "change" material) even though these seeded repairs carry no
    // beforeSnapshotJson at all (their own field/valueFingerprint stay absent).
    expect(alert.originalChange).toEqual({
      kind: 'refine-config',
      targetFingerprint: sha256Hex(['target', 'profile-1', 'model'].join('\u0000')),
      changeFingerprint: sha256Hex(['change', 'profile-1', 'model', 'anthropic/claude-haiku'].join('\u0000')),
    });
    for (const [index, proposalId] of repairIds.entries()) {
      expect(alert.repairAttempts[index]).toEqual({
        proposalId,
        status: 'applied',
      });
    }
    expect(alert.revert.outcome).toBe('revert_failed');
    expect(alert.revert.conflict.reason).toBe('human-approval-required');
  });

  it('issue-1434 full-trail fingerprints: alert carries exact SHA-256 target/change fingerprints for the original and a field + value fingerprint for each repair, with no raw values', async () => {
    const { event, priorModel, appliedModel, repairIds } = await seedCasProtectedRepairScenario();

    await runAutoRevertAsync(event, {});

    const persisted = await eventsRepo.findByProposalIdAsync('proposal-cas-original');
    const alert = JSON.parse(persisted!.alertPayloadJson!);

    expect(alert.originalChange).toEqual({
      kind: 'refine-config',
      targetFingerprint: sha256Hex(['target', 'profile-cas', 'model'].join('\u0000')),
      changeFingerprint: sha256Hex(['change', 'profile-cas', 'model', appliedModel].join('\u0000')),
    });

    const repairValues = ['anthropic/claude-sonnet-1', 'anthropic/claude-sonnet-2', 'anthropic/claude-sonnet-3'];
    for (const [index, proposalId] of repairIds.entries()) {
      expect(alert.repairAttempts[index]).toEqual({
        proposalId,
        status: 'applied',
        field: 'model',
        valueFingerprint: sha256Hex(['value', repairValues[index]].join('\u0000')),
      });
    }

    // Never a raw model value in the alert — only fingerprints/plain field names.
    const raw = JSON.stringify(alert);
    expect(raw).not.toContain(priorModel);
    expect(raw).not.toContain(appliedModel);
    for (const value of repairValues) expect(raw).not.toContain(value);
  });

  it('never persists raw secret-shaped text from repair rationale into the alert payload', async () => {
    // A repair's diagnosis rationale is LLM-authored free text — plant a
    // secret-shaped token exactly like the D2.1/D2.3 redaction tests do.
    const { event } = await seedExhaustedRepairScenario({
      repairRationale: (attempt) =>
        attempt === 3
          ? 'Root cause found using Bearer abcdefghijklmnop1234567890 for diagnosis'
          : `Root cause for profile-1, attempt ${attempt}`,
    });

    await runAutoRevertAsync(event, {});

    const raw = db.prepare(`SELECT alert_payload_json FROM agent_org_post_apply_events WHERE proposal_id = ?`).get('proposal-original') as { alert_payload_json: string };
    expect(raw.alert_payload_json).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/-]{12,}/);
    expect(raw.alert_payload_json).not.toContain('Root cause found using');
  });

  it('is a no-op when the event is not currently tripped', async () => {
    const { event } = await seedExhaustedRepairScenario();
    const monitoring = { ...event, guardrailStatus: 'monitoring' as const };

    const result = await runAutoRevertAsync(monitoring, {});

    expect(result.outcome).toBe('not-tripped');
    const originalProposal = await proposalsRepo.findByIdAsync('proposal-original');
    expect(originalProposal?.status).toBe('applied');
  });

  it('sharp edge: restores a secret-shaped priorValue byte-exact — the restoration source (proposal.beforeSnapshotJson) is never redacted', async () => {
    // A profile's system_prompt is realistic free text an operator could
    // paste a credential into. Pin that reverting it round-trips EXACTLY,
    // proving proposal.beforeSnapshotJson (unlike PostApplyEvent's own
    // preChangeSnapshotJson) is never routed through redactSecrets.
    const secretPrompt = 'You are a helper. Use Bearer abcdefghijklmnop1234567890 to authenticate.';
    configsRepo.insert({ id: 'profile-2', label: 'Profile 2', icon: 'x', systemPrompt: 'current prompt' });

    await proposalsRepo.createAsync({
      id: 'proposal-secret',
      kind: 'refine-config',
      risk: 'high',
      status: 'measuring',
      title: 'Swap prompt for profile-2',
      targetRef: 'agent_config:profile-2',
      changeJson: JSON.stringify({ configPatch: { agentConfigId: 'profile-2', field: 'system_prompt', value: 'current prompt' } }),
      beforeSnapshotJson: JSON.stringify({ agentConfigId: 'profile-2', field: 'system_prompt', priorValue: secretPrompt, expectedAppliedValue: 'current prompt' }),
    });
    await eventsRepo.createAsync({
      proposalId: 'proposal-secret',
      profileId: 'profile-2',
      changeType: 'prompt',
      preChangeSnapshotJson: '{}',
      monitoringWindowStart: '2026-08-19T00:00:00.000Z',
      monitoringWindowEnd: '2026-08-19T01:00:00.000Z',
    });
    await eventsRepo.updateStatusAsync('proposal-secret', { guardrailStatus: 'tripped' });
    const event = await eventsRepo.findByProposalIdAsync('proposal-secret');

    const file = await prepareHumanRollback('profile-2');
    const bytes = readFileSync(file);
    const result = await runAutoRevertAsync(event!, {});

    expect(result.outcome).toBe('awaiting-human');
    expect(configsRepo.getById('profile-2')?.systemPrompt).toBe('current prompt');
    expect(readFileSync(file)).toEqual(bytes);
    const proposal = (await proposalsRepo.findByIdAsync('proposal-secret'))!;
    expect(await revertProposal(proposal, { rollbackAuthority: await human!.rollbackAuthority(proposal) })).toBe('reverted');
    const restored = configsRepo.getById('profile-2');
    expect(restored?.systemPrompt).toBe(secretPrompt);
    expect(restored?.systemPrompt).not.toContain('[redacted]');
  });

  it('security fix (#1434): refuses a whole-field revert of allowedSkillsJson even after all 3 repairs are exhausted, and leaves the live config byte-for-byte unchanged', async () => {
    // Regression pin: org_proposal_apply.ts's revertProposal() already
    // refuses a whole-field ConfigFieldSnapshot revert on allowedMcpsJson /
    // allowedSkillsJson / corePermissionsJson (it cannot tell a safe rollback
    // apart from clobbering a LATER operator edit to that same allowlist).
    // This service routes through revertProposal, so the unattended and human
    // paths share this refusal. allowedSkillsJson is a real reachable target:
    // it is both a legal refine-config field and an unsafe whole-field revert.
    const priorSkills = JSON.stringify(['triage']);
    const appliedSkills = JSON.stringify(['triage', 'follow-up']);
    // What the live row holds after 3 repair attempts on top of the
    // original apply — the value that MUST survive this call untouched.
    const liveAfterRepairs = JSON.stringify(['triage', 'follow-up', 'escalate']);

    configsRepo.insert({ id: 'profile-3', label: 'Profile 3', icon: 'x', allowedSkillsJson: appliedSkills });

    await proposalsRepo.createAsync({
      id: 'proposal-scope',
      kind: 'refine-config',
      risk: 'high',
      status: 'applied',
      title: 'Swap allowedSkillsJson for profile-3',
      targetRef: 'agent_config:profile-3',
      changeJson: JSON.stringify({
        configPatch: { agentConfigId: 'profile-3', field: 'allowedSkillsJson', value: appliedSkills },
      }),
      beforeSnapshotJson: JSON.stringify({
        agentConfigId: 'profile-3',
        field: 'allowedSkillsJson',
        priorValue: priorSkills,
      }),
    });

    // Mirrors seedExhaustedRepairScenario: repairs mutate the live config
    // further before all 3 exhaust.
    configsRepo.update('profile-3', { allowedSkillsJson: liveAfterRepairs });

    const repairIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const repair = await proposalsRepo.createAsync({
        id: `repair-scope-${i}`,
        kind: 'refine-config',
        risk: 'high',
        status: 'applied',
        title: `D2.3 auto-repair attempt ${i} for profile-3`,
        rationale: `Root cause for profile-3, attempt ${i}`,
        targetRef: 'agent_config:profile-3',
        changeJson: JSON.stringify({
          configPatch: { agentConfigId: 'profile-3', field: 'allowedSkillsJson', value: liveAfterRepairs },
        }),
      });
      repairIds.push(repair.id);
    }

    await eventsRepo.createAsync({
      proposalId: 'proposal-scope',
      profileId: 'profile-3',
      changeType: 'prompt',
      preChangeSnapshotJson: JSON.stringify({ profileId: 'profile-3', revisionBefore: 1 }),
      monitoringWindowStart: '2026-08-19T00:00:00.000Z',
      monitoringWindowEnd: '2026-08-19T01:00:00.000Z',
    });
    await eventsRepo.updateStatusAsync('proposal-scope', {
      guardrailStatus: 'tripped',
      repairProposalIdsJson: JSON.stringify(repairIds),
    });
    const event = await eventsRepo.findByProposalIdAsync('proposal-scope');

    const result = await runAutoRevertAsync(event!, {});

    expect(result.outcome).toBe('awaiting-human');
    expect(result.event.revertStatus).toBe('revert_failed');
    expect(result.conflict).toBeTruthy();
    expect(result.conflict).toMatchObject({ reason: 'human-approval-required', adapterReason: 'rollback-proposal-not-restorable' });
    expect(JSON.parse((await proposalsRepo.findByIdAsync('proposal-scope'))!.beforeSnapshotJson!)).toEqual({ agentConfigId: 'profile-3', field: 'allowedSkillsJson', priorValue: priorSkills });

    // The actual security property: the live config was NEVER touched — not
    // reverted to priorSkills, and not left partway through a write.
    const untouched = configsRepo.getById('profile-3');
    expect(untouched?.allowedSkillsJson).toBe(liveAfterRepairs);

    // The original proposal must not have been silently marked 'reverted'.
    const originalProposal = await proposalsRepo.findByIdAsync('proposal-scope');
    expect(originalProposal?.status).not.toBe('reverted');

    const persisted = await eventsRepo.findByProposalIdAsync('proposal-scope');
    expect(persisted?.revertStatus).toBe('revert_failed');
    expect(persisted?.alertPayloadJson).toBeTruthy();
  });
});
