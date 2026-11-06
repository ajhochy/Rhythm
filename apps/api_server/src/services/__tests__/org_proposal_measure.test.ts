/**
 * W6-c7 / W6-c8 / W6-c9 / W6-c11 — the body/rerun measures are demoted to
 * diagnostic evidence.
 *
 * The three sites where the measure path today establishes "this worked" —
 * scope hygiene, the LLM body score, and the behavioral re-run — KEEP their
 * deployment transition, their measureReason prose and every safety exit. What
 * they lose is authority over the OUTCOME field: they may write `inconclusive`,
 * never `verified`.
 */

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb, setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { PostApplyEventsRepository } from '../../repositories/post_apply_events_repository';
import { AgentOrgExperimentsRepository } from '../../repositories/agent_org_experiments_repository';
import { CalibrationObservationsRepository } from '../../repositories/calibration_observations_repository';
import { env } from '../../config/env';
import { createScopeDeltaV2Snapshot } from '../scope_mutation_contract';
import { measureProposal } from '../org_proposal_measure';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setDb(db);
});

const repo = () => new AgentOrgProposalsRepository();

/** Walks a non-scope proposal to `measuring` through the real state machine. */
async function seedMeasuring(input: {
  id: string;
  kind: string;
  changeJson: string;
  beforeSnapshotJson?: string;
  diagnosisConfidence?: number;
  diagnosisConfidenceVersion?: string;
}): Promise<void> {
  const r = repo();
  await r.createAsync({
    id: input.id,
    kind: input.kind,
    risk: 'low',
    status: 'proposed',
    title: input.id,
    dedupKey: `dedup-${input.id}`,
    changeJson: input.changeJson,
    beforeSnapshotJson: input.beforeSnapshotJson ?? null,
    diagnosisConfidence: input.diagnosisConfidence ?? null,
    diagnosisConfidenceVersion: input.diagnosisConfidenceVersion ?? null,
  });
  await r.updateStatusAsync(input.id, 'applied');
  await r.updateStatusAsync(input.id, 'measuring');
}

/** A verified scope-delta-v2 pair: prior ['rhythm','dead'] -> applied ['rhythm']. */
function deltaV2Pair(targetId: string) {
  const priorValue = JSON.stringify(['rhythm', 'dead']);
  const changeJson = JSON.stringify({
    agentConfigId: targetId,
    field: 'allowedMcpsJson',
    remove: ['dead'],
  });
  const snapshot = createScopeDeltaV2Snapshot(
    targetId,
    'allowedMcpsJson',
    priorValue,
    ['dead'],
    'prune-scope',
    changeJson,
  );
  return { changeJson, snapshotJson: JSON.stringify(snapshot), applied: snapshot.expectedAppliedValue };
}

async function seedMeasuringScopeRow(id: string, targetId: string) {
  const pair = deltaV2Pair(targetId);
  new AgentConfigsRepository().insert({
    id: targetId,
    label: targetId,
    icon: 'x',
    allowedMcpsJson: pair.applied,
  });
  await repo().createAsync({
    id,
    kind: 'prune-scope',
    risk: 'low',
    status: 'proposed',
    title: id,
    dedupKey: `dedup-${id}`,
    targetRef: targetId,
    changeJson: pair.changeJson,
    beforeSnapshotJson: pair.snapshotJson,
  });
  // Scope kinds cannot reach `measuring` through the generic status updater,
  // so the state is planted the same way production rows arrive there.
  getDb().prepare('UPDATE agent_org_proposals SET status = ? WHERE id = ?').run('measuring', id);
}

const BODY_CHANGE = JSON.stringify({
  skillName: 'research',
  priorBody: 'old body',
  revisedBody: 'new and better body',
});

const RERUN_CHANGE = JSON.stringify({
  configPatch: { agentConfigId: 'cfg-1' },
  sessionIds: ['ses-1'],
  evidence: [{ category: 'retry-loop' }],
});

