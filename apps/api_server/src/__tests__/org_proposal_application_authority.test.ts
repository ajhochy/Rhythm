import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import Database from 'better-sqlite3';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import type { RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { ToolSafetyReportsRepository } from '../repositories/tool_safety_reports_repository';
import { PROPOSAL_EVIDENCE_BUNDLE_VERSION } from '../models/proposal_evidence_bundle';
import { GUARDRAIL_NAMES } from '../models/guardrail_registry';
import { buildProfileRevisionFingerprint, toProfileTargetRef } from '../services/org_proposal_experiment_service';
import { canonicalHumanApprovalDecision, HUMAN_APPROVAL_CAPABILITY_HEADER } from '../security/human_approval_security';
import {
  authorizeOrgProposalHumanApplication, orgProposalHumanApprovalChallenge,
  type OrgProposalApplicationAuthority, consumeOrgProposalApplicationAuthority,
} from '../security/org_proposal_human_authority';
import {
  applyApprovedProposalAsync, applyProposal, registerProposalApplier,
  registerProposalValidator, resetProposalPluginsForTests,
} from '../services/org_proposal_apply_service';
import { approveVettedToolInstallProposalAsync, createAndVetToolInstallProposalAsync } from '../services/tool_install_proposal_lifecycle';
import { applyApprovedScopeProposal } from '../services/org_proposal_scope_lifecycle';
import { createScopeStateV2Snapshot } from '../services/org_proposal_apply';
import { CONDITIONAL_TOOL_INSTALL_CONFIRMATION } from '../services/tool_install_safety_policy';

// Actual P-256 signing uses a new ephemeral test key; no credential helper/store.
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = key.publicKey.export({ format: 'jwk' });
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
const capability = 'synthetic-org-proposal-authority-test';
let db: Database.Database;
let previousDb: Database.Database | null;
let previousConfig: { humanApprovalCapabilitySha256: string; humanApprovalPublicKey: string };
let repo: AgentOrgProposalsRepository;

async function signedRequest(proposal: RevisionedAgentOrgProposal, actor = 7,
  role = 'user', conditional = false): Promise<{ req: Request; body: Record<string, unknown> }> {
  const challenge = orgProposalHumanApprovalChallenge(proposal, { approverUserId: actor, toolSafetyConfirmation:
    conditional ? CONDITIONAL_TOOL_INSTALL_CONFIRMATION : undefined,
    toolSafetyReport: proposal.kind === 'tool-install' ? await new ToolSafetyReportsRepository().findByProposalIdAsync(proposal.id) : null });
  const signature = sign('sha256', Buffer.from(canonicalHumanApprovalDecision({
    approvalId: proposal.id, status: 'approved', ...challenge,
  })), key.privateKey).toString('base64');
  return {
    req: { auth: { user: { id: actor, role } }, header: (name: string) =>
      name === HUMAN_APPROVAL_CAPABILITY_HEADER ? capability : undefined } as unknown as Request,
    body: { ...challenge, signature, ...(conditional ? { toolSafetyConfirmation: CONDITIONAL_TOOL_INSTALL_CONFIRMATION } : {}) },
  };
}

async function authorityFixture(kind = 'authority-fixture', ownerUserId: number | null = 7) {
  return repo.createAsync({ kind, ownerUserId, title: 'Exact human review fixture', risk: 'low',
    targetRef: 'authority_target:1', changeJson: '{"value":"reviewed"}',
    provenanceJson: '{"source":"fixture","evaluation":{"proof":"original"}}' });
}


async function toolAuthorityFixture() {
  const config = new AgentConfigsRepository().insert({ label: 'Exact tool approval', icon: 'shield' });
  const proposal = await createAndVetToolInstallProposalAsync({ title: 'Reviewed tool fixture', ownerUserId: 7,
    change: { toolName: 'example-tool', packageSource: 'npm:example-tool', installMethod: 'npm install',
      agentConfigId: config.id, testPrompts: ['version-check', 'help-check'], evidenceBundle: {
        version: PROPOSAL_EVIDENCE_BUNDLE_VERSION, sourceEvidence: { sessionIds: ['fixture-session'], eventIds: [] },
        counterEvidenceSearch: { query: 'tool install', searchedAt: '2026-11-05T00:00:00.000Z', contradictingCount: 0 },
        target: { ref: toProfileTargetRef(config.id), hash: buildProfileRevisionFingerprint(config) },
        expectedOutcome: 'improve scheduling', primaryMetric: { name: 'objective-success-rate', direction: 'increase' },
        guardrails: [...GUARDRAIL_NAMES], experimentAdapter: 'usage-count', rollbackRule: 'revoke',
        generatorVersion: 'human-authority-fixture', confidenceCalibrationVersion: 'uncalibrated',
      } },
  }, { proposals: repo, vet: async () => ({ verdict: 'safe', reason: null, sandboxDurationMs: 1,
    testPromptsRunCount: 2, forbiddenPathViolationsJson: '[]', networkCallsObservedJson: '[]',
    fileSystemWritesObservedJson: '[]', credentialAccessAttemptsCount: 0, evidenceJson: '{}' }) });
  expect(proposal.status).toBe('sandbox-vetted');
  return proposal;
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare('INSERT INTO users (id, name, email) VALUES (7, ?, ?)').run('Human fixture', 'human@fixture.invalid');
  db.exec("CREATE TABLE authority_target (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO authority_target VALUES (1, 'original')");
  previousDb = setDb(db);
  repo = new AgentOrgProposalsRepository();
  previousConfig = { humanApprovalCapabilitySha256: env.humanApprovalCapabilitySha256, humanApprovalPublicKey: env.humanApprovalPublicKey };
  Object.assign(env, { humanApprovalCapabilitySha256: createHash('sha256').update(capability).digest('hex'), humanApprovalPublicKey: publicKey });
  resetProposalPluginsForTests();
  registerProposalValidator('authority-fixture', () => ({ valid: true }));
  registerProposalApplier('authority-fixture', async (proposal) => {
    db.prepare('UPDATE authority_target SET value = ? WHERE id = 1').run(JSON.parse(proposal.changeJson!).value);
    return { measurable: false };
  });
});
afterEach(() => { resetProposalPluginsForTests(); Object.assign(env, previousConfig); setDb(previousDb); db.close(); });

