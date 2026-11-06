import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb, setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import * as projectionService from '../services/agent_profile_projection_service';
import { createW1SignedScopeFixture, prepareW1RollbackFile, refuseW1RollbackReview, rejectW1SignedApply } from './helpers/w1_signed_scope_fixture';

// Inert engine transport only; real signatures, SQLite, rendering and file CAS.
vi.mock('../services/opencode_engine', () => ({ opencodeClient: {
  isReady: false, reloadConfig: vi.fn(async () => true),
} }));
let signed: Awaited<ReturnType<typeof createW1SignedScopeFixture>>;
let previousDb: Database.Database | null;


function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

async function activateProposal(input: {
  kind: string;
  changeJson: string;
  beforeSnapshotJson: string;
}) {
  const proposals = new AgentOrgProposalsRepository();
  const created = await proposals.createAsync({
    kind: input.kind, ownerUserId: 1,
    risk: 'high',
    title: `W1 corrective 5 ${input.kind}`,
    changeJson: input.changeJson,
    beforeSnapshotJson: input.beforeSnapshotJson,
    dedupKey: `w1-c5:${input.kind}:${crypto.randomUUID()}`,
  });
  // Fixture only: place the row in the durable post-apply state directly. The
  // generic status API refuses ANY scope arrival at `applied` (package C), so
  // this raw write stands in for a pair the atomic primitive already
  // committed; these tests exercise the revert/measure side of the lifecycle.
  getDb().prepare(`UPDATE agent_org_proposals SET status = 'applied' WHERE id = ?`).run(created.id);
  await proposals.updateStatusAsync(created.id, 'measuring');
  return (await proposals.updateStatusAsync(created.id, 'active'))!;
}

beforeEach(async () => {
  previousDb = setDb(makeDb());
  getDb().prepare('INSERT INTO users(id,name,email) VALUES(1,?,?)').run('Synthetic W1 human', 'w1-human@fixture.invalid');
  signed = await createW1SignedScopeFixture();
  vi.restoreAllMocks();
  const service = await import('../services/org_proposal_apply_service');
  service.resetProposalPluginsForTests();
  const wiring = await import('../services/org_proposal_appliers_wiring');
  wiring.registerAllProposalAppliers();
});

afterEach(() => {
  vi.restoreAllMocks(); signed?.restore();
  const owned = getDb(); setDb(previousDb); owned.close();
});