describe('W6-c7 the LLM body score is diagnostic only', () => {
  it('a clean keep DEPLOYS the proposal but does NOT establish verified improvement', async () => {
    await seedMeasuring({ id: 'p-body', kind: 'refine-skill', changeJson: BODY_CHANGE });
    const proposal = (await repo().findByIdAsync('p-body'))!;

    const outcome = await measureProposal(proposal, {
      scoreSkillBody: async (_purpose, body: string) =>
        ({ score: body === 'old body' ? 3 : 9, reason: 'judge' }) as never,
    });

    expect(outcome).toBe('kept');
    const after = (await repo().findByIdAsync('p-body'))!;
    expect(after.status).toBe('active'); // deployment survives
    expect(after.outcomeStatus).toBe('inconclusive'); // outcome authority is gone
    expect(after.outcomeStatus).not.toBe('verified');
    expect(after.measureReason).toContain('decision=keep'); // prose survives
  });

  it('still fails closed on an unknown score — the safety exits are untouched', async () => {
    await seedMeasuring({
      id: 'p-unknown',
      kind: 'refine-skill',
      changeJson: BODY_CHANGE,
      // The rollback material the revert replays. The skill row is deliberately
      // absent, so nothing touches the managed-skill filesystem.
      beforeSnapshotJson: JSON.stringify({
        skillId: 'sk-absent',
        priorBody: 'old body',
        priorStatus: 'active',
      }),
    });
    const proposal = (await repo().findByIdAsync('p-unknown'))!;

    const outcome = await measureProposal(proposal, {
      scoreSkillBody: async () => ({ score: 0, unknown: true, reason: 'scorer down' }) as never,
    });

    expect(outcome).toBe('awaiting-human');
    const after = (await repo().findByIdAsync('p-unknown'))!;
    expect(after.beforeSnapshotJson).toBe(proposal.beforeSnapshotJson);
    expect(after.changeJson).toBe(proposal.changeJson);
    expect(after.status).toBe('measuring');
    expect(after.measureReason).toContain('[human-rollback-held]');
    // Unknown evidence must remain unknown, not be fabricated as regression.
    expect(after.outcomeStatus).toBe('unproven');
    expect(after.outcomeStatus).not.toBe('verified');
  });
});

describe('W6-c7 scope hygiene is diagnostic only — allowlist shrink cannot verify', () => {
  it('a passing functional guard DEPLOYS but does not verify', async () => {
    await seedMeasuringScopeRow('p-scope', 'cfg-scope');
    const proposal = (await repo().findByIdAsync('p-scope'))!;

    const outcome = await measureProposal(proposal, {
      exercisedTools: async () => new Set<string>(),
    });

    expect(outcome).toBe('kept');
    const after = (await repo().findByIdAsync('p-scope'))!;
    expect(after.status).toBe('active');
    expect(after.measureReason).toContain('functional guard passed');
    expect(after.outcomeStatus).toBe('inconclusive');
    expect(after.outcomeStatus).not.toBe('verified');
  });

  it('a FAILING functional guard still reverts — the safety-critical half is untouched', async () => {
    await seedMeasuringScopeRow('p-scope-bad', 'cfg-scope-bad');
    const proposal = (await repo().findByIdAsync('p-scope-bad'))!;

    const outcome = await measureProposal(proposal, {
      exercisedTools: async () => new Set<string>(['dead']),
    });

    expect(outcome).toBe('awaiting-human');
    const after = (await repo().findByIdAsync('p-scope-bad'))!;
    expect(after.status).toBe('measuring');
    expect(after.beforeSnapshotJson).toBe(proposal.beforeSnapshotJson);
    expect(new AgentConfigsRepository().getById('cfg-scope-bad')?.allowedMcpsJson).toBe(JSON.stringify(['rhythm']));
    expect(after.outcomeStatus).toBe('regressed'); // Real diagnostic evidence must survive the held restore.
    expect(after.outcomeStatus).not.toBe('unproven');
  });
});