// Missing authority must refuse at the actual reusable service, before durable
// lifecycle or target writes; no mock wraps the tested apply/authorization path.
describe('O9 exact human authority at reusable application', () => {
  it.each([
    ['A01 no token', undefined, 7], ['A02 forged serializable token', {}, 7],
    ['A03 automation actor zero', undefined, 0],
  ] as const)('%s cannot mutate the target or claim the proposal', async (_label, authority, actor) => {
    const proposal = await authorityFixture();
    const before = await repo.findByIdAsync(proposal.id);
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: actor,
      authority: authority as OrgProposalApplicationAuthority, finalizePostApply: async () => null,
    })).rejects.toThrow(/authority|human/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    expect(await repo.findByIdAsync(proposal.id)).toEqual(before);
  });

  it('A04 raw registered applier cannot bypass the durable authority boundary', async () => {
    const proposal = await authorityFixture();
    await expect(applyProposal(proposal)).rejects.toThrow(/authority|human/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
  });

  it('A05 exact signed owner applies once and durable actor matches the signer', async () => {
    const proposal = await authorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
    const result = await applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority,
      finalizePostApply: async () => null });
    expect(result.kind).toBe('applied');
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('reviewed');
    expect(await repo.findByIdAsync(proposal.id)).toMatchObject({ status: 'applied', decidedByUserId: 7 });
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority,
      finalizePostApply: async () => null })).rejects.toThrow(/authority|human/i);
  });

  it('A06 the signed actor cannot be substituted at apply', async () => {
    const proposal = await authorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: 8, authority })).rejects.toThrow(/authority|human/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    expect((await repo.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('A07 a new persisted revision after signing is not silently approved', async () => {
    const proposal = await authorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
    db.prepare('UPDATE agent_org_proposals SET change_json = ?, revision = revision + 1 WHERE id = ?')
      .run('{"value":"not reviewed"}', proposal.id);
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority })).rejects.toThrow(/authority|human/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    expect((await repo.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('A08 an altered evaluation proof cannot reuse the displayed signature', async () => {
    const proposal = await authorityFixture();
    const { req, body } = await signedRequest(proposal);
    const changed = { ...proposal, provenanceJson: '{"source":"fixture","evaluation":{"proof":"changed"}}' };
    await expect(authorizeOrgProposalHumanApplication(req, changed, body)).rejects.toThrow();
    expect(orgProposalHumanApprovalChallenge(changed, { approverUserId: 7 }).payloadDigest).not.toBe(body.payloadDigest);
  });

  it.each(['capability', 'account', 'owner', 'signature', 'decisionNonce', 'payloadDigest', 'proposalRevision'])(
    'A09 invalid %s cannot mint authority', async (field) => {
      const proposal = await authorityFixture();
      const { req, body } = await signedRequest(proposal);
      if (field === 'capability') req.header = (() => undefined) as Request['header'];
      else if (field === 'account') delete req.auth;
      else if (field === 'owner') req.auth!.user.id = 8;
      else if (field === 'proposalRevision') body[field] = Number(body[field]) + 1;
      else body[field] = 'invalid';
      await expect(authorizeOrgProposalHumanApplication(req, proposal, body)).rejects.toThrow();
      expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    });

  it('A10 only a signed admin/system may approve an ownerless proposal', async () => {
    const proposal = await authorityFixture('authority-fixture', null);
    const ordinary = await signedRequest(proposal);
    await expect(authorizeOrgProposalHumanApplication(ordinary.req, proposal, ordinary.body)).rejects.toThrow();
    const admin = await signedRequest(proposal, 7, 'admin');
    const authority = await authorizeOrgProposalHumanApplication(admin.req, proposal, admin.body);
    expect((await applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority,
      finalizePostApply: async () => null })).kind).toBe('applied');
  });

  it('A11 a clone of the opaque token has no authority', async () => {
    const proposal = await authorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = { ...await authorizeOrgProposalHumanApplication(req, proposal, body) };
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority })).rejects.toThrow(/authority|human/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
  });

  it('A12 changing conditional confirmation after signing is refused', async () => {
    const proposal = await authorityFixture('tool-install');
    const { req, body } = await signedRequest(proposal);
    body.toolSafetyConfirmation = CONDITIONAL_TOOL_INSTALL_CONFIRMATION;
    await expect(authorizeOrgProposalHumanApplication(req, proposal, body)).rejects.toThrow();
    const conditional = await signedRequest(proposal, 7, 'user', true);
    expect(orgProposalHumanApprovalChallenge(proposal, { approverUserId: 7 }).payloadDigest).not.toBe(conditional.body.payloadDigest);
    await expect(authorizeOrgProposalHumanApplication(conditional.req, proposal, conditional.body)).resolves.toMatchObject({ kind: 'org-proposal-application-authority' });
  });

  it('A13 direct tool-install approval without authority refuses before any vetter or installer', async () => {
    const proposal = await toolAuthorityFixture();
    let vetted = 0; let installed = 0;
    await expect(approveVettedToolInstallProposalAsync(proposal.id, 7, false, { proposals: repo,
      vet: async () => { vetted += 1; return { verdict: 'safe', reason: null, sandboxDurationMs: 1,
        testPromptsRunCount: 1, forbiddenPathViolationsJson: '[]', networkCallsObservedJson: '[]',
        fileSystemWritesObservedJson: '[]', credentialAccessAttemptsCount: 0, evidenceJson: '{}' }; },
      installer: async () => { installed += 1; return { applied: true, reason: null }; },
    })).rejects.toThrow(/authority|human/i);
    expect(vetted).toBe(0); expect(installed).toBe(0);
    expect((await repo.findByIdAsync(proposal.id))?.status).toBe('sandbox-vetted');
  });
  it('A14 exact signed vetted tool reaches only the injected installer once', async () => {
    const proposal = await toolAuthorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
    let installed = 0;
    const applied = await approveVettedToolInstallProposalAsync(proposal.id, 7, false, { proposals: repo, authority,
      installer: async () => { installed += 1; return { applied: true, reason: null }; } });
    expect(applied.status).toBe('applied'); expect(installed).toBe(1);
  });

  it('A15 a replacement safety report with unchanged proposal revision requires a new decision', async () => {
    const proposal = await toolAuthorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
    const reports = new ToolSafetyReportsRepository();
    const old = (await reports.findByProposalIdAsync(proposal.id))!;
    db.prepare('UPDATE tool_safety_reports SET evidence_json = ? WHERE id = ?')
      .run('{"reviewedEvidenceChanged":true}', old.id);
    expect((await repo.findByIdAsync(proposal.id))!.revision).toBe(proposal.revision);
    let installed = 0;
    await expect(approveVettedToolInstallProposalAsync(proposal.id, 7, false, { proposals: repo, reports, authority,
      installer: async () => { installed += 1; return { applied: true, reason: null }; },
    })).rejects.toThrow(/evidence|authority|human/i);
    expect(installed).toBe(0); expect((await repo.findByIdAsync(proposal.id))!.status).toBe('sandbox-vetted');
  });

  it('A16 authority is rechecked after asynchronous tool safety before claiming', async () => {
    const proposal = await toolAuthorityFixture();
    const { req, body } = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(req, proposal, body);
    const reports = new ToolSafetyReportsRepository();
    const originalFind = reports.findByProposalIdAsync.bind(reports);
    let changed = false;
    reports.findByProposalIdAsync = async (id) => {
      const report = await originalFind(id);
      if (!changed) {
        changed = true;
        db.prepare('UPDATE agent_org_proposals SET title = ?, revision = revision + 1 WHERE id = ?').run('Changed after review', id);
      }
      return report;
    };
    let installed = 0;
    await expect(approveVettedToolInstallProposalAsync(proposal.id, 7, false, { proposals: repo, reports, authority,
      installer: async () => { installed += 1; return { applied: true, reason: null }; },
    })).rejects.toThrow();
    expect(installed).toBe(0); expect((await repo.findByIdAsync(proposal.id))!.status).toBe('sandbox-vetted');
  });

  it('A17 concurrent signatures for one failed revision perform exactly one target write', async () => {
    const initial = await authorityFixture();
    const proposal = (await repo.updateStatusAsync(initial.id, 'failed'))!;
    const first = await signedRequest(proposal); const second = await signedRequest(proposal);
    const authorityA = await authorizeOrgProposalHumanApplication(first.req, proposal, first.body);
    const authorityB = await authorizeOrgProposalHumanApplication(second.req, proposal, second.body);
    db.exec('CREATE TABLE authority_writes (proposal_id TEXT)');
    registerProposalApplier('authority-fixture', async (row) => {
      db.prepare('INSERT INTO authority_writes VALUES (?)').run(row.id);
      db.prepare('UPDATE authority_target SET value = ?').run(JSON.parse(row.changeJson!).value);
      await Promise.resolve();
      return { measurable: false };
    });
    const results = await Promise.allSettled([authorityA, authorityB].map((authority) =>
      applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority, finalizePostApply: async () => null })));
    expect(results.filter((result) => result.status === 'fulfilled' && result.value.kind === 'applied')).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) FROM authority_writes').pluck().get()).toBe(1);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('reviewed');
    expect((await repo.findByIdAsync(proposal.id))?.status).toBe('applied');
  });

  it('A18 an interrupted claimed retry is quarantined and its old signature cannot replay', async () => {
    const initial = await authorityFixture();
    const proposal = (await repo.updateStatusAsync(initial.id, 'failed'))!;
    const request = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
    // Exact crash image: claim committed, target not yet touched. This avoids
    // process termination and exercises the actual existing recovery method.
    db.prepare("UPDATE agent_org_proposals SET status = 'approved', revision = revision + 1, decided_by_user_id = 7 WHERE id = ?")
      .run(proposal.id);
    const recovered = await repo.reconcileStaleNonScopeApprovedClaimsAsync();
    expect(recovered.map((row) => row.id)).toEqual([proposal.id]);
    expect((await repo.findByIdAsync(proposal.id))?.status).toBe('reconciliation-required');
    const attempt = await Promise.allSettled([applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority,
      finalizePostApply: async () => null })]);
    expect(attempt.some((result) => result.status === 'fulfilled' && result.value.kind === 'applied')).toBe(false);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    await expect(authorizeOrgProposalHumanApplication(request.req, recovered[0]!, request.body)).rejects.toThrow();
  });

  it('A19 a failed retry changed during validation cannot overwrite its new persisted material', async () => {
    const initial = await authorityFixture(); const proposal = (await repo.updateStatusAsync(initial.id, 'failed'))!;
    const request = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
    registerProposalValidator('authority-fixture', async () => {
      db.prepare('UPDATE agent_org_proposals SET change_json = ?, revision = revision + 1 WHERE id = ?')
        .run('{"value":"changed during validation"}', proposal.id);
      return { valid: true };
    });
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority,
      finalizePostApply: async () => null })).rejects.toThrow(/authority|human/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    expect((await repo.findByIdAsync(proposal.id))?.changeJson).toBe('{"value":"changed during validation"}');
  });

});

