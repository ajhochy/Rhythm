import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { applyVettedToolInstallAsync } from '../services/tool_install_apply';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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


async function toolAuthorityFixture(source = 'npm:example-tool', method = 'npm install') {
  const config = new AgentConfigsRepository().insert({ label: 'Exact tool approval', icon: 'shield' });
  const proposal = await createAndVetToolInstallProposalAsync({ title: 'Reviewed tool fixture', ownerUserId: 7,
    change: { toolName: 'example-tool', packageSource: source, installMethod: method,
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

// npm discovery is an inert public-path seam; no child can be launched because
// every test supplies the installer runner, and the seam never reads a store.
vi.mock('../services/managed_npm_runtime', () => ({ resolvePrivateEvaluationNpmCli: () => '/inert/npm-cli.js' }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: () => { throw new Error('Forbidden process boundary in installer authority control'); },
}));
function v2TarEntry(name: string, body: string): Buffer {
  const header = Buffer.alloc(512); header.write(name); header.write('0000000', 100); header.write('0000000', 108);
  header.write('0000000', 116); header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136); header[156] = '0'.charCodeAt(0); header.write('ustar\0', 257);
  header.fill(0x20, 148, 156); const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - body.length % 512) % 512)]);
}

describe('O9 v2 actual immutable installer authority', () => {
  it.each(['safe-no-authority', 'conditional', 'runner-context', 'runner-report', 'unclaimed', 'stale-failed', 'replay-failed-attempt'] as const)(
    'V2-I01 %s obeys signed consent through actual safety and activation', async mode => {
      const root = mkdtempSync(join(tmpdir(), 'org-installer-authority-'));
      const artifacts = join(root, 'artifacts'); const managed = join(root, 'managed-tools'); mkdirSync(artifacts);
      const packageJson = JSON.stringify({ name: 'example-tool', version: '1.0.0', bin: { 'example-tool': 'index.js' } });
      const tarball = gzipSync(Buffer.concat([v2TarEntry('package/package.json', packageJson),
        v2TarEntry('package/index.js', '#!/usr/bin/env node\n'), Buffer.alloc(1024)]));
      const digest = createHash('sha256').update(tarball).digest('hex');
      writeFileSync(join(artifacts, `${digest}.tgz`), tarball, { mode: 0o600 });
      const proposal = await toolAuthorityFixture(`local-tarball:sha256:${digest}`, 'local-tarball');
      if (mode === 'conditional') db.prepare('UPDATE tool_safety_reports SET verdict=? WHERE proposal_id=?').run('conditional', proposal.id);
      const request = await signedRequest(proposal, 7, 'user', mode === 'conditional');
      const authority = await authorizeOrgProposalHumanApplication(request.req, proposal, request.body);
      consumeOrgProposalApplicationAuthority(authority, proposal, 7, mode === 'conditional',
        await new ToolSafetyReportsRepository().findByProposalIdAsync(proposal.id));
      const approved = mode === 'unclaimed'
        ? { ...proposal, status: 'approved' as const, revision: proposal.revision + 1, decidedByUserId: 7 }
        : (await repo.updateStatusAsync(proposal.id, 'approved', { decidedByUserId: 7 }, proposal.revision))!;
      if (mode === 'stale-failed') await repo.updateStatusAsync(proposal.id, 'failed', {}, approved.revision);
      let runners = 0; const oldFlag = process.env.RHYTHM_EVALUATION_WORKER; process.env.RHYTHM_EVALUATION_WORKER = '1';
      let replacementStage = ''; let replacementLock = '';
      try {
        const execute = () => applyVettedToolInstallAsync(approved, undefined, {
          artifactRoot: artifacts, managedRoot: managed, authority: mode === 'safe-no-authority' ? undefined : authority,
          runner: async (_argv, cwd) => {
            runners++; mkdirSync(join(cwd, 'node_modules', 'example-tool'), { recursive: true });
            writeFileSync(join(cwd, 'node_modules', 'example-tool', 'package.json'), packageJson);
            if (mode === 'runner-context') {
              env.humanApprovalPublicKey = 'retired-key';
              const retained = join(root, 'retained-managed'); renameSync(managed, retained);
              replacementStage = join(managed, '.staging', basename(cwd));
              const lockName = readdirSync(join(retained, '.locks'))[0]!;
              replacementLock = join(managed, '.locks', lockName);
              mkdirSync(replacementStage, { recursive: true }); mkdirSync(replacementLock, { recursive: true });
              writeFileSync(join(replacementStage, 'replacement-sentinel'), 'preserve');
              writeFileSync(join(replacementLock, 'replacement-sentinel'), 'preserve');
            }
            if (mode === 'replay-failed-attempt') throw new Error('Controlled installer failure after one runner');
            if (mode === 'runner-report') db.prepare('UPDATE tool_safety_reports SET evidence_json=? WHERE proposal_id=?')
              .run('{"changedAfterRunner":true}', proposal.id);
          },
        });
        const [result] = await Promise.allSettled([execute()]);
        if (mode === 'replay-failed-attempt') await Promise.allSettled([execute()]);
        const destination = join(managed, 'tools', `example-tool-${digest.slice(0, 16)}`);
        if (mode === 'conditional') {
          expect(result.status === 'fulfilled' && result.value).toEqual({ applied: true, reason: null });
          expect(runners).toBe(1); expect(existsSync(join(destination, '.rhythm-managed-install.json'))).toBe(true);
        } else {
          expect(existsSync(destination)).toBe(false);
          if (['safe-no-authority', 'unclaimed', 'stale-failed'].includes(mode)) { expect(runners).toBe(0); expect(existsSync(managed)).toBe(false); }
          else expect(runners).toBe(1);
          expect(result.status === 'fulfilled' && result.value.applied).not.toBe(true);
          if (mode === 'runner-context') {
            expect(existsSync(join(replacementStage, 'replacement-sentinel'))).toBe(true);
            expect(existsSync(join(replacementLock, 'replacement-sentinel'))).toBe(true);
            expect(readdirSync(join(root, 'retained-managed', '.staging'))).toHaveLength(1);
          }
        }
      } finally {
        if (oldFlag === undefined) delete process.env.RHYTHM_EVALUATION_WORKER; else process.env.RHYTHM_EVALUATION_WORKER = oldFlag;
      }
    });
});