describe('issue-W1-corrective-5-c1: one strict raw JSON boundary', () => {
  it('accepts ordinary standard JSON and reserved member names without unsafe assignment', async () => {
    // Regression caught: a hand-written parser rejects legal JSON or mutates
    // Object.prototype while decoding security-sensitive bytes.
    const strict = await import('../services/strict_json');
    const parsed = strict.parseStrictJson(
      '{"ordinary":[true,false,null,-1.25e+2,"text"],"__proto__":{"safe":1},"constructor":2}',
      'probe',
    ) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['ordinary', '__proto__', 'constructor']);
    expect(Object.prototype).not.toHaveProperty('safe');
  });

  it.each([
    ['same-level', '{"a":1,"a":2}'],
    ['escape-equivalent', '{"a":1,"\\u0061":2}'],
    ['nested-object', '{"outer":{"x":1,"x":2}}'],
    ['object-in-array', '[{"x":1,"\\u0078":2}]'],
  ])('rejects duplicate decoded member names: %s', async (_label, raw) => {
    // Regression caught: JSON.parse silently selected the final privileged
    // member and discarded the earlier exact bytes.
    const strict = await import('../services/strict_json');
    expect(() => strict.parseStrictJson(raw, 'probe')).toThrow(/duplicate/i);
  });

  it.each(['{', '[1,]', '{"a":01}', '{"a":"\\x20"}', 'true false']) (
    'rejects malformed or non-standard JSON: %s',
    async (raw) => {
      const strict = await import('../services/strict_json');
      expect(() => strict.parseStrictJson(raw, 'probe')).toThrow(/JSON/i);
    },
  );

  it('rejects duplicate keys in change_json and prior scope bytes before semantic preparation', async () => {
    const scope = await import('../services/scope_mutation_contract');
    expect(() => scope.prepareScopeMutation(
      'broaden-scope',
      '{"agentConfigId":"cfg","field":"allowedSkillsJson","add":["shadow"],"add":["visible"]}',
      '["base"]',
    )).toThrow(/duplicate/i);
    expect(() => scope.prepareScopeMutation(
      'prune-scope',
      '{"agentConfigId":"cfg","field":"allowedSkillsJson","remove":["dup"]}',
      '{"dup":["read"],"\\u0064up":["write"]}',
    )).toThrow(/duplicate/i);
  });

  it('rejects duplicate prior bytes through the legacy scope-list helper boundary', async () => {
    const { computeScopeList } = await import('../services/org_proposal_apply');
    expect(() => computeScopeList('{"server":["read"],"\\u0073erver":["write"]}', {
      add: ['other'],
    })).toThrow(/duplicate/i);
  });

  it('classifies duplicate change_json as high and human preparation refuses it before claim or target mutation', async () => {
    const { classifyProposalRisk } = await import('../services/org_risk_classifier');
    const service = await import('../services/org_proposal_apply_service');
    const configs = new AgentConfigsRepository();
    const config = configs.insert({ isAgent: true, systemPrompt: 'Safely verify exact scope changes.',
      label: 'C5 duplicate human boundary',
      icon: 'shield',
      allowedSkillsJson: '["base"]',
    });
    const changeJson =
      `{"agentConfigId":"${config.id}","field":"allowedSkillsJson",` +
      '"add":["shadow"],"add":["visible"]}';
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      kind: 'broaden-scope',
      risk: 'high',
      title: 'C5 duplicate human boundary',
      changeJson,
      dedupKey: `w1-c5:duplicate-human:${crypto.randomUUID()}`,
    });
    const claim = vi.spyOn(AgentOrgProposalsRepository.prototype, 'claimAppliedWithSnapshotAsync');
    const scopeClaim = vi.spyOn(AgentOrgProposalsRepository.prototype, 'claimScopeApprovedWithSnapshotAsync');

    expect(classifyProposalRisk({ kind: 'refine-recipe', changeJson })).toBe('high');
    await rejectW1SignedApply(proposal, signed.human, /duplicate/i);
    expect(claim).not.toHaveBeenCalled();
    expect(scopeClaim).not.toHaveBeenCalled();
    expect(configs.getById(config.id)?.allowedSkillsJson).toBe('["base"]');
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({
      status: 'proposed',
      beforeSnapshotJson: null,
      decidedByUserId: null,
    });
  });

  it('rejects duplicate raw before_snapshot_json before target, projection, or status changes', async () => {
    const apply = await import('../services/org_proposal_apply');
    const writer = await import('../services/opencode_agent_writer');
    const configs = new AgentConfigsRepository();
    const prior = '["base"]';
    const applied = '["base","grant"]';
    const config = configs.insert({ isAgent: true, systemPrompt: 'Safely verify exact scope changes.',
      label: 'C5 duplicate snapshot boundary',
      icon: 'shield',
      allowedSkillsJson: applied,
    });
    const changeJson = JSON.stringify({
      agentConfigId: config.id,
      field: 'allowedSkillsJson',
      add: ['grant'],
    });
    const snapshot = apply.createScopeStateV2Snapshot(
      config.id,
      'allowedSkillsJson',
      prior,
      applied,
      changeJson,
      'broaden-scope',
    );
    const duplicateSnapshot = JSON.stringify(snapshot).replace(
      '"version":"scope-state-v2"',
      '"version":"shadow","version":"scope-state-v2"',
    );
    const active = await activateProposal({
      kind: 'broaden-scope',
      changeJson,
      beforeSnapshotJson: duplicateSnapshot,
    });
    const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection');

    await refuseW1RollbackReview(active, signed.home, /^rollback-unverifiable-json$/);
    expect(configs.getById(config.id)?.allowedSkillsJson).toBe(applied);
    expect(await new AgentOrgProposalsRepository().findByIdAsync(active.id)).toMatchObject({
      status: 'active',
      changeJson,
      beforeSnapshotJson: duplicateSnapshot,
    });
    expect(projection).not.toHaveBeenCalled();
  });
});

