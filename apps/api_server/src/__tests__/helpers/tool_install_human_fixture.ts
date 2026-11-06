import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { runMigrations } from '../../database/migrations';
import { setDb } from '../../database/db';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { PROPOSAL_EVIDENCE_BUNDLE_VERSION } from '../../models/proposal_evidence_bundle';
import { GUARDRAIL_NAMES } from '../../models/guardrail_registry';
import type { RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';
import * as installer from '../../services/tool_install_apply';
import { approveVettedToolInstallProposalAsync, createAndVetToolInstallProposalAsync } from '../../services/tool_install_proposal_lifecycle';
import { buildProfileRevisionFingerprint, toProfileTargetRef } from '../../services/org_proposal_experiment_service';
import { applyApprovedProposalAsync } from '../../services/org_proposal_apply_service';
import { createHumanApplierFixture } from './org_proposal_human_applier_fixture';

type Operations = Pick<installer.ToolInstallApplyDeps, 'artifactRoot' | 'managedRoot' | 'runner' | 'afterArtifactInspection'>;
export const safeToolVet = async () => ({ verdict: 'safe' as const, reason: null, sandboxDurationMs: 1,
  testPromptsRunCount: 2, forbiddenPathViolationsJson: '[]', networkCallsObservedJson: '[]',
  fileSystemWritesObservedJson: '[]', credentialAccessAttemptsCount: 0, evidenceJson: '{}' });

/** Real reviewed report, P-256 grant, durable lifecycle claim and installer.
 * Only npm discovery and npm's operational runner are inert. The spy records
 * and returns the actual installer result, forwarding the opaque authority
 * untouched. No safety skip, verifier mock, token mint, or synthetic result.
 */
export async function createToolInstallHumanFixture(existingDb?: Database.Database) {
  const db = existingDb ?? new Database(':memory:');
  if (!existingDb) { db.pragma('foreign_keys = ON'); runMigrations(db); }
  const previousDb = setDb(db);
  const h = await createHumanApplierFixture();
  const names = ['RHYTHM_TOOL_ARTIFACT_ROOT', 'RHYTHM_MANAGED_TOOL_ROOT', 'RHYTHM_EVALUATION_WORKER'] as const;
  const previous = names.map(name => process.env[name]);
  process.env.RHYTHM_EVALUATION_WORKER = '1';
  let operations: Operations = {};
  const actualResults: installer.ToolInstallApplyResult[] = [];
  const authorities = new Map<string, Awaited<ReturnType<typeof h.human.authority>>>();
  const calls: Array<{ proposalId: string; argv: readonly string[]; cwd: string }> = [];
  const actualInstaller = installer.applyVettedToolInstallAsync;
  const observation = vi.spyOn(installer, 'applyVettedToolInstallAsync').mockImplementation(async (proposal, injected, deps) => {
    if (injected) throw new Error('Fixture forbids replacement installers');
    const current = operations;
    const toolName = JSON.parse(proposal.changeJson!).toolName as string;
    const result = await actualInstaller(proposal, undefined, { ...deps, artifactRoot: current.artifactRoot, managedRoot: current.managedRoot,
      afterArtifactInspection: current.afterArtifactInspection,
      runner: async (argv, cwd) => {
        calls.push({ proposalId: proposal.id, argv, cwd });
        if (current.runner) return current.runner(argv, cwd);
        mkdirSync(join(cwd, 'node_modules', toolName), { recursive: true });
        writeFileSync(join(cwd, 'node_modules', toolName, 'package.json'), JSON.stringify({ name: toolName, version: '1.0.0' }));
      },
    });
    actualResults.push(result);
    return result;
  });
  function select(ops: Operations) {
    if (!ops.artifactRoot || !ops.managedRoot) throw new Error('Explicit owned roots required');
    operations = ops;
    process.env.RHYTHM_TOOL_ARTIFACT_ROOT = ops.artifactRoot;
    process.env.RHYTHM_MANAGED_TOOL_ROOT = ops.managedRoot;
  }
  async function review(source: string, toolName = 'fixture-tool') {
    const config = new AgentConfigsRepository().insert({ label: 'Actual tool approval target', icon: 'shield' });
    return createAndVetToolInstallProposalAsync({ title: 'Install reviewed fixture', ownerUserId: h.actorId,
      change: { toolName, packageSource: source, installMethod: source.startsWith('local-tarball:') ? 'local-tarball' : 'npm install',
        agentConfigId: config.id, testPrompts: ['version-check', 'help-check'], evidenceBundle: {
          version: PROPOSAL_EVIDENCE_BUNDLE_VERSION, sourceEvidence: { sessionIds: ['owned-tool-fixture'], eventIds: [] },
          counterEvidenceSearch: { query: 'tool fixture', searchedAt: '2026-11-05T00:00:00.000Z', contradictingCount: 0 },
          target: { ref: toProfileTargetRef(config.id), hash: buildProfileRevisionFingerprint(config) },
          expectedOutcome: 'fixture', primaryMetric: { name: 'objective-success-rate', direction: 'increase' },
          guardrails: [...GUARDRAIL_NAMES], experimentAdapter: 'usage-count', rollbackRule: 'revoke',
          generatorVersion: 'tool-human-fixture', confidenceCalibrationVersion: 'uncalibrated',
        } },
    }, { vet: safeToolVet });
  }
  async function approve(proposal: RevisionedAgentOrgProposal, ops: Operations, conditional = false) {
    select(ops);
    const authority = await h.human.authority(proposal, conditional);
    authorities.set(proposal.id, authority);
    return approveVettedToolInstallProposalAsync(proposal.id, h.actorId, conditional, { authority });
  }
  async function replay(proposal: RevisionedAgentOrgProposal) {
    const authority = authorities.get(proposal.id);
    if (!authority) throw new Error('Fixture has no original consumed grant');
    return approveVettedToolInstallProposalAsync(proposal.id, h.actorId, false, { authority });
  }
  async function install(proposal: RevisionedAgentOrgProposal, _unused: undefined, ops: Operations) {
    const before = actualResults.length;
    await approve(proposal, ops);
    if (actualResults.length !== before + 1) throw new Error('Actual installer did not return exactly once');
    return actualResults[before]!;
  }
  async function central(proposal: RevisionedAgentOrgProposal, ops: Operations) {
    select(ops);
    return applyApprovedProposalAsync({ proposal, decidedByUserId: h.actorId,
      authority: await h.human.authority(proposal), measure: async () => 'skipped' });
  }
  return { ...h, db, review, install, approve, replay, central, select, calls, actualResults,
    dispose() {
      observation.mockRestore();
      names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
      h.dispose(); setDb(previousDb); if (!existingDb) db.close();
    },
  };
}
export type ToolInstallHumanFixture = Awaited<ReturnType<typeof createToolInstallHumanFixture>>;

/** A private immutable archive; no package registry or subprocess. */
export function writeToolFixtureArtifact(root: string, name: string) {
  const artifactRoot = join(root, 'artifacts'), managedRoot = join(root, 'managed');
  mkdirSync(artifactRoot);
  function entry(path: string, body: string) {
    const header = Buffer.alloc(512); header.write(path); header.write('0000644', 100);
    header.write('0000000', 108); header.write('0000000', 116);
    header.write(Buffer.byteLength(body).toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136); header[156] = 48; header.write('ustar\0', 257);
    header.fill(32, 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([header, Buffer.from(body), Buffer.alloc((512 - Buffer.byteLength(body) % 512) % 512)]);
  }
  const bytes = gzipSync(Buffer.concat([entry('package/package.json', JSON.stringify({ name, version: '1.0.0', bin: { [name]: 'index.js' } })),
    entry('package/index.js', '#!/usr/bin/env node\n'), Buffer.alloc(1024)]));
  const digest = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(artifactRoot, `${digest}.tgz`), bytes);
  return { artifactRoot, managedRoot, source: `local-tarball:sha256:${digest}` };
}