describe('W6-c7 the behavioral re-run is diagnostic only', () => {
  it.each(['monitoring', 'tripped'] as const)(
    'D2.5: lifecycle-owned %s proposal skips legacy measurement without mutation',
    async (guardrailStatus) => {
      // Regression caught: legacy measurement races the lifecycle owner and
      // keeps/reverts a proposal while monitoring or repair is still pending.
      const id = `p-lifecycle-${guardrailStatus}`;
      await seedMeasuring({ id, kind: 'refine-config', changeJson: RERUN_CHANGE });
      const configsRepo = new AgentConfigsRepository();
      configsRepo.insert({ id: 'cfg-1', label: 'cfg-1', icon: 'x', systemPrompt: 'unchanged' });
      const eventsRepo = new PostApplyEventsRepository();
      await eventsRepo.createAsync({
        proposalId: id,
        profileId: 'cfg-1',
        changeType: 'prompt',
        preChangeSnapshotJson: '{}',
        monitoringWindowStart: '2026-08-19T00:00:00.000Z',
        monitoringWindowEnd: '2026-08-19T01:00:00.000Z',
      });
      if (guardrailStatus === 'tripped') {
        await eventsRepo.updateStatusAsync(id, { guardrailStatus });
      }
      const rerunScenario = vi.fn();
      const proposalsRepo = repo();
      const updateStatus = vi.spyOn(proposalsRepo, 'updateStatusAsync');
      const proposal = (await proposalsRepo.findByIdAsync(id))!;

      expect(await measureProposal(proposal, { rerunScenario, configsRepo, proposalsRepo })).toBe('skipped');
      expect(rerunScenario).not.toHaveBeenCalled();
      expect(updateStatus).not.toHaveBeenCalled();
      expect(await proposalsRepo.findByIdAsync(id)).toEqual(proposal);
      expect(configsRepo.getById('cfg-1')?.systemPrompt).toBe('unchanged');
    },
  );

  it('a clean re-run DEPLOYS but does not verify', async () => {
    await seedMeasuring({ id: 'p-rerun', kind: 'refine-config', changeJson: RERUN_CHANGE });
    const proposal = (await repo().findByIdAsync('p-rerun'))!;

    const outcome = await measureProposal(proposal, {
      rerunScenario: async () => ({ status: 'completed', reason: 'no signature' }),
    });

    expect(outcome).toBe('kept');
    const after = (await repo().findByIdAsync('p-rerun'))!;
    expect(after.status).toBe('active');
    expect(after.outcomeStatus).toBe('inconclusive');
  });

  it('a reproduced failure reverts AND records regressed, not the unproven default', async () => {
    await seedMeasuring({
      id: 'p-rerun-bad',
      kind: 'refine-config',
      changeJson: RERUN_CHANGE,
      beforeSnapshotJson: JSON.stringify({
        agentConfigId: 'cfg-1',
        field: 'model',
        priorValue: 'old-model',
      }),
    });
    new AgentConfigsRepository().insert({ id: 'cfg-1', label: 'cfg-1', icon: 'x' });
    const proposal = (await repo().findByIdAsync('p-rerun-bad'))!;

    const outcome = await measureProposal(proposal, {
      rerunScenario: async () => ({ status: 'failed', reason: 'the original failure reproduced' }),
    });

    expect(outcome).toBe('awaiting-human');
    const after = (await repo().findByIdAsync('p-rerun-bad'))!;
    expect(after.beforeSnapshotJson).toBe(proposal.beforeSnapshotJson);
    expect(new AgentConfigsRepository().getById('cfg-1')?.modelProvider).toBeNull();
    expect(new AgentConfigsRepository().getById('cfg-1')?.modelId).toBeNull();
    expect(after.status).toBe('measuring');
    expect(after.measureReason).toContain('[human-rollback-held]');
    expect(after.outcomeStatus).toBe('regressed'); // Real diagnostic evidence must survive the held restore.
  });

  it(
    'C4-7 (causal-runtime-v2): a post-deployment re-run failure still reverts (deployment safety), ' +
      'but never downgrades a causal outcome_status=verified already set by the experiment runtime',
    async () => {
      // docs/ai/contracts/issue-causal-runtime-v2.json phase C4, requirement 7:
      // "Post-deployment measurement is monitoring, not the source of the
      // original causal verdict." This is the SAME exact-inverse/CAS revert
      // path as the sibling 'reproduced failure reverts' test above — the
      // only difference is the proposal's outcome_status was ALREADY
      // verified (by org_proposal_experiment_service's controlled
      // experiment) before this later, unrelated diagnostic re-run ran.
      await seedMeasuring({
        id: 'p-rerun-verified',
        kind: 'refine-config',
        changeJson: RERUN_CHANGE,
        beforeSnapshotJson: JSON.stringify({
          agentConfigId: 'cfg-1',
          field: 'model',
          priorValue: 'old-model',
        }),
        diagnosisConfidence: 0.8,
        diagnosisConfidenceVersion: 'diagnosis-confidence-v1',
      });
      new AgentConfigsRepository().insert({ id: 'cfg-1', label: 'cfg-1', icon: 'x' });
      const before = (await repo().findByIdAsync('p-rerun-verified'))!;
      const verified = await repo().setOutcomeStatusAtRevisionAsync({
        proposalId: before.id,
        expectedRevision: before.revision,
        outcomeStatus: 'verified',
      });
      expect(verified?.outcomeStatus).toBe('verified');
      const originalCalibrationEnabled = env.calibrationEnabled;
      env.calibrationEnabled = true;
      const experimentRepo = new AgentOrgExperimentsRepository();
      const regressionExperiment = await experimentRepo.declareAsync({
        proposalId: verified!.id,
        adapter: 'single-replay',
        evidenceBundleJson: JSON.stringify({
          version: 'proposal-evidence-v2', sourceEvidence: { sessionIds: ['ses-1'], eventIds: [] },
          counterEvidenceSearch: { query: 'q', searchedAt: '2026-08-20T00:00:00.000Z', contradictingCount: 0, method: 'same-profile-ledger-scan', coverage: 1 },
          target: { ref: 'agent_config:cfg-1', hash: 'sha256:abc' }, expectedOutcome: 'better',
          primaryMetric: { name: 'objective-success-rate', direction: 'increase' }, guardrails: ['terminal-error-rate'],
          experimentAdapter: 'single-replay', rollbackRule: 'restore', generatorVersion: 'gen-regression',
          confidenceCalibrationVersion: 'confidence-v1', initialConfidence: 0.8,
          detectorVersion: 'det-regression', treatmentVersion: 'system-prompt-v1', metricVersion: 'metric-regression',
        }),
        baselineSpecJson: '{}', candidateSpecJson: '{}', assignmentKey: 'regression',
        stoppingRule: { minSamplesPerCohort: 1, minEffect: 0.1 }, maxExposure: 2,
      });
      await experimentRepo.recordDecisionAsync(regressionExperiment.id, 'promote', 'candidate verified before deployment');

      const outcome = await measureProposal(verified!, {
        rerunScenario: async () => ({ status: 'failed', reason: 'a later regression reproduced' }),
      });

      // The revert/deployment-safety half is untouched: a reproduced
      // failure still reverts, exactly as it would for any other proposal.
      expect(outcome).toBe('awaiting-human');
      const after = (await repo().findByIdAsync('p-rerun-verified'))!;
      expect(after.beforeSnapshotJson).toBe(verified!.beforeSnapshotJson);
      expect(new AgentConfigsRepository().getById('cfg-1')?.modelProvider).toBeNull();
    expect(new AgentConfigsRepository().getById('cfg-1')?.modelId).toBeNull();
      expect(after.status).toBe('measuring');
    expect(after.measureReason).toContain('[human-rollback-held]');
      // The causal verdict is a SEPARATE axis this diagnostic pass has no
      // authority over — it is never silently downgraded.
      expect(after.outcomeStatus).toBe('verified');
      const observations = await new CalibrationObservationsRepository().listAllForLocalAdminAsync();
      expect(observations).toHaveLength(1);
      expect(observations[0]).toMatchObject({
        sourceEventId: `post-deploy-regression:${regressionExperiment.id}`,
        observationType: 'post-deploy-regression',
        postDeployRegression: 1,
        experimentDecision: null,
      });
      const { recordPostDeployRegressionObservationAsync } = await import('../calibration_observation_service');
      await recordPostDeployRegressionObservationAsync(verified!.id);
      expect(await new CalibrationObservationsRepository().listAllForLocalAdminAsync()).toHaveLength(1);
      env.calibrationEnabled = originalCalibrationEnabled;
    },
  );

  it('an infra error still SKIPS and leaves the row measuring for a later pass', async () => {
    await seedMeasuring({ id: 'p-infra', kind: 'refine-config', changeJson: RERUN_CHANGE });
    const proposal = (await repo().findByIdAsync('p-infra'))!;

    const outcome = await measureProposal(proposal, {
      rerunScenario: async () => ({ status: 'infra-error', reason: 'engine down' }),
    });

    expect(outcome).toBe('skipped');
    const after = (await repo().findByIdAsync('p-infra'))!;
    expect(after.status).toBe('measuring');
    expect(after.outcomeStatus).toBe('unproven');
  });

  it('a durably unresolvable payload still reaches reconciliation-required', async () => {
    await seedMeasuring({
      id: 'p-unresolvable',
      kind: 'refine-config',
      changeJson: JSON.stringify({ sessionIds: [] }),
    });
    const proposal = (await repo().findByIdAsync('p-unresolvable'))!;

    const outcome = await measureProposal(proposal, {});

    expect(outcome).toBe('reconciliation-required');
    expect((await repo().findByIdAsync('p-unresolvable'))!.status).toBe('reconciliation-required');
  });
});