describe('issue-W1-corrective-5-c2: exact scope semantics', () => {
  it.each(['allowedMcpsJson', 'allowedSkillsJson'] as const)(
    'treats null %s as unrestricted and rejects add/remove rather than narrowing it',
    async (field) => {
      // Regression caught: null was normalized to [] and an add narrowed an
      // unrestricted profile to a single grant.
      const { prepareScopeMutation } = await import('../services/scope_mutation_contract');
      expect(() => prepareScopeMutation(
        'broaden-scope',
        JSON.stringify({ agentConfigId: 'cfg', field, add: ['only'] }),
        null,
      )).toThrow(/unrestricted/i);
      expect(() => prepareScopeMutation(
        'prune-scope',
        JSON.stringify({ agentConfigId: 'cfg', field, remove: ['only'] }),
        null,
      )).toThrow(/unrestricted/i);
    },
  );

  it.each(['refine-recipe', '', null, 42])(
    'rejects unsupported runtime proposal kind %s',
    async (kind) => {
      const scope = await import('../services/scope_mutation_contract');
      expect(() => (scope.parseScopeMutation as any)(
        kind,
        '{"scopePatch":{"agentConfigId":"cfg","field":"allowedSkillsJson","add":["b"]}}',
      )).toThrow(/kind/i);
    },
  );

  it('enforces state and delta constructor kind families at runtime', async () => {
    // Regression caught: TypeScript-only parameter types allowed invalid
    // rollback records to be signed and persisted by untyped callers.
    const scope = await import('../services/scope_mutation_contract');
    expect(() => (scope.createScopeStateV2Snapshot as any)(
      'cfg',
      'allowedSkillsJson',
      '["a"]',
      '["a","b"]',
      '{"scopePatch":{"agentConfigId":"cfg","field":"allowedSkillsJson","add":["b"]}}',
      'refine-recipe',
    )).toThrow(/kind/i);
    expect(() => (scope.createScopeDeltaV2Snapshot as any)(
      'cfg',
      'allowedSkillsJson',
      '["a","b"]',
      ['a'],
      'refine-scope',
      '{"scopePatch":{"agentConfigId":"cfg","field":"allowedSkillsJson","remove":["a"]}}',
    )).toThrow(/kind/i);
  });

  it.each([
    {
      label: 'nested sibling operation',
      change: {
        source: 'diagnosis',
        scopePatch: { agentConfigId: 'cfg', field: 'allowedSkillsJson', add: ['b'] },
        shadow: { agentConfigId: 'cfg', field: 'allowedSkillsJson', remove: ['a'] },
      },
    },
    {
      label: 'root scope alias',
      change: {
        scopePatch: { agentConfigId: 'cfg', field: 'allowedSkillsJson', add: ['b'] },
        removeSkills: ['a'],
      },
    },
    {
      label: 'nested canonical field alias',
      change: {
        scopePatch: { agentConfigId: 'cfg', field: 'allowedSkillsJson', add: ['b'] },
        metadata: { allowedMcpsJson: ['shadow'] },
      },
    },
  ])('rejects refine-scope $label outside the selected canonical scopePatch', async ({ change }) => {
    // Regression caught: validation selected scopePatch but ignored a second
    // scope-bearing instruction elsewhere in the same signed payload.
    const { prepareScopeMutation } = await import('../services/scope_mutation_contract');
    expect(() => prepareScopeMutation('refine-scope', JSON.stringify(change), '["a"]'))
      .toThrow(/scope|smuggl|outside/i);
  });

  it('preserves valid non-null array, tools-map, and core-permission mutations', async () => {
    const { prepareScopeMutation } = await import('../services/scope_mutation_contract');
    expect(prepareScopeMutation(
      'refine-scope',
      '{"scopePatch":{"agentConfigId":"cfg","field":"allowedSkillsJson","add":["c"],"remove":["a"]}}',
      '["a","b"]',
    ).expectedAppliedValue).toBe('["b","c"]');
    expect(prepareScopeMutation(
      'refine-scope',
      '{"scopePatch":{"agentConfigId":"cfg","field":"allowedMcpsJson","add":["next"],"remove":["old"]}}',
      '{"old":["read"],"kept":null}',
    ).expectedAppliedValue).toBe('{"kept":null,"next":[]}');
    expect(prepareScopeMutation(
      'refine-scope',
      '{"scopePatch":{"agentConfigId":"cfg","field":"corePermissionsJson","set":{"read":"allow"},"unset":["edit"]}}',
      '{"read":"ask","edit":"allow"}',
    ).expectedAppliedValue).toBe('{"read":"allow"}');
  });
});