// Actual durable claims and registered validators are suspended, not replaced
// with authority mocks. No process, provider or filesystem runtime is started.
describe('O9 v2 asynchronous write handoff', () => {
  it.each(['claim', 'second-validator'] as const)('V2-A01 signer retirement during %s blocks the target', async (boundary) => {
    const proposal = await authorityFixture(); const request = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
    let entered!: () => void; let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    if (boundary === 'claim') {
      const claim = repo.updateStatusAtRevisionAsync.bind(repo);
      repo.updateStatusAtRevisionAsync = async (...args) => {
        const row = await claim(...args);
        if (args[2] === 'approved') { entered(); await held; }
        return row;
      };
    } else {
      let validations = 0;
      registerProposalValidator('authority-fixture', async () => {
        if (++validations === 2) { entered(); await held; }
        return { valid: true };
      });
    }
    const attempt = Promise.allSettled([applyApprovedProposalAsync({ proposal, proposalsRepo: repo, decidedByUserId: 7, authority,
      finalizePostApply: async () => null })]);
    await reached; env.humanApprovalPublicKey = 'retired-fixture-key'; release();
    const [result] = await attempt;
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
    expect(result.status).toBe('rejected');
  });

  it.each(['context', 'report'] as const)('V2-A02 tool %s change during durable claim prevents installer', async (change) => {
    const proposal = await toolAuthorityFixture(); const request = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
    const claim = repo.updateStatusAsync.bind(repo);
    let entered!: () => void; let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    repo.updateStatusAsync = async (...args) => {
      const row = await claim(...args); if (args[1] === 'approved') { entered(); await held; } return row;
    };
    let installed = 0;
    const attempt = Promise.allSettled([approveVettedToolInstallProposalAsync(proposal.id, 7, false, {
      proposals: repo, authority, installer: async () => { installed++; return { applied: true, reason: null }; },
    })]);
    await reached;
    if (change === 'context') env.humanApprovalPublicKey = 'retired-fixture-key';
    else db.prepare('UPDATE tool_safety_reports SET evidence_json = ? WHERE proposal_id = ?')
      .run('{"safeButNotSigned":"replacement"}', proposal.id);
    release(); const [result] = await attempt;
    expect(installed).toBe(0); expect(result.status).toBe('rejected');
    expect((await repo.findByIdAsync(proposal.id))?.status).toBe('approved');
  });

  it('V2-A03 a second validator cannot rewrite the exact claimed object handed to the applier', async () => {
    const proposal = await authorityFixture(); const request = await signedRequest(proposal);
    const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
    let validations = 0;
    registerProposalValidator('authority-fixture', async row => {
      if (++validations === 2) row.changeJson = '{"value":"not reviewed"}';
      return { valid: true };
    });
    await expect(applyApprovedProposalAsync({ proposal, decidedByUserId: 7, authority,
      finalizePostApply: async () => null })).rejects.toThrow(/claimed|changed|authority/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
  });
});

describe('O9 v2 server-derived approval actor', () => {
  it('V2-A04 one admin global signature cannot be attributed to another admin', async () => {
    const proposal = await authorityFixture('authority-fixture', null);
    const request = await signedRequest(proposal, 7, 'admin');
    request.req.auth!.user.id = 8;
    await expect(authorizeOrgProposalHumanApplication(request.req, proposal, request.body)).rejects.toThrow(/signature|displayed/i);
    expect(db.prepare('SELECT value FROM authority_target').pluck().get()).toBe('original');
  });
  it('V2-A05 global challenges distinguish authenticated actors and refuse an absent actor', async () => {
    const proposal = await authorityFixture('authority-fixture', null);
    expect(orgProposalHumanApprovalChallenge(proposal, { approverUserId: 7 }).payloadDigest)
      .not.toBe(orgProposalHumanApprovalChallenge(proposal, { approverUserId: 8 }).payloadDigest);
    expect(() => orgProposalHumanApprovalChallenge(proposal, {} as never)).toThrow(/approver|authenticated/i);
  });
});

describe('O9 v2 scope claim and projection handoffs', () => {
  it.each(['current', 'claim', 'transition', 'missing-authority'] as const)(
    'V2-S01 scope %s preserves authority at the actual paired lifecycle', async boundary => {
      const configs = new AgentConfigsRepository();
      const config = configs.insert({ label: 'Scope handoff', icon: 'shield', allowedSkillsJson: '["old"]' });
      const changeJson = JSON.stringify({ scopePatch: { agentConfigId: config.id, field: 'allowedSkillsJson', add: ['new'] } });
      const proposal = await repo.createAsync({ kind: 'refine-scope', ownerUserId: 7, risk: 'high', title: 'Scope handoff', changeJson });
      const request = await signedRequest(proposal);
      const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
      consumeOrgProposalApplicationAuthority(authority, proposal, 7, false);
      const prior = '["old"]'; const next = '["old","new"]';
      const beforeSnapshotJson = JSON.stringify(createScopeStateV2Snapshot(config.id, 'allowedSkillsJson', prior, next, changeJson, 'refine-scope'));
      let entered!: () => void; let release!: () => void;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      if (boundary === 'claim') {
        const actual = repo.claimScopeApprovedWithSnapshotAsync.bind(repo);
        repo.claimScopeApprovedWithSnapshotAsync = async (...args) => { const row = await actual(...args); entered(); await held; return row; };
      }
      if (boundary === 'transition') {
        const actual = repo.transitionScopeAtomicallyAtRevisionsAsync.bind(repo);
        repo.transitionScopeAtomicallyAtRevisionsAsync = async (...args) => { const row = await actual(...args); entered(); await held; return row; };
      }
      let projected = 0;
      const attempt = Promise.allSettled([applyApprovedScopeProposal({ proposal, decidedByUserId: 7,
        authority: boundary === 'missing-authority' ? undefined : authority, changeJson, beforeSnapshotJson,
        pair: { targetId: config.id, field: 'allowedSkillsJson', priorValue: prior, nextValue: next },
        deps: { proposalsRepo: repo, configsRepo: configs, project: input => {
          projected++; return { kind: 'projected', revision: input.expectedRevision, write: 'written' };
        } },
      })]);
      if (boundary === 'claim' || boundary === 'transition') { await reached; env.humanApprovalPublicKey = 'retired-key'; release(); }
      const [result] = await attempt;
      if (boundary === 'current') {
        expect(result.status === 'fulfilled' && result.value.kind).toBe('measuring'); expect(projected).toBe(1);
        expect(configs.getById(config.id)?.allowedSkillsJson).toBe(next);
      } else {
        expect(result.status).toBe('rejected'); expect(projected).toBe(0);
        expect(configs.getById(config.id)?.allowedSkillsJson).toBe(boundary === 'transition' ? next : prior);
      }
    });
});