describe('W6-c8 / W6-c9 deployment state and outcome state are distinct', () => {
  it('a proposal is simultaneously status=active and outcome_status=inconclusive', async () => {
    await seedMeasuring({ id: 'p-both', kind: 'refine-skill', changeJson: BODY_CHANGE });
    const proposal = (await repo().findByIdAsync('p-both'))!;
    await measureProposal(proposal, {
      scoreSkillBody: async (_p, body: string) =>
        ({ score: body === 'old body' ? 1 : 2, reason: 'judge' }) as never,
    });

    const after = (await repo().findByIdAsync('p-both'))!;
    expect([after.status, after.outcomeStatus]).toEqual(['active', 'inconclusive']);
  });

  it('the proposal STATUS machine is not extended — `inconclusive` is not a status', async () => {
    await seedMeasuring({ id: 'p-machine', kind: 'refine-skill', changeJson: BODY_CHANGE });
    await expect(repo().updateStatusAsync('p-machine', 'inconclusive')).rejects.toThrow(
      /Illegal agent_org_proposals status transition/,
    );
  });

  it('defaults to unproven — nothing is verified merely by existing', async () => {
    await seedMeasuring({ id: 'p-fresh', kind: 'refine-skill', changeJson: BODY_CHANGE });
    expect((await repo().findByIdAsync('p-fresh'))!.outcomeStatus).toBe('unproven');
  });

  it('reconciliation-required stays terminal for every automatic path', async () => {
    await seedMeasuring({ id: 'p-term', kind: 'refine-skill', changeJson: '{"bad":true}' });
    const proposal = (await repo().findByIdAsync('p-term'))!;
    expect(await measureProposal(proposal, {})).toBe('reconciliation-required');
    await expect(repo().updateStatusAsync('p-term', 'active')).rejects.toThrow(
      /Illegal agent_org_proposals status transition/,
    );
  });
});