describe('issue-W1-corrective-5-c3: shared recursive scope-bearing detector', () => {
  it.each([
    { label: 'scopePatch null', value: { wrapper: { scopePatch: null } } },
    { label: 'scopePatch empty', value: { scopePatch: {} } },
    { label: 'canonical field key', value: { wrapper: { allowedSkillsJson: [] } } },
    { label: 'split field operation', value: { field: 'allowedMcpsJson', operation: { value: [] } } },
    { label: 'scope alias', value: { wrapper: { removeAllowedSkills: ['x'] } } },
    { label: 'agent config operation', value: { agentConfigId: 'cfg', operation: { add: ['x'] } } },
    { label: 'nested agent config patch', value: { agentConfigId: 'cfg', patch: { add: ['x'] } } },
    {
      label: 'nested typed target changes',
      value: { target: { type: 'agent_config', id: 'cfg' }, changes: { remove: ['x'] } },
    },
  ])('detects $label regardless of nesting or malformed shape', async ({ value }) => {
    const { containsScopeBearingPayload } = await import('../services/scope_mutation_contract');
    expect(containsScopeBearingPayload(value)).toBe(true);
  });

  it.each([
    { revisedBody: 'Set the table, unset a reminder, add context, and remove repetition.' },
    { recipePatch: { add: 'salt' } },
    { recipePatch: { set: 'the table', unset: 'the alarm', remove: 'noise' } },
  ])('keeps unrelated prose and recipe operations non-scope-bearing', async (value) => {
    const { containsScopeBearingPayload } = await import('../services/scope_mutation_contract');
    const { classifyProposalRisk } = await import('../services/org_risk_classifier');
    expect(containsScopeBearingPayload(value)).toBe(false);
    expect(classifyProposalRisk({ kind: 'refine-recipe', changeJson: JSON.stringify(value) })).toBe('low');
  });

  it.each([
    { wrapper: { scopePatch: null } },
    { scopePatch: {} },
    { wrapper: { allowedSkillsJson: [] } },
    { field: 'corePermissionsJson', operation: { set: { read: 'allow' } } },
    { agentConfigId: 'cfg', operation: { add: ['x'] } },
  ])('classifies every scope-bearing shape high under a low-risk kind', async (change) => {
    const { classifyProposalRisk } = await import('../services/org_risk_classifier');
    expect(classifyProposalRisk({ kind: 'refine-recipe', changeJson: JSON.stringify(change) }))
      .toBe('high');
  });

  it('independently refuses unattended scope-bearing payloads without lifecycle effects', async () => {
    // Regression caught: a stale stored low risk plus nested empty scopePatch
    // advanced proposed -> measuring with a null actor.
    const { applyProposal } = await import('../services/org_proposal_apply');
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      kind: 'refine-recipe',
      risk: 'low',
      title: 'C5 unattended nested scope',
      changeJson: '{"wrapper":{"scopePatch":{}}}',
      dedupKey: `w1-c5:unattended:${crypto.randomUUID()}`,
    });

    expect(await applyProposal(proposal, { proposalsRepo: proposals }))
      .toMatchObject({ status: 'refused-high-risk' });
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({
      status: 'proposed',
      beforeSnapshotJson: null,
      decidedByUserId: null,
    });
  });

  it.each(['null', '42', '{}', '{"agentConfigId":"cfg","field":"allowedSkillsJson","priorValue":"[]"}'])(
    'refuses mislabeled scope-bearing revert with invalid snapshot %s before every side effect',
    async (beforeSnapshotJson) => {
      // Regression caught: kind-only scope detection let refine-recipe rows
      // with invalid snapshots transition to reverted.
      const apply = await import('../services/org_proposal_apply');
      const writer = await import('../services/opencode_agent_writer');
      const changeJson = '{"wrapper":{"scopePatch":{}}}';
      const active = await activateProposal({
        kind: 'refine-recipe',
        changeJson,
        beforeSnapshotJson,
      });
      const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection');

      await refuseW1RollbackReview(active, signed.home, /^rollback-unverifiable-body-receipt$/);
      expect(await new AgentOrgProposalsRepository().findByIdAsync(active.id)).toMatchObject({
        status: 'active',
        changeJson,
        beforeSnapshotJson,
      });
      expect(projection).not.toHaveBeenCalled();
    },
  );
});

