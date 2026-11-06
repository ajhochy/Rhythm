/** D1.4 (#1429) — transactional managed installation of immutable local tools. */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { resolveManagedToolArtifactRoot, resolveManagedToolRoot } from '../config/env';
import { assertConsumedToolApplicationAuthority, assertToolApplicationOutputRoots, consumeToolApplicationExecution, assertConsumedOrgProposalApplicationContext, type OrgProposalApplicationAuthority } from '../security/org_proposal_human_authority';
import { ToolSafetyReportsRepository } from '../repositories/tool_safety_reports_repository';
import { agentOrgProposalToJson, type AgentOrgProposal } from '../models/agent_org_proposal';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { buildToolInstallProposalFingerprint, evaluateToolInstallSafetyAsync } from './tool_install_safety_policy';
import { LOCAL_TARBALL_INSTALL_METHOD, MANAGED_TOOL_MAX_ARCHIVE_BYTES, inspectImmutableLocalTarball, parseImmutableLocalTarballSource, validateImmutableLocalTarballBytes } from './tool_install_artifact';
import { isSafeToolName } from './tool_install_safety';
import { resolvePrivateEvaluationNpmCli } from './managed_npm_runtime';

export type ToolInstallApplyReason =
  | 'tool_install_apply_unavailable'
  | 'tool_install_apply_unsupported_method'
  | 'tool_install_apply_immutable_artifact_refused'
  | 'tool_install_apply_safety_refused'
  | 'tool_install_apply_conflict'
  | 'tool_install_apply_failed';

export interface ToolInstallApplyResult {
  applied: boolean;
  reason: ToolInstallApplyReason | null;
}

export type ToolInstallApplier = (proposal: AgentOrgProposal) => Promise<ToolInstallApplyResult>;

export interface ToolInstallApplyDeps {
  /** Opaque central/worker claim; never accepted as a serialized request value. */
  authority?: OrgProposalApplicationAuthority;
  /** Code-owned test/sandbox roots. Never accepted from a request. */
  managedRoot?: string;
  artifactRoot?: string;
  /** Test seam only: lifecycle production callers always re-read safety. */
  skipSafetyRecheck?: boolean;
  /** Test seam only: runs after source inspection and before the staging copy. */
  afterArtifactInspection?: () => Promise<void>;
  runner?: (argv: readonly string[], cwd: string) => Promise<void>;
}

interface ManagedInstallReceipt {
  version: 1;
  proposalId: string;
  proposalFingerprint: string;
  /** The installation approval grants this tool only to this exact profile. */
  agentConfigId: string;
  installMethod: typeof LOCAL_TARBALL_INSTALL_METHOD;
  artifactDigest: string;
  managedRelativePath: string;
  status: 'active';
  installedAt: string;
  verifiedAt: string;
}

function inputs(proposal: AgentOrgProposal): { toolName: string; source: string; method: string; agentConfigId: string } | null {
  try {
    const value = JSON.parse(proposal.changeJson ?? '') as Record<string, unknown>;
    return typeof value.toolName === 'string' && typeof value.packageSource === 'string' && typeof value.installMethod === 'string'
      && typeof value.agentConfigId === 'string' && value.agentConfigId.length > 0
      ? { toolName: value.toolName, source: value.packageSource, method: value.installMethod, agentConfigId: value.agentConfigId }
      : null;
  } catch { return null; }
}