describe('W6-c11 the outcome write is a revision-fenced CAS, not a raw UPDATE', () => {
  it('advances the revision exactly once', async () => {
    await seedMeasuring({ id: 'p-rev', kind: 'refine-skill', changeJson: BODY_CHANGE });
    const before = (await repo().findByIdAsync('p-rev'))!;

    await repo().setOutcomeStatusAtRevisionAsync({
      proposalId: 'p-rev',
      expectedRevision: before.revision,
      outcomeStatus: 'inconclusive',
    });

    const after = (await repo().findByIdAsync('p-rev'))!;
    expect(after.revision).toBe(before.revision + 1);
    expect(after.outcomeStatus).toBe('inconclusive');
    expect(after.status).toBe(before.status); // deployment untouched
  });

  it('refuses a write held against a revision it never read', async () => {
    await seedMeasuring({ id: 'p-stale', kind: 'refine-skill', changeJson: BODY_CHANGE });
    const stale = (await repo().findByIdAsync('p-stale'))!;
    await repo().setOutcomeStatusAtRevisionAsync({
      proposalId: 'p-stale',
      expectedRevision: stale.revision,
      outcomeStatus: 'inconclusive',
    });

    const refused = await repo().setOutcomeStatusAtRevisionAsync({
      proposalId: 'p-stale',
      expectedRevision: stale.revision, // now stale
      outcomeStatus: 'verified',
    });
    expect(refused).toBeNull();
    expect((await repo().findByIdAsync('p-stale'))!.outcomeStatus).toBe('inconclusive');
  });

  it('refuses an outcome value outside the closed set', async () => {
    await seedMeasuring({ id: 'p-junk', kind: 'refine-skill', changeJson: BODY_CHANGE });
    const current = (await repo().findByIdAsync('p-junk'))!;
    await expect(
      repo().setOutcomeStatusAtRevisionAsync({
        proposalId: 'p-junk',
        expectedRevision: current.revision,
        outcomeStatus: 'awesome' as never,
      }),
    ).rejects.toThrow(/outcome_status/);
  });
});