type ScopeFixture = Awaited<ReturnType<typeof makeScopeFixture>>;

async function makeScopeFixture(
  version: 'scope-state-v2' | 'scope-delta-v2',
  sourceStatus: 'active' | 'measuring' = 'active',
) {
  const apply = await import('../services/org_proposal_apply');
  const configs = new AgentConfigsRepository();
  const proposals = new AgentOrgProposalsRepository();
  const prior = version === 'scope-state-v2' ? '["base"]' : '["remove","keep"]';
  const applied = version === 'scope-state-v2' ? '["base","grant"]' : '["keep"]';
  const config = configs.insert({ isAgent: true, systemPrompt: 'Safely verify exact scope changes.',
    label: `C5 atomic ${version} ${crypto.randomUUID()}`,
    icon: 'shield',
    allowedSkillsJson: applied,
  });
  const changeJson = JSON.stringify({
    agentConfigId: config.id,
    field: 'allowedSkillsJson',
    ...(version === 'scope-state-v2' ? { add: ['grant'] } : { remove: ['remove'] }),
  });
  const snapshot = version === 'scope-state-v2'
    ? apply.createScopeStateV2Snapshot(
        config.id,
        'allowedSkillsJson',
        prior,
        applied,
        changeJson,
        'broaden-scope',
      )
    : apply.createScopeDeltaV2Snapshot(
        config.id,
        'allowedSkillsJson',
        prior,
        ['remove'],
        'prune-scope',
        changeJson,
      );
  const created = await proposals.createAsync({
    ownerUserId: 1, targetRef: `agent_config:${config.id}`,
    kind: version === 'scope-state-v2' ? 'broaden-scope' : 'prune-scope',
    risk: 'high',
    title: `C5 atomic ${version}`,
    changeJson,
    beforeSnapshotJson: JSON.stringify(snapshot),
    baselineScore: 1,
    postScore: 2,
    measureReason: 'original',
    dedupKey: `w1-c5:atomic:${crypto.randomUUID()}`,
  });
  // Fixture only: place the row in the durable post-apply state directly. The
  // generic status API refuses ANY scope arrival at `applied` (package C), so
  // this raw write stands in for a pair the atomic primitive already
  // committed; these tests exercise the revert/measure side of the lifecycle.
  getDb().prepare(`UPDATE agent_org_proposals SET status = 'applied' WHERE id = ?`).run(created.id);
  const measuring = await proposals.updateStatusAsync(created.id, 'measuring');
  const proposal = sourceStatus === 'active'
    ? await proposals.updateStatusAsync(created.id, 'active')
    : measuring;
  const file = await prepareW1RollbackFile(proposal!, signed.home);
  if (!file) throw new Error('Canonical scope fixture file missing');
  const originalFile = readFileSync(file, 'utf8');
  const writer = await import('../services/opencode_agent_writer');
  const restored = { ...configs.getById(config.id)!, allowedSkillsJson: prior };
  const expectedFile = writer.renderAgentProfileContents(restored, originalFile, writer.agentProfileRenderInputs(restored));
  const rollbackAuthority = await signed.human.rollbackAuthority(proposal!);
  return { apply, configs, proposals, config, prior, applied, changeJson, snapshot,
    proposal: proposal!, file, originalFile, expectedFile, rollbackAuthority };
}

async function durablePair(fixture: ScopeFixture) {
  return {
    target: new AgentConfigsRepository().getById(fixture.config.id)?.allowedSkillsJson,
    proposal: await new AgentOrgProposalsRepository().findByIdAsync(fixture.proposal.id),
  };
}