async function ownedDirectory(root: string, create = false): Promise<string | null> {
  try {
    const configured = resolve(root);
    if (create) await fs.mkdir(configured, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(configured);
    const canonical = await fs.realpath(configured);
    return stat.isDirectory() && !stat.isSymbolicLink() ? canonical : null;
  } catch { return null; }
}

function directlyBelow(root: string, child: string, candidate: string): boolean {
  return relative(root, candidate) === child && dirname(candidate) === root;
}

async function ownedChildDirectory(root: string, child: string, create = false, allowExisting = true): Promise<string | null> {
  const path = join(root, child);
  if (!directlyBelow(root, child, path)) return null;
  try {
    if (create) {
      try { await fs.mkdir(path, { mode: 0o700 }); }
      catch (error: unknown) { if (!allowExisting || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const stat = await fs.lstat(path);
    const canonical = await fs.realpath(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && directlyBelow(root, child, canonical) ? canonical : null;
  } catch { return null; }
}

async function ownedOrdinaryFile(root: string, child: string): Promise<string | null> {
  const path = join(root, child);
  if (!directlyBelow(root, child, path)) return null;
  try {
    const stat = await fs.lstat(path);
    const canonical = await fs.realpath(path);
    return stat.isFile() && !stat.isSymbolicLink() && directlyBelow(root, child, canonical) ? canonical : null;
  } catch { return null; }
}

async function readOwnedFile(root: string, child: string): Promise<Buffer | null> {
  const path = await ownedOrdinaryFile(root, child);
  if (!path) return null;
  try {
    if ((await fs.lstat(path)).size > MANAGED_TOOL_MAX_ARCHIVE_BYTES) return null;
    return await fs.readFile(path);
  } catch { return null; }
}

function destinationName(toolName: string, digest: string): string {
  return `${toolName}-${digest.slice(0, 16)}`;
}

async function readReceipt(path: string): Promise<ManagedInstallReceipt | null> {
  try {
    const bytes = await readOwnedFile(path, '.rhythm-managed-install.json');
    if (!bytes) return null;
    const value = JSON.parse(bytes.toString('utf8')) as ManagedInstallReceipt;
    return value?.version === 1 && value.status === 'active' && typeof value.proposalId === 'string' &&
      typeof value.proposalFingerprint === 'string' && value.installMethod === LOCAL_TARBALL_INSTALL_METHOD &&
      /^[a-f0-9]{64}$/.test(value.artifactDigest) && typeof value.managedRelativePath === 'string' ? value : null;
  } catch { return null; }
}

function receiptMatches(receipt: ManagedInstallReceipt | null, expected: Omit<ManagedInstallReceipt, 'installedAt' | 'verifiedAt' | 'status' | 'version'>): boolean {
  return !!receipt && receipt.proposalId === expected.proposalId && receipt.proposalFingerprint === expected.proposalFingerprint &&
    receipt.agentConfigId === expected.agentConfigId &&
    receipt.installMethod === expected.installMethod && receipt.artifactDigest === expected.artifactDigest &&
    receipt.managedRelativePath === expected.managedRelativePath;
}

async function defaultRunner(argv: readonly string[], cwd: string): Promise<void> {
  // npm must not consult the operator's home, npmrc, or cache. Each install
  // already has a private staging directory, including in the shipping app.
  const userConfig = join(cwd, '.npmrc-user');
  const globalConfig = join(cwd, '.npmrc-global');
  const cache = join(cwd, '.npm-cache');
  try {
    await fs.writeFile(userConfig, '', { mode: 0o600, flag: 'wx' });
    await fs.writeFile(globalConfig, '', { mode: 0o600, flag: 'wx' });
    await new Promise<void>((resolveRun, reject) => {
      const child = spawn(argv[0], [...argv.slice(1)], {
        cwd, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, TMPDIR: cwd,
          npm_config_cache: cache,
          npm_config_userconfig: userConfig, npm_config_globalconfig: globalConfig,
          npm_config_ignore_scripts: 'true', npm_config_audit: 'false',
          npm_config_fund: 'false', npm_config_offline: 'true',
          npm_config_update_notifier: 'false' },
        // sandbox-exec denies the /dev/null write used by stdio:'ignore'.
        // Anonymous pipes stay inside the worker; drain and discard every byte.
        stdio: ['pipe', 'pipe', 'pipe'], shell: false,
      });
      child.stdin.on('error', () => { /* npm never reads stdin */ });
      child.stdin.end();
      child.stdout.resume();
      child.stderr.resume();
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolveRun() : reject(new Error('managed installer failed')));
    });
  } finally {
    // These paths were created inside this exclusive staging directory only.
    await Promise.all([fs.rm(userConfig, { force: true }),
      fs.rm(globalConfig, { force: true }), fs.rm(cache, { recursive: true, force: true })]);
  }
}

function npmCliPath(): string | null {
  if (process.env.RHYTHM_EVALUATION_WORKER === '1') return resolvePrivateEvaluationNpmCli();
  try { return require.resolve('npm/bin/npm-cli.js'); } catch {
    const bundled = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return existsSync(bundled) ? bundled : null;
  }
}

async function verifyActivated(toolsRoot: string, destinationName: string, artifactDigest: string, toolName: string, receiptExpected: Omit<ManagedInstallReceipt, 'installedAt' | 'verifiedAt' | 'status' | 'version'>): Promise<boolean> {
  const destination = await ownedChildDirectory(toolsRoot, destinationName);
  if (!destination) return false;
  const receipt = await readReceipt(destination);
  if (!receiptMatches(receipt, receiptExpected)) return false;
  try {
    const archive = await readOwnedFile(destination, 'artifact.tgz');
    if (!archive || !validateImmutableLocalTarballBytes(archive, artifactDigest, toolName)) return false;
    const nodeModules = await ownedChildDirectory(destination, 'node_modules');
    if (!nodeModules) return false;
    const packageDirectory = await ownedChildDirectory(nodeModules, toolName);
    if (!packageDirectory) return false;
    const packageJson = JSON.parse((await readOwnedFile(packageDirectory, 'package.json'))?.toString('utf8') ?? '') as { name?: unknown };
    return packageJson.name === toolName;
  } catch { return false; }
}

async function removeOwnedChild(root: string, child: string, authority: OrgProposalApplicationAuthority | undefined): Promise<void> {
  assertConsumedOrgProposalApplicationContext(authority);
  const path = join(root, child);
  const canonical = await ownedChildDirectory(root, child);
  assertConsumedOrgProposalApplicationContext(authority);
  if (canonical) await fs.rm(path, { recursive: true, force: true });
}

/** The durable report may advance independently of the proposal claim. */
async function recheckToolExecutionAuthority(proposal: AgentOrgProposal,
  authority: OrgProposalApplicationAuthority | undefined,
  roots: { managedRoot: string; artifactRoot: string }): Promise<void> {
  assertConsumedToolApplicationAuthority(authority, proposal);
  assertToolApplicationOutputRoots(authority, roots);
  const report = await new ToolSafetyReportsRepository().findByProposalIdAsync(proposal.id);
  assertConsumedToolApplicationAuthority(authority, proposal, report);
  const current = await new AgentOrgProposalsRepository().findByIdAsync(proposal.id);
  assertConsumedToolApplicationAuthority(authority, proposal, report);
  assertToolApplicationOutputRoots(authority, roots);
  if (!current || JSON.stringify(agentOrgProposalToJson(current)) !== JSON.stringify(agentOrgProposalToJson(proposal)))
    throw new Error('Tool execution no longer has its exact durable approved claim');
}

/**
 * Real production boundary. Registry/npm/pip proposal shapes are intentionally
 * not installed: they lack a byte identity shared by sandbox and apply.
 */
async function applyImmutableLocalTarballAsync(proposal: AgentOrgProposal, deps: ToolInstallApplyDeps): Promise<ToolInstallApplyResult> {
  const roots = { managedRoot: deps.managedRoot ?? resolveManagedToolRoot(),
    artifactRoot: deps.artifactRoot ?? resolveManagedToolArtifactRoot() };
  const candidate = inputs(proposal);
  if (!candidate || candidate.method !== LOCAL_TARBALL_INSTALL_METHOD) {
    return { applied: false, reason: 'tool_install_apply_unsupported_method' };
  }
  if (!isSafeToolName(candidate.toolName)) return { applied: false, reason: 'tool_install_apply_immutable_artifact_refused' };
  const digest = parseImmutableLocalTarballSource(candidate.source);
  if (!digest) return { applied: false, reason: 'tool_install_apply_immutable_artifact_refused' };
  const explicitHumanConfirmation = assertConsumedToolApplicationAuthority(deps.authority, proposal);
  if (!deps.skipSafetyRecheck) {
    const safety = await evaluateToolInstallSafetyAsync(proposal, { explicitHumanConfirmation });
    if (!safety.allowed) return { applied: false, reason: 'tool_install_apply_safety_refused' };
  }
  await recheckToolExecutionAuthority(proposal, deps.authority, roots);
  assertConsumedToolApplicationAuthority(deps.authority, proposal);
  const fingerprint = buildToolInstallProposalFingerprint(proposal);
  if (!fingerprint) return { applied: false, reason: 'tool_install_apply_immutable_artifact_refused' };
  const artifact = inspectImmutableLocalTarball(roots.artifactRoot, digest, candidate.toolName);
  if (!artifact) return { applied: false, reason: 'tool_install_apply_immutable_artifact_refused' };
  await deps.afterArtifactInspection?.();
  await recheckToolExecutionAuthority(proposal, deps.authority, roots);
  assertConsumedToolApplicationAuthority(deps.authority, proposal);
  const root = await ownedDirectory(roots.managedRoot, true);
  if (!root) return { applied: false, reason: 'tool_install_apply_failed' };
  const tools = await ownedChildDirectory(root, 'tools', true);
  if (!tools) return { applied: false, reason: 'tool_install_apply_failed' };
  const leaf = destinationName(candidate.toolName, digest);
  const relativeDestination = join('tools', leaf);
  const destination = join(tools, leaf);
  const expected: Omit<ManagedInstallReceipt, 'installedAt' | 'verifiedAt' | 'status' | 'version'> = {
    proposalId: proposal.id, proposalFingerprint: fingerprint, installMethod: LOCAL_TARBALL_INSTALL_METHOD,
    artifactDigest: digest, managedRelativePath: relativeDestination, agentConfigId: candidate.agentConfigId,
  };
  try {
    const existing = await fs.lstat(destination).catch(() => null);
    if (existing) return await verifyActivated(tools, leaf, digest, candidate.toolName, expected)
      ? { applied: true, reason: null }
      : { applied: false, reason: 'tool_install_apply_conflict' };
    const stagingRoot = await ownedChildDirectory(root, '.staging', true);
    const lockRoot = await ownedChildDirectory(root, '.locks', true);
    if (!stagingRoot || !lockRoot) return { applied: false, reason: 'tool_install_apply_failed' };
    const lockName = `${leaf}.lock`;
    let lockHeld = false;
    try {
      const lock = await ownedChildDirectory(lockRoot, lockName, true, false);
      if (!lock) return { applied: false, reason: 'tool_install_apply_failed' };
      lockHeld = true;
    } catch {
      return await verifyActivated(tools, leaf, digest, candidate.toolName, expected)
        ? { applied: true, reason: null }
        : { applied: false, reason: 'tool_install_apply_conflict' };
    }
    const stagingName = `${leaf}-${randomUUID()}`;
    try {
      const staging = await ownedChildDirectory(stagingRoot, stagingName, true, false);
      if (!staging) throw new Error('staging unavailable');
      await fs.copyFile(artifact.path, join(staging, 'artifact.tgz'), fs.constants.COPYFILE_EXCL);
      const stagedArchive = await readOwnedFile(staging, 'artifact.tgz');
      if (!stagedArchive || !validateImmutableLocalTarballBytes(stagedArchive, digest, candidate.toolName)) throw new Error('staged artifact validation failed');
      await fs.writeFile(join(staging, 'package.json'), JSON.stringify({ private: true }), { mode: 0o600, flag: 'wx' });
      await recheckToolExecutionAuthority(proposal, deps.authority, roots);
      assertConsumedToolApplicationAuthority(deps.authority, proposal);
      const npm = npmCliPath();
      if (!npm) throw new Error('npm cli unavailable');
      await (deps.runner ?? defaultRunner)([
        process.execPath, npm, 'install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--omit=dev', '--omit=optional', './artifact.tgz',
      ], staging);
      await recheckToolExecutionAuthority(proposal, deps.authority, roots);
      assertConsumedToolApplicationAuthority(deps.authority, proposal);
      const now = new Date().toISOString();
      const receipt: ManagedInstallReceipt = { version: 1, ...expected, status: 'active', installedAt: now, verifiedAt: now };
      await fs.writeFile(join(staging, '.rhythm-managed-install.json'), JSON.stringify(receipt), { mode: 0o600, flag: 'wx' });
      if (!(await verifyActivated(stagingRoot, stagingName, digest, candidate.toolName, expected))) throw new Error('staging verification failed');
      const appearedDestination = await fs.lstat(destination).catch(() => null);
      if (appearedDestination) {
        const result: ToolInstallApplyResult = await verifyActivated(tools, leaf, digest, candidate.toolName, expected)
          ? { applied: true, reason: null }
          : { applied: false, reason: 'tool_install_apply_conflict' };
        await removeOwnedChild(stagingRoot, stagingName, deps.authority);
        return result;
      }
      await recheckToolExecutionAuthority(proposal, deps.authority, roots);
      assertConsumedToolApplicationAuthority(deps.authority, proposal);
      await fs.rename(staging, destination);
      return await verifyActivated(tools, leaf, digest, candidate.toolName, expected)
        ? { applied: true, reason: null }
        : { applied: false, reason: 'tool_install_apply_failed' };
    } catch {
      // Context retirement means the path may now name somebody else's state.
      // Retain staging/lock for the owner instead of deleting through that path.
      assertConsumedOrgProposalApplicationContext(deps.authority);
      await removeOwnedChild(stagingRoot, stagingName, deps.authority);
      return { applied: false, reason: 'tool_install_apply_failed' };
    } finally {
      if (lockHeld) {
        assertConsumedOrgProposalApplicationContext(deps.authority);
        await removeOwnedChild(lockRoot, lockName, deps.authority);
      }
    }
  } catch { return { applied: false, reason: 'tool_install_apply_failed' }; }
}

export interface ActivatedManagedTool {
  proposalId: string;
  agentConfigId: string;
  toolName: string;
  artifactDigest: string;
  artifactPath: string;
}

/** Discovery revalidates the actual installer receipt; package files alone
 * cannot make an unapproved or differently scoped tool executable. */
export async function inspectActivatedManagedToolAsync(proposal: AgentOrgProposal, agentConfigId: string,
  deps: Pick<ToolInstallApplyDeps, 'managedRoot'> = {}): Promise<ActivatedManagedTool | null> {
  if (proposal.kind !== 'tool-install' || !['applied', 'measuring', 'active'].includes(proposal.status)) return null;
  const candidate = inputs(proposal);
  const fingerprint = buildToolInstallProposalFingerprint(proposal);
  if (!candidate || !fingerprint || candidate.agentConfigId !== agentConfigId ||
      candidate.method !== LOCAL_TARBALL_INSTALL_METHOD || !isSafeToolName(candidate.toolName)) return null;
  const digest = parseImmutableLocalTarballSource(candidate.source);
  if (!digest) return null;
  const root = await ownedDirectory(deps.managedRoot ?? resolveManagedToolRoot());
  const tools = root && await ownedChildDirectory(root, 'tools');
  if (!tools) return null;
  const leaf = destinationName(candidate.toolName, digest);
  const expected: Omit<ManagedInstallReceipt, 'version' | 'status' | 'installedAt' | 'verifiedAt'> = { proposalId: proposal.id, proposalFingerprint: fingerprint, agentConfigId,
    installMethod: LOCAL_TARBALL_INSTALL_METHOD, artifactDigest: digest, managedRelativePath: join('tools', leaf) };
  if (!(await verifyActivated(tools, leaf, digest, candidate.toolName, expected))) return null;
  const artifactPath = await ownedOrdinaryFile(join(tools, leaf), 'artifact.tgz');
  return artifactPath ? { proposalId: proposal.id, agentConfigId, toolName: candidate.toolName,
    artifactDigest: digest, artifactPath } : null;
}

export async function applyVettedToolInstallAsync(
  proposal: AgentOrgProposal,
  applier?: ToolInstallApplier,
  deps: ToolInstallApplyDeps = {},
): Promise<ToolInstallApplyResult> {
  const roots = { managedRoot: deps.managedRoot ?? resolveManagedToolRoot(),
    artifactRoot: deps.artifactRoot ?? resolveManagedToolArtifactRoot() };
  await recheckToolExecutionAuthority(proposal, deps.authority, roots);
  assertConsumedToolApplicationAuthority(deps.authority, proposal);
  assertToolApplicationOutputRoots(deps.authority, roots);
  consumeToolApplicationExecution(deps.authority, proposal);
  return applier ? applier(proposal) : applyImmutableLocalTarballAsync(proposal, { ...deps, ...roots });
}