describe('issue-W1-corrective-5-c5: atomic scope target and proposal lifecycle', () => {
  it('rolls back the target when a DB trigger aborts the proposal transition before commit', async () => {
    const fixture = await makeScopeFixture('scope-state-v2');
    getDb().prepare(`CREATE TRIGGER c5_fail_reverted BEFORE UPDATE ON agent_org_proposals
      WHEN NEW.status = 'reverted' BEGIN SELECT RAISE(ABORT, 'c5 forced status failure'); END;`).run();
    const writer = await import('../services/opencode_agent_writer');
    const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection');
    // Unreviewed score/reason edits are unsupported; this refusal does not
    // consume the separately signed exact restoration.
    expect(await fixture.apply.revertProposal(fixture.proposal,
      { rollbackAuthority: fixture.rollbackAuthority },
      { baselineScore: 10, postScore: 20, measureReason: 'should rollback' },
    )).toBe('unsupported-rollback-adapter');
    expect(await fixture.apply.revertProposal(fixture.proposal,
      { rollbackAuthority: fixture.rollbackAuthority })).toBe('conflict');
    const pair = await durablePair(fixture);
    expect(pair.target).toBe(fixture.applied);
    expect(pair.proposal).toMatchObject({
      status: 'active', baselineScore: 1, postScore: 2, measureReason: 'original',
      revision: fixture.proposal.revision,
      changeJson: fixture.changeJson, beforeSnapshotJson: JSON.stringify(fixture.snapshot),
    });
    expect(pair.proposal?.reconciliationReason ?? null).toBeNull();
    expect(projection).not.toHaveBeenCalled();
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.originalFile);
  });

  it.each([
    { miss: 'target' as const, version: 'scope-state-v2' as const },
    { miss: 'status' as const, version: 'scope-delta-v2' as const },
  ])('leaves both sides unchanged on $miss CAS miss', async ({ miss, version }) => {
    const fixture = await makeScopeFixture(version, miss === 'status' ? 'measuring' : 'active');
    if (miss === 'target') fixture.configs.update(fixture.config.id, { allowedSkillsJson: '["concurrent"]' });
    else await fixture.proposals.updateStatusAsync(fixture.proposal.id, 'active');
    const before = await durablePair(fixture);
    const writer = await import('../services/opencode_agent_writer');
    const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection');
    expect(await fixture.apply.revertProposal(fixture.proposal,
      { rollbackAuthority: fixture.rollbackAuthority })).toBe('conflict');
    const pair = await durablePair(fixture);
    expect(pair).toEqual(before);
    expect(pair.target).toBe(miss === 'target' ? '["concurrent"]' : fixture.applied);
    expect(pair.proposal?.status).toBe('active');
    expect(projection).not.toHaveBeenCalled();
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.originalFile);
  });

  it.each(['scope-state-v2', 'scope-delta-v2'] as const)(
    'commits %s with an exact file CAS and preserves already-recorded score diagnostics', async (version) => {
      const fixture = await makeScopeFixture(version);
      const writer = await import('../services/opencode_agent_writer');
      const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection');
      expect(await fixture.apply.revertProposal(fixture.proposal,
        { rollbackAuthority: fixture.rollbackAuthority },
        { baselineScore: 10, postScore: 20, measureReason: 'atomic revert' },
      )).toBe('unsupported-rollback-adapter');
      expect(await durablePair(fixture)).toMatchObject({ target: fixture.applied,
        proposal: { status: 'active', baselineScore: 1, postScore: 2, measureReason: 'original' } });
      expect(await fixture.apply.revertProposal(fixture.proposal,
        { rollbackAuthority: fixture.rollbackAuthority })).toBe('reverted');
      const pair = await durablePair(fixture);
      expect(pair.target).toBe(fixture.prior);
      expect(pair.proposal).toMatchObject({
        status: 'reverted', baselineScore: 1, postScore: 2, measureReason: 'Exact human-approved rollback',
        revision: fixture.proposal.revision + 1,
        changeJson: fixture.changeJson, beforeSnapshotJson: JSON.stringify(fixture.snapshot),
      });
      expect(JSON.parse(pair.proposal!.provenanceJson!)).toMatchObject({ humanRollback: { actorUserId: signed.human.actorId } });
      expect(projection).toHaveBeenCalledTimes(1);
      expect(projection.mock.results[0]?.value).toMatchObject({ status: 'written' });
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.expectedFile);
    },
  );

  it.each(['blocked', 'failed'] as const)(
    'atomically inverses both rows and records the untouched canonical file when CAS is %s', async (projectionResult) => {
      const fixture = await makeScopeFixture('scope-state-v2');
      const writer = await import('../services/opencode_agent_writer');
      const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection').mockReturnValueOnce({ status: projectionResult });
      const record = vi.spyOn(projectionService, 'recordAgentProfileCasProjection');
      expect(await fixture.apply.revertProposal(fixture.proposal,
        { rollbackAuthority: fixture.rollbackAuthority })).toBe('conflict');
      const pair = await durablePair(fixture);
      expect(pair.target).toBe(fixture.applied);
      expect(pair.proposal).toMatchObject({
        status: 'active', baselineScore: 1, postScore: 2, measureReason: 'original',
        revision: fixture.proposal.revision + 2,
        changeJson: fixture.changeJson, beforeSnapshotJson: JSON.stringify(fixture.snapshot),
      });
      expect(projection).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.results[0]?.value).toBe(true);
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.originalFile);
    },
  );

  it('does not depend on asynchronous proposal readback after the atomic commit', async () => {
    const fixture = await makeScopeFixture('scope-state-v2');
    const readback = vi.spyOn(AgentOrgProposalsRepository.prototype, 'findByIdAsync').mockRejectedValue(new Error('persistent read outage'));
    expect(await fixture.apply.revertProposal(fixture.proposal,
      { rollbackAuthority: fixture.rollbackAuthority })).toBe('reverted');
    expect(readback).not.toHaveBeenCalled(); readback.mockRestore();
    const pair = await durablePair(fixture);
    expect(pair.target).toBe(fixture.prior);
    expect(pair.proposal?.status).toBe('reverted');
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.expectedFile);
  });

  it('reports reconciliation without compensation when the actual file CAS throws after durable write', async () => {
    const fixture = await makeScopeFixture('scope-state-v2');
    const writer = await import('../services/opencode_agent_writer');
    const real = writer.compareAndSetAgentProfileProjection;
    const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection').mockImplementation((...args) => {
      const result = real(...args);
      expect(result.status).toBe('written');
      throw new Error('fixture return failed after durable file commit');
    });
    expect(await fixture.apply.revertProposal(fixture.proposal,
      { rollbackAuthority: fixture.rollbackAuthority })).toBe('reconciliation-required');
    const pair = await durablePair(fixture);
    expect(pair.target).toBe(fixture.prior);
    expect(pair.proposal?.status).toBe('reconciliation-required');
    expect(pair.proposal?.reconciliationReason).toBeTruthy();
    expect(projection).toHaveBeenCalledTimes(1);
    expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.expectedFile);
  });

  it.each(['target-cas', 'status-cas', 'throw-before', 'throw-after'] as const)(
    'preserves exact competing bytes and reports reconciliation when compensation hits %s', async (mode) => {
      const fixture = await makeScopeFixture('scope-state-v2');
      const writer = await import('../services/opencode_agent_writer');
      const realTargetCas = AgentConfigsRepository.prototype.compareAndSetColumnsAtRevision;
      let targetCalls = 0;
      vi.spyOn(AgentConfigsRepository.prototype, 'compareAndSetColumnsAtRevision').mockImplementation(function (this: AgentConfigsRepository, ...args) {
        targetCalls += 1;
        if (mode === 'throw-before' && targetCalls === 2) throw new Error('inverse failed before commit');
        return realTargetCas.apply(this, args);
      });
      let competingProposal: unknown;
      const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection').mockImplementationOnce(() => {
        if (mode === 'target-cas') fixture.configs.update(fixture.config.id, { allowedSkillsJson: '["concurrent"]' });
        if (mode === 'status-cas') {
          getDb().prepare(`UPDATE agent_org_proposals SET status='active',revision=revision+1 WHERE id=? AND status='reverted'`).run(fixture.proposal.id);
          competingProposal = getDb().prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id);
        }
        return { status: 'blocked' };
      });
      if (mode === 'throw-after') {
        const realRecord = projectionService.recordAgentProfileCasProjection;
        vi.spyOn(projectionService, 'recordAgentProfileCasProjection').mockImplementation((...args) => {
          expect(realRecord(...args)).toBe(true);
          throw new Error('record return failed after durable inverse');
        });
      }
      expect(await fixture.apply.revertProposal(fixture.proposal,
        { rollbackAuthority: fixture.rollbackAuthority })).toBe('reconciliation-required');
      const pair = await durablePair(fixture);
      const expectedTarget = mode === 'throw-after' ? fixture.applied
        : mode === 'target-cas' ? '["concurrent"]' : fixture.prior;
      expect(pair.target).toBe(expectedTarget);
      if (mode === 'status-cas') {
        // Current audit CAS cannot overwrite the later operator's row. The
        // returned outcome still reports unresolved restoration explicitly.
        expect(pair.proposal?.status).toBe('active');
        expect(getDb().prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(fixture.proposal.id)).toEqual(competingProposal);
      } else {
        expect(pair.proposal?.status).toBe('reconciliation-required');
        expect(pair.proposal?.reconciliationReason).toBeTruthy();
      }
      expect(projection).toHaveBeenCalledTimes(1);
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.originalFile);
    },
  );

  it.each(['blocked', 'failed'] as const)(
    'reports reconciliation when recording the untouched compensating projection is %s', async (inverseProjectionResult) => {
      const fixture = await makeScopeFixture('scope-state-v2');
      const writer = await import('../services/opencode_agent_writer');
      const projection = vi.spyOn(writer, 'compareAndSetAgentProfileProjection').mockReturnValueOnce({ status: 'blocked' });
      const record = vi.spyOn(projectionService, 'recordAgentProfileCasProjection').mockImplementationOnce(() => {
        if (inverseProjectionResult === 'failed') throw new Error('fixture record failed');
        return false;
      });
      expect(await fixture.apply.revertProposal(fixture.proposal,
        { rollbackAuthority: fixture.rollbackAuthority })).toBe('reconciliation-required');
      const pair = await durablePair(fixture);
      expect(pair).toMatchObject({ target: fixture.applied, proposal: { status: 'reconciliation-required' } });
      expect(pair.proposal?.reconciliationReason).toBeTruthy();
      expect(projection).toHaveBeenCalledTimes(1); expect(record).toHaveBeenCalledTimes(1);
      expect(readFileSync(fixture.file, 'utf8')).toBe(fixture.originalFile);
    },
  );
});

describe('issue-W1-corrective-5-c6: direct claim actor binding', () => {
  it.each([
    null,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '7',
  ])(
    'rejects invalid runtime actor %s without claiming or changing bindings',
    async (actor) => {
      // Regression caught: the repository seam accepted null despite the
      // controller normally supplying a user id or local operator 0.
      const proposals = new AgentOrgProposalsRepository();
      const proposal = await proposals.createAsync({
        kind: 'broaden-scope',
        risk: 'high',
        title: 'C5 actor guard',
        changeJson: '{"exact":true}',
        dedupKey: `w1-c5:actor:${crypto.randomUUID()}`,
      });

      await expect((proposals.claimAppliedWithSnapshotAsync as any)(
        proposal.id,
        actor,
        '{"snapshot":true}',
        '{"exact":true}',
      )).rejects.toThrow(/actor|user/i);
      expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({
        status: 'proposed',
        decidedByUserId: null,
        beforeSnapshotJson: null,
        changeJson: '{"exact":true}',
      });
    },
  );

  it('preserves local operator actor 0 and exact snapshot/change bindings', async () => {
    const proposals = new AgentOrgProposalsRepository();
    const proposal = await proposals.createAsync({
      kind: 'broaden-scope',
      risk: 'high',
      title: 'C5 actor zero',
      changeJson: '{"exact":true}',
      dedupKey: `w1-c5:actor-zero:${crypto.randomUUID()}`,
    });
    // Package C: the scope claim lands on `approved`, and actor 0 (the local
    // operator sentinel) must survive it exactly — a falsy-actor guard that
    // rejects or nulls 0 is the bug this pins.
    const claimed = await proposals.claimScopeApprovedWithSnapshotAsync({
      id: proposal.id,
      decidedByUserId: 0,
      expectedRevision: proposal.revision,
      expectedKind: 'broaden-scope',
      expectedChangeJson: '{"exact":true}',
      beforeSnapshotJson: '{"snapshot":true}',
      validateSnapshot: () => true,
    });
    expect(claimed).toMatchObject({
      status: 'approved',
      decidedByUserId: 0,
      beforeSnapshotJson: '{"snapshot":true}',
      changeJson: '{"exact":true}',
    });
  });
});
