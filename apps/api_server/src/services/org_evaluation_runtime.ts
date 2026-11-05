/**
 * The parent API may admit an evaluation, but only a disposable worker may
 * materialize a candidate or run its task. This module is deliberately free
 * of live repositories and the shared OpenCode singleton.
 */
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync,
  readFileSync, readdirSync, realpathSync, writeFileSync,
} from 'node:fs';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { OrgEvaluationProposalKind } from '../models/org_evaluation';
import { requiredEffectEvidence, verifyObservedEffects } from '../models/org_evaluation_effect_evidence';
export { requiredEffectEvidence, verifyObservedEffects } from '../models/org_evaluation_effect_evidence';
import type { OrgEvaluationStage, OrgEvaluationTokenUsage } from '../models/org_evaluation';
import type { OrgEvaluationRuntimePort } from './org_evaluation_coordinator';
import { prepareOrgEvaluationFixture } from './org_evaluation_fixture';
import type { OrgEvaluationTargetSnapshot } from './org_evaluation_fixture';
import { CONTROLLED_EVALUATION_FIXTURE_SERVERS, EVALUATION_HELDOUT_SERVER,
  OrgEvaluationMcpFixture, type EvaluationFixtureCallVerifier,
  type EvaluationParentHeldOutReceipt } from './org_evaluation_mcp_fixture';
import { createIsolatedTrustedMcpVerifier } from '../security/trusted_mcp_call';
import { publicationReceiverInput } from './org_evaluation_publication_state';
import { startOrgEvaluationPublishReceiverAsync } from './org_evaluation_publish_receiver';
import { verifyScopeDelegationEffects } from './org_evaluation_scope_effects';
import { verifyDelegationEffects } from './org_evaluation_delegation_effects';
import { unpublishedOrgSkillEvent } from './org_evaluation_skill_absence';
import { externalSkillReceiverInput, startExternalSkillReceiverAsync } from './org_evaluation_external_source';
import { vetToolInstallCandidateAsync } from './org_evaluation_external_effects';
import { startPrivateManagedBridgeAsync } from './org_evaluation_managed_bridge_parent';
import { stagePrivateManagedArtifact } from './org_evaluation_managed_artifact';
import { stagePinnedNpmRuntimeForEvaluation } from './managed_npm_runtime';
import { verifyPrivateManagedEffects } from './org_evaluation_managed_effects';
import type {
  EvaluationExecuteRequest,
  EvaluationMaterializeRequest,
  EvaluationMaterializedConfiguration,
  EvaluationParentRouteAttestation,
  EvaluationValidationHeldout,
  EvaluationWorkerExecution,
} from './org_evaluation_worker';

export interface EvaluationWorkerInput {
  candidateId: string;
  kind: OrgEvaluationProposalKind;
  targetRef: string;
  fixtureRoot: string;
  fixtureDb: string;
  fixtureConfig: string;
  workerRoot: string;
  enginePort: number;
  webhookPort?: number;
  publicationBaseURL?: string;
  publicationToken?: string;
  externalSource?: { url: string; sha256: string; contentSha256: string; receiverURL: string; token: string };
  managedTool?: { enabled: true };
  /** A request-scoped local relay which admits each provider request. */
  providerRelayUrl: string;
}

function isUnder(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return suffix !== '' && suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix);
}

function temporaryPath(path: string): boolean {
  const normalized = resolve(path);
  return isAbsolute(path) &&
    (isUnder('/private/tmp', normalized) || isUnder('/tmp', normalized) || isUnder('/var/folders', normalized));
}

type EvaluationLiveArtifactEntry = {
  source: string;
  artifact: string;
  sourceSha256: string;
  artifactSha256: string;
};

type EvaluationLiveBuildIdentity = {
  schemaVersion: 1;
  sourceRevision: string;
  entries: EvaluationLiveArtifactEntry[];
  forkSourceTree: string;
  forkBinarySha256: string;
  contentDigest: string;
};

const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;

function identityPathSegment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) &&
    !value.split('/').some((segment) => segment === '.' || segment === '..');
}

function identityRegularFile(path: string, root: string | null, label: string): string {
  const resolved = resolve(path);
  if (root && !isUnder(resolve(root), resolved)) throw new Error(`Live evaluation ${label} escapes its trusted root`);
  if (!existsSync(resolved)) throw new Error(`Live evaluation ${label} is missing: ${resolved}`);
  const stat = lstatSync(resolved);
  if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(resolved) !== resolved) {
    throw new Error(`Live evaluation ${label} is not a regular file: ${resolved}`);
  }
  return resolved;
}

function resolveRelativeArtifactDependency(artifact: string, specifier: string, artifactProjectRoot: string): string {
  const base = resolve(dirname(artifact), specifier);
  const candidates = specifier.endsWith('.js') || specifier.endsWith('.json')
    ? [base] : [`${base}.js`, join(base, 'index.js'), `${base}.json`];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return identityRegularFile(candidate, artifactProjectRoot, 'compiled dependency');
  }
  throw new Error(`Live evaluation compiled closure has a missing local dependency: ${specifier} from ${artifact}`);
}

function compiledArtifactClosure(artifactProjectRoot: string, entries: string[]): string[] {
  const closure = new Set<string>();
  const pending = [...entries];
  const localRequire = /\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
  while (pending.length) {
    const next = pending.pop()!;
    const artifact = identityRegularFile(next, artifactProjectRoot, 'compiled artifact');
    if (closure.has(artifact)) continue;
    closure.add(artifact);
    const content = readFileSync(artifact, 'utf8');
    localRequire.lastIndex = 0;
    for (let match = localRequire.exec(content); match; match = localRequire.exec(content)) {
      const dependency = resolveRelativeArtifactDependency(artifact, match[1], artifactProjectRoot);
      if (!closure.has(dependency)) pending.push(dependency);
    }
  }
  return [...closure].sort();
}

function parseEvaluationLiveBuildIdentity(bytes: Buffer): EvaluationLiveBuildIdentity {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('Live evaluation build identity is malformed'); }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || typeof parsed.sourceRevision !== 'string' ||
      !/^[a-f0-9]{40}$/.test(parsed.sourceRevision) || !Array.isArray(parsed.entries) ||
      typeof parsed.forkSourceTree !== 'string' || !/^[a-f0-9]{40}$/.test(parsed.forkSourceTree) ||
      typeof parsed.forkBinarySha256 !== 'string' || !hashPattern.test(parsed.forkBinarySha256) ||
      typeof parsed.contentDigest !== 'string' || !hashPattern.test(parsed.contentDigest)) {
    throw new Error('Live evaluation build identity is malformed');
  }
  const entries = parsed.entries.map((entry): EvaluationLiveArtifactEntry => {
    if (!isRecord(entry) || !identityPathSegment(entry.source) || !identityPathSegment(entry.artifact) ||
        !(entry.source.endsWith('.ts') && entry.artifact.endsWith('.js') ||
          entry.source.endsWith('.json') && entry.artifact.endsWith('.json')) ||
        typeof entry.sourceSha256 !== 'string' || !hashPattern.test(entry.sourceSha256) ||
        typeof entry.artifactSha256 !== 'string' || !hashPattern.test(entry.artifactSha256)) {
      throw new Error('Live evaluation build identity entry is malformed');
    }
    return { source: entry.source, artifact: entry.artifact, sourceSha256: entry.sourceSha256,
      artifactSha256: entry.artifactSha256 };
  }).sort((left, right) => left.artifact.localeCompare(right.artifact));
  if (!entries.length || new Set(entries.map((entry) => entry.artifact)).size !== entries.length ||
      new Set(entries.map((entry) => entry.source)).size !== entries.length) {
    throw new Error('Live evaluation build identity closure is malformed');
  }
  const identity: EvaluationLiveBuildIdentity = { schemaVersion: 1, sourceRevision: parsed.sourceRevision,
    entries, forkSourceTree: parsed.forkSourceTree, forkBinarySha256: parsed.forkBinarySha256,
    contentDigest: parsed.contentDigest };
  const expectedDigest = sha256(JSON.stringify({ sourceRevision: identity.sourceRevision,
    entries: identity.entries, forkSourceTree: identity.forkSourceTree,
    forkBinarySha256: identity.forkBinarySha256 }));
  if (identity.contentDigest !== expectedDigest) throw new Error('Live evaluation build identity content digest mismatch');
  return identity;
}

function sourceRevisionForLiveArtifact(apiRoot: string, override?: string): string {
  if (override !== undefined) {
    if (!/^[a-f0-9]{40}$/.test(override)) throw new Error('Live evaluation source revision is malformed');
    return override;
  }
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: resolve(apiRoot, '../..'), encoding: 'utf8', timeout: 10_000,
  }).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Live evaluation source revision is unavailable');
  return revision;
}

function forkSourceTreeForLiveArtifact(apiRoot: string, sourceRevision: string): string {
  const tree = execFileSync('git', ['rev-parse', `${sourceRevision}:apps/opencode_fork`], {
    cwd: resolve(apiRoot, '../..'), encoding: 'utf8', timeout: 10_000,
  }).trim();
  if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error('Live evaluation fork source tree is unavailable');
  return tree;
}

function assertCleanForkWorktreeForLiveArtifact(apiRoot: string): void {
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'apps/opencode_fork'], {
    cwd: resolve(apiRoot, '../..'), encoding: 'utf8', timeout: 10_000,
  }).trim();
  if (status) throw new Error('Live evaluation fork source has uncommitted changes');
}

function forkBinaryProvenanceVersion(sourceRevision: string, forkSourceTree: string): string {
  return `0.0.0-rhythm-${sourceRevision}-${forkSourceTree}`;
}

function forkBinaryProvenanceVersionForLiveArtifact(engineBinary: string): string {
  try {
    return execFileSync(engineBinary, ['--version'], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 1024,
    }).trim();
  } catch {
    throw new Error('Live evaluation fork binary provenance is unavailable');
  }
}

/** Gated live coverage requires a reviewed compiled closure, fork source tree, and fork binary. */
export function assertEvaluationLiveArtifactFreshness(input: {
  sourceRoot?: string;
  artifactRoot?: string;
  identityPath?: string;
  engineBinary?: string;
  sourceRevision?: string;
} = {}): string {
  const apiRoot = resolve(__dirname, '../..');
  const sourceRoot = resolve(input.sourceRoot ?? join(apiRoot, 'src', 'services'));
  const artifactRoot = resolve(input.artifactRoot ?? join(apiRoot, 'dist', 'services'));
  const sourceProjectRoot = dirname(sourceRoot);
  const artifactProjectRoot = dirname(artifactRoot);
  const identityPath = resolve(input.identityPath ?? join(artifactProjectRoot, 'org-evaluation-live-build-identity.json'));
  if (!input.engineBinary) throw new Error('Live evaluation requires the reviewed fork binary path');
  const identity = parseEvaluationLiveBuildIdentity(readFileSync(
    identityRegularFile(identityPath, artifactProjectRoot, 'build identity'),
  ));
  const sourceRevision = sourceRevisionForLiveArtifact(apiRoot, input.sourceRevision);
  if (identity.sourceRevision !== sourceRevision) {
    throw new Error('Live evaluation build identity source revision differs from reviewed source');
  }
  const forkSourceTree = forkSourceTreeForLiveArtifact(apiRoot, sourceRevision);
  if (identity.forkSourceTree !== forkSourceTree) {
    throw new Error('Live evaluation fork source tree differs from reviewed source');
  }
  const runtimeArtifact = identityRegularFile(join(artifactRoot, 'org_evaluation_runtime.js'),
    artifactProjectRoot, 'runtime artifact');
  const workerEntryArtifact = identityRegularFile(join(artifactRoot, 'org_evaluation_worker_entry.js'),
    artifactProjectRoot, 'worker entry artifact');
  const actualClosure = compiledArtifactClosure(artifactProjectRoot, [runtimeArtifact, workerEntryArtifact])
    .map((path) => relative(artifactProjectRoot, path)).sort();
  const expectedClosure = identity.entries.map((entry) => entry.artifact).sort();
  if (JSON.stringify(actualClosure) !== JSON.stringify(expectedClosure)) {
    throw new Error('Live evaluation compiled closure differs from build identity');
  }
  for (const entry of identity.entries) {
    const source = identityRegularFile(join(sourceProjectRoot, entry.source), sourceProjectRoot, 'reviewed source');
    const artifact = identityRegularFile(join(artifactProjectRoot, entry.artifact), artifactProjectRoot, 'compiled artifact');
    if (sha256(readFileSync(source)) !== entry.sourceSha256) {
      throw new Error(`Live evaluation source digest mismatch: ${entry.source}`);
    }
    if (sha256(readFileSync(artifact)) !== entry.artifactSha256) {
      throw new Error(`Live evaluation artifact digest mismatch: ${entry.artifact}`);
    }
  }
  const engineBinary = identityRegularFile(input.engineBinary, null, 'fork binary');
  if (sha256(readFileSync(engineBinary)) !== identity.forkBinarySha256) {
    throw new Error('Live evaluation fork binary digest mismatch');
  }
  if (forkBinaryProvenanceVersionForLiveArtifact(engineBinary) !==
      forkBinaryProvenanceVersion(sourceRevision, forkSourceTree)) {
    throw new Error('Live evaluation fork binary provenance differs from reviewed source');
  }
  assertCleanForkWorktreeForLiveArtifact(apiRoot);
  return runtimeArtifact;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function controlledFixtureCommand(): string[] {
  return [process.execPath, join(__dirname, 'org_evaluation_mcp_fixture.js')];
}

function matchesControlledFixtureCommand(value: unknown): boolean {
  const expected = controlledFixtureCommand();
  return Array.isArray(value) && value.length === expected.length &&
    value.every((part, index) => part === expected[index]);
}

/** Add only the second code-owned fixture process after fixture validation. */
function configureControlledFixtureServers(fixtureConfig: string): void {
  const configPath = join(fixtureConfig, 'opencode.json');
  if (lstatSync(configPath).isSymbolicLink()) throw new Error('Evaluation fixture config is a symlink');
  const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
  if (!isRecord(parsed) || !isRecord(parsed.mcp)) throw new Error('Evaluation fixture has no controlled MCP map');
  const mcp = parsed.mcp;
  const primary = mcp[CONTROLLED_EVALUATION_FIXTURE_SERVERS[0]];
  const control = mcp[CONTROLLED_EVALUATION_FIXTURE_SERVERS[1]];
  const isControlledEntry = (entry: unknown): boolean => isRecord(entry) && entry.type === 'local' &&
    matchesControlledFixtureCommand(entry.command);
  if (!isControlledEntry(primary) || (control !== undefined && !isControlledEntry(control))) {
    throw new Error('Evaluation fixture MCP command is not code-owned');
  }
  mcp[CONTROLLED_EVALUATION_FIXTURE_SERVERS[0]] = {
    type: 'local', command: controlledFixtureCommand(),
    environment: { RHYTHM_EVALUATION_FIXTURE_SERVER: CONTROLLED_EVALUATION_FIXTURE_SERVERS[0] },
  };
  mcp[CONTROLLED_EVALUATION_FIXTURE_SERVERS[1]] = {
    type: 'local', command: controlledFixtureCommand(),
    environment: { RHYTHM_EVALUATION_FIXTURE_SERVER: CONTROLLED_EVALUATION_FIXTURE_SERVERS[1] },
  };
  chmodSync(configPath, 0o600);
  try { writeFileSync(configPath, JSON.stringify(parsed), { mode: 0o600 }); }
  finally { chmodSync(configPath, 0o400); }
}

type ValidationHeldoutCapability = {
  server: typeof EVALUATION_HELDOUT_SERVER;
  tool: 'read_heldout';
  taskKey: string;
};

type HeldOutOracleBinding = {
  taskKey: string;
  /** This opaque value stays in the parent process and the held-out server closure. */
  oracle: string;
};

export interface EvaluationHeldOutOracleAuthority {
  acquire(jobId: string, taskKey: string): HeldOutOracleBinding;
  release(jobId: string, taskKey: string): void;
}

/** Retains one parent-memory oracle for the original/final arms of a frozen validation task. */
export function createEvaluationHeldOutOracleAuthority(): EvaluationHeldOutOracleAuthority {
  const bindings = new Map<string, HeldOutOracleBinding>();
  const keyFor = (jobId: string, taskKey: string): string => {
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(jobId) || !/^[a-zA-Z0-9_-]{1,64}$/.test(taskKey)) {
      throw new Error('Evaluation held-out oracle authority key is invalid');
    }
    return JSON.stringify([jobId, taskKey]);
  };
  return {
    acquire: (jobId, taskKey) => {
      const key = keyFor(jobId, taskKey);
      let binding = bindings.get(key);
      if (!binding) {
        binding = { taskKey, oracle: randomBytes(32).toString('base64url') };
        bindings.set(key, binding);
      }
      return binding;
    },
    release: (jobId, taskKey) => { bindings.delete(keyFor(jobId, taskKey)); },
  };
}

function validationHeldoutBinding(input: {
  jobId: string;
  phase: 'probe' | 'validation';
  role: 'original' | 'variant' | 'composition' | 'final';
  task: { key: string };
  validationCapability?: ValidationHeldoutCapability;
  authority: EvaluationHeldOutOracleAuthority;
}): HeldOutOracleBinding | null {
  if (input.phase !== 'validation') {
    if (input.validationCapability) throw new Error('Held-out capability is permitted only during final validation');
    return null;
  }
  const capability = input.validationCapability;
  if (!capability || input.role !== 'original' && input.role !== 'final' ||
      capability.server !== EVALUATION_HELDOUT_SERVER || capability.tool !== 'read_heldout' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(capability.taskKey) || capability.taskKey !== input.task.key) {
    throw new Error('Final validation requires the code-owned held-out capability');
  }
  return input.authority.acquire(input.jobId, capability.taskKey);
}

type RunningHeldOutFixture = {
  baseURL: string;
  port: number;
  /** Retained only by this parent-process object for local result scoring. */
  oracle: string;
  validationHeldout: ValidationHeldoutCapability;
  /** A parent-memory record of authenticated calls; never copied into worker inputs. */
  receipts(): EvaluationParentHeldOutReceipt[];
  configure(configPath: string): void;
  close(): Promise<void>;
};

function heldoutEngineVerifier(enginePort: number): EvaluationFixtureCallVerifier {
  if (!Number.isInteger(enginePort) || enginePort < 1024 || enginePort > 65535 ||
      [4001, 4002, 4096, 4098].includes(enginePort)) {
    throw new Error('Held-out fixture engine port is invalid or reserved');
  }
  let verifier: ReturnType<typeof createIsolatedTrustedMcpVerifier> | null = null;
  return {
    verify: async (value, expectedToolName, now, nonceScope) => {
      if (!verifier) {
        const response = await fetch(`http://127.0.0.1:${enginePort}/global/rhythm/security-key`, {
          headers: { accept: 'application/json' }, signal: AbortSignal.timeout(2_000),
        });
        if (!response.ok) throw new Error('Held-out fixture could not read the private engine security key');
        verifier = createIsolatedTrustedMcpVerifier(await response.json());
      }
      return verifier.verify(value, expectedToolName, now, nonceScope);
    },
    dispose: () => verifier?.dispose(),
  };
}

function configureHeldOutFixtureServer(configPath: string, baseURL: string): void {
  if (lstatSync(configPath).isSymbolicLink()) throw new Error('Evaluation held-out config is a symlink');
  const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
  if (!isRecord(parsed) || !isRecord(parsed.mcp) || Object.hasOwn(parsed.mcp, EVALUATION_HELDOUT_SERVER)) {
    throw new Error('Evaluation held-out config cannot be injected safely');
  }
  let endpoint: URL;
  try { endpoint = new URL(baseURL); }
  catch { throw new Error('Evaluation held-out endpoint is invalid'); }
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port ||
      endpoint.pathname !== '/mcp' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password ||
      [4000, 4001, 4002, 4096, 4098].includes(Number(endpoint.port))) {
    throw new Error('Evaluation held-out endpoint is not privately bound');
  }
  parsed.mcp[EVALUATION_HELDOUT_SERVER] = { type: 'remote', url: baseURL, oauth: false };
  chmodSync(configPath, 0o600);
  try { writeFileSync(configPath, JSON.stringify(parsed), { mode: 0o600 }); }
  finally { chmodSync(configPath, 0o600); }
}

async function requestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    if (bytes > 65_536) throw new Error('Held-out MCP request exceeds its size bound');
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendMcpJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function serveHeldOutMcpRequest(fixture: OrgEvaluationMcpFixture,
  request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/mcp') {
    response.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' });
    response.end();
    return;
  }
  try {
    const parsed = JSON.parse(await requestBody(request)) as unknown;
    if (!isRecord(parsed)) {
      sendMcpJson(response, 400, { jsonrpc: '2.0', id: null,
        error: { code: -32600, message: 'Invalid MCP request' } });
      return;
    }
    const result = await fixture.handle(parsed);
    if (result === null) {
      response.writeHead(202, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    sendMcpJson(response, 200, result);
  } catch {
    sendMcpJson(response, 400, { jsonrpc: '2.0', id: null,
      error: { code: -32700, message: 'Held-out MCP request failed' } });
  }
}

/** A parent-owned, loopback-only fixture whose oracle is never serialized into worker inputs. */
export async function startEvaluationHeldOutFixtureAsync(input: {
  workerRoot: string;
  jobId: string;
  taskKey: string;
  oracle?: string;
  enginePort?: number;
  verifier?: EvaluationFixtureCallVerifier;
}): Promise<RunningHeldOutFixture> {
  if (!temporaryPath(input.workerRoot) || !existsSync(input.workerRoot) ||
      lstatSync(input.workerRoot).isSymbolicLink() || !/^[A-Za-z0-9._:-]{1,256}$/.test(input.jobId) ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(input.taskKey)) {
    throw new Error('Evaluation held-out fixture requires a private worker root and frozen task key');
  }
  const oracle = input.oracle ?? randomBytes(32).toString('base64url');
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(oracle)) throw new Error('Evaluation held-out oracle is invalid');
  const verifier = input.verifier ?? heldoutEngineVerifier(input.enginePort ?? NaN);
  const receipts: EvaluationParentHeldOutReceipt[] = [];
  const fixture = new OrgEvaluationMcpFixture(input.workerRoot, EVALUATION_HELDOUT_SERVER, {
    heldout: { taskKey: input.taskKey, oracle }, verifier,
    onHeldoutCall: (receipt) => receipts.push({ jobId: input.jobId, ...receipt }),
  });
  const server = createServer((request, response) => {
    void serveHeldOutMcpRequest(fixture, request, response);
  });
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', resolveListen);
    });
    const address = server.address();
    if (!address || typeof address === 'string' || !Number.isInteger(address.port)) {
      throw new Error('Evaluation held-out fixture listener is unavailable');
    }
    const baseURL = `http://127.0.0.1:${address.port}/mcp`;
    let closed = false;
    return {
      baseURL, port: address.port, oracle,
      validationHeldout: { server: EVALUATION_HELDOUT_SERVER, tool: 'read_heldout', taskKey: input.taskKey },
      receipts: () => receipts.map((receipt) => ({ ...receipt })),
      configure: (configPath) => configureHeldOutFixtureServer(configPath, baseURL),
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => error ? rejectClose(error) : resolveClose());
          });
        } finally { verifier.dispose?.(); }
      },
    };
  } catch (error) {
    verifier.dispose?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw error;
  }
}

/** Reject unsafe inputs before spawning anything. The worker rechecks real paths and file modes. */
export function assertEvaluationWorkerInput(input: EvaluationWorkerInput): void {
  if (!input.candidateId || !input.targetRef || !temporaryPath(input.fixtureRoot) ||
      !temporaryPath(input.workerRoot) ||
      !isUnder(resolve(input.fixtureRoot), resolve(input.fixtureDb)) ||
      !isUnder(resolve(input.fixtureRoot), resolve(input.fixtureConfig)) ||
      isUnder(resolve(input.workerRoot), resolve(input.fixtureRoot)) ||
      isUnder(resolve(input.fixtureRoot), resolve(input.workerRoot))) {
    throw new Error('Evaluation fixture and worker paths must be distinct temporary roots');
  }
  if (!Number.isInteger(input.enginePort) || input.enginePort < 1024 || input.enginePort > 65535 ||
      [4001, 4002, 4096].includes(input.enginePort)) {
    throw new Error('Evaluation engine port is invalid or reserved');
  }
  if (input.webhookPort !== undefined && (!Number.isInteger(input.webhookPort) ||
      input.webhookPort < 60001 || input.webhookPort > 63999 || input.webhookPort === input.enginePort)) {
    throw new Error('Evaluation webhook port is invalid or reserved');
  }
  if (input.publicationBaseURL) {
    const publication = new URL(input.publicationBaseURL);
    if (publication.protocol !== 'http:' || publication.hostname !== '127.0.0.1' ||
        !publication.port || publication.pathname !== '/' || publication.search || publication.hash ||
        !input.publicationToken || input.publicationToken.length < 32 ||
        Number(publication.port) === input.enginePort ||
        Number(publication.port) === input.webhookPort ||
        [4000, 4001, 4002, 4096, 4098].includes(Number(publication.port))) {
      throw new Error('Evaluation publication receiver is not privately bound');
    }
  }
  if (input.externalSource) {
    const external = new URL(input.externalSource.receiverURL);
    if (external.protocol !== 'http:' || external.hostname !== '127.0.0.1' ||
        !external.port || external.pathname !== '/' || external.search || external.hash ||
        input.externalSource.token.length < 32 ||
        !/^[a-f0-9]{64}$/.test(input.externalSource.sha256) ||
        !/^[a-f0-9]{64}$/.test(input.externalSource.contentSha256) ||
        Number(external.port) === input.enginePort ||
        [4000, 4001, 4002, 4096, 4098].includes(Number(external.port))) {
      throw new Error('Evaluation external source receiver is not privately bound');
    }
  }
  let relay: URL;
  try { relay = new URL(input.providerRelayUrl); }
  catch { throw new Error('Evaluation provider relay URL is invalid'); }
  if (relay.protocol !== 'http:' || relay.hostname !== '127.0.0.1' || !relay.port ||
      relay.username || relay.password ||
      !/^\/agent-org-proposals\/evaluations\/provider\/[A-Za-z0-9_-]+\/v1$/.test(relay.pathname) ||
      relay.search || relay.hash || Number(relay.port) === input.enginePort ||
      Number(relay.port) === input.webhookPort ||
      [4000, 4001, 4002, 4096, 4098].includes(Number(relay.port))) {
    throw new Error('Evaluation provider relay must be a distinct local endpoint');
  }
}

function inspectFixtureTree(path: string): void {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
    throw new Error('Evaluation fixture contains a symlink or unsupported file');
  }
  if (entry.isDirectory()) {
    for (const child of readdirSync(path)) inspectFixtureTree(join(path, child));
  } else if (entry.mode & 0o222) {
    throw new Error('Evaluation fixture input must be read-only');
  }
}

export interface PreparedEvaluationWorkerFilesystem {
  homePath: string;
  dbPath: string;
  configPath: string;
  workspacePath: string;
}

/**
 * The child gets a private copy of a sanitized fixture. Its writable state is
 * never shared with another arm or the parent API. The engine starts only
 * after this function returns successfully.
 */
export function prepareEvaluationWorkerFilesystem(input: EvaluationWorkerInput): PreparedEvaluationWorkerFilesystem {
  assertEvaluationWorkerInput(input);
  if (existsSync(input.workerRoot)) throw new Error('Evaluation worker root already exists');
  inspectFixtureTree(input.fixtureDb);
  inspectFixtureTree(input.fixtureConfig);
  const root = realpathSync(input.fixtureRoot);
  if (!temporaryPath(root) || !isUnder(root, realpathSync(input.fixtureDb)) ||
      !isUnder(root, realpathSync(input.fixtureConfig))) {
    throw new Error('Evaluation fixture resolved outside its approved root');
  }
  const configFile = join(input.fixtureConfig, 'opencode.json');
  const parsed = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  const mcp = parsed.mcp;
  if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp) || !Object.keys(mcp).length ||
      Object.values(mcp).some((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
        const candidate = value as Record<string, unknown>;
        return candidate.type !== 'local' || !Array.isArray(candidate.command) ||
          !candidate.command.length || !candidate.command.every((part) => typeof part === 'string' && part.length > 0);
      })) {
    throw new Error('Evaluation fixture requires a safe local-command MCP map');
  }
  const homePath = join(input.workerRoot, 'home');
  const dbPath = join(input.workerRoot, 'rhythm.db');
  const configPath = join(homePath, '.config', 'opencode');
  const workspacePath = join(input.workerRoot, 'workspace');
  mkdirSync(configPath, { recursive: true, mode: 0o700 });
  mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
  mkdirSync(join(input.workerRoot, 'mcp-roles'), { recursive: true, mode: 0o700 });
  copyFileSync(input.fixtureDb, dbPath);
  cpSync(input.fixtureConfig, configPath, { recursive: true, force: false, errorOnExist: false });
  chmodSync(dbPath, 0o600);
  chmodSync(join(configPath, 'opencode.json'), 0o600);
  // Candidate appliers rewrite managed skills in this private copy. The
  // frozen fixture inputs and other copied content keep their original modes.
  const skillsPath = join(configPath, 'skills');
  if (lstatSync(skillsPath, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(skillsPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(skillsPath, entry.name, 'SKILL.md');
      if (lstatSync(skillPath, { throwIfNoEntry: false })?.isFile()) chmodSync(skillPath, 0o600);
    }
  }
  return { homePath, dbPath, configPath, workspacePath };
}

/** Never inherit the parent API's account, production, or provider credentials. */
export function buildEvaluationWorkerEnvironment(
  input: EvaluationWorkerInput,
  prepared: PreparedEvaluationWorkerFilesystem,
  engineBinary: string,
  relayToken: string,
  managedBridge?: { baseURL: string; token: string },
  privateNpm?: { npmRoot: string; treeSha256: string },
): NodeJS.ProcessEnv {
  assertEvaluationWorkerInput(input);
  if (!temporaryPath(engineBinary) || !engineBinary.endsWith('/opencode') || !relayToken) {
    throw new Error('Evaluation requires a pinned temporary engine and an ephemeral relay token');
  }
  if (!isUnder(resolve(input.workerRoot), resolve(prepared.homePath)) ||
      !isUnder(resolve(input.workerRoot), resolve(prepared.dbPath)) ||
      !isUnder(resolve(input.workerRoot), resolve(prepared.configPath)) ||
      !isUnder(resolve(input.workerRoot), resolve(prepared.workspacePath))) {
    throw new Error('Evaluation worker paths escaped the private root');
  }
  if (privateNpm && (input.kind !== 'tool-install' ||
      resolve(privateNpm.npmRoot) !== join(resolve(input.workerRoot), 'npm-runtime') ||
      !/^[a-f0-9]{64}$/.test(privateNpm.treeSha256))) {
    throw new Error('Evaluation npm runtime is outside the private tool worker');
  }
  return {
    PATH: process.env.PATH,
    HOME: prepared.homePath,
    TMPDIR: join(input.workerRoot, 'tmp'),
    XDG_CONFIG_HOME: join(prepared.homePath, '.config'),
    XDG_DATA_HOME: join(prepared.homePath, '.local', 'share'),
    XDG_CACHE_HOME: join(prepared.homePath, '.cache'),
    DB_CLIENT: 'sqlite',
    DB_PATH: prepared.dbPath,
    OPENCODE_CONFIG_DIR: prepared.configPath,
    RHYTHM_OPENCODE_CONFIG_PATH: join(prepared.configPath, 'opencode.json'),
    OPENCODE_DB: join(input.workerRoot, 'opencode.db'),
    MCP_ROLES_DIR: join(input.workerRoot, 'mcp-roles'),
    RHYTHM_OPENCODE_BIN: engineBinary,
    RHYTHM_OPENCODE_ENGINE_PORT: String(input.enginePort),
    OPENCODE_DISABLE_SHARE: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    RHYTHM_OPTIMIZER_MODE: 'shadow',
    RHYTHM_EVALUATION_WORKER: '1',
    RHYTHM_EVALUATION_PROVIDER_RELAY_URL: input.providerRelayUrl,
    RHYTHM_EVALUATION_PROVIDER_RELAY_TOKEN: relayToken,
    ...(input.webhookPort ? { RHYTHM_EVALUATION_WEBHOOK_PORT: String(input.webhookPort) } : {}),
    ...(input.publicationBaseURL ? {
      PROD_API_URL: input.publicationBaseURL,
      PROD_AUTH_TOKEN: input.publicationToken,
      RHYTHM_EVALUATION_PUBLICATION_URL: input.publicationBaseURL,
    } : {}),
    ...(managedBridge ? {
      RHYTHM_EVALUATION_MANAGED_RECEIVER_URL: managedBridge.baseURL,
      RHYTHM_EVALUATION_MANAGED_RECEIVER_TOKEN: managedBridge.token,
      RHYTHM_MANAGED_CONTEXT_EXPORTS: '1',
      RHYTHM_EVALUATION_MCP_DIST: resolve(__dirname, '../../../mcp_server/dist'),
      RHYTHM_TOOL_ARTIFACT_ROOT: join(input.workerRoot, 'artifacts'),
      RHYTHM_MANAGED_TOOL_ROOT: join(input.workerRoot, 'managed-tools'),
    } : {}),
    ...(privateNpm ? {
      RHYTHM_EVALUATION_WORKER_ROOT: input.workerRoot,
      RHYTHM_EVALUATION_NPM_ROOT: privateNpm.npmRoot,
      RHYTHM_EVALUATION_NPM_TREE_SHA256: privateNpm.treeSha256,
    } : {}),
    ...(input.externalSource ? {
      RHYTHM_EVALUATION_EXTERNAL_SOURCE_URL: input.externalSource.url,
      RHYTHM_EVALUATION_EXTERNAL_SOURCE_SHA256: input.externalSource.sha256,
      RHYTHM_EVALUATION_EXTERNAL_SOURCE_CONTENT_SHA256: input.externalSource.contentSha256,
      RHYTHM_EVALUATION_EXTERNAL_RECEIVER_URL: input.externalSource.receiverURL,
      RHYTHM_EVALUATION_EXTERNAL_RECEIVER_TOKEN: input.externalSource.token,
    } : {}),
  };
}

function policyString(path: string): string {
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * The worker and its engine inherit a macOS sandbox that denies user/temp
 * reads outside pinned program roots, all external writes, and non-lease
 * network destinations. Node requires system reads to remain available.
 */
export function evaluationSandboxPolicy(input: {
  workerRoot: string; programRoots: string[]; enginePort: number; relayPort: number;
  webhookPort?: number; publicationPort?: number; externalSourcePort?: number; managedPort?: number;
  heldoutPort?: number;
  pinnedBinary?: string;
}): string {
  if (!temporaryPath(input.workerRoot) || input.programRoots.length === 0 ||
      !Number.isInteger(input.enginePort) || !Number.isInteger(input.relayPort)) {
    throw new Error('Evaluation sandbox roots are invalid');
  }
  if (input.heldoutPort !== undefined && (!Number.isInteger(input.heldoutPort) ||
      input.heldoutPort < 1024 || input.heldoutPort > 65_535 ||
      input.heldoutPort === input.enginePort || input.heldoutPort === input.relayPort ||
      [4000, 4001, 4002, 4096, 4098].includes(input.heldoutPort))) {
    throw new Error('Evaluation held-out port is invalid or reserved');
  }
  if (input.pinnedBinary &&
      (input.pinnedBinary !== join(realpathSync(input.workerRoot), 'opencode') ||
        !lstatSync(input.pinnedBinary).isFile() ||
        realpathSync(input.pinnedBinary) !== input.pinnedBinary))
    throw Error('Pinned engine binary is not an owned regular file');
  const readable = [
    '/usr', '/System', '/Library', '/private/etc', '/dev',
    realpathSync(input.workerRoot),
    ...input.programRoots.flatMap((path) => [resolve(path), realpathSync(path)]),
  ];
  const ancestorPaths = new Set<string>();
  for (const path of readable) {
    let parent = dirname(path);
    while (parent !== '/' && !ancestorPaths.has(parent)) {
      ancestorPaths.add(parent);
      parent = dirname(parent);
    }
  }
  return [
    '(version 1)',
    // Node's native os binding aborts under macOS deny-default profiles even
    // when its known file/system services are explicitly allowed. Keep system
    // reads available, but deny user/temp trees and every external write or
    // network destination, then reopen only the worker and exact ports.
    '(allow default)',
    '(deny file-read* (subpath "/Users"))',
    '(deny file-read* (subpath "/private/tmp"))',
    '(deny file-read* (subpath "/tmp"))',
    '(deny file-read* (subpath "/Volumes"))',
    '(deny file-read* (subpath "/private/var/folders"))',
    '(deny file-write*)',
    '(deny network*)',
    '(deny process-info*)',
    '(deny signal)',
    '(deny mach-lookup)',
    '(deny mach-task*)',
    '(deny iokit*)',
    '(deny appleevent-send)',
    '(allow file-read* (literal "/Users"))',
    '(allow file-read* (literal "/private/tmp"))',
    '(allow file-read* (literal "/tmp"))',
    '(allow file-read* (literal "/private/var/folders"))',
    ...[...ancestorPaths].map((path) => `(allow file-read* (literal ${policyString(path)}))`),
    ...readable.flatMap((path) => lstatSync(path).isDirectory()
      ? [`(allow file-read* (literal ${policyString(path)}))`,
        `(allow file-read* (subpath ${policyString(path)}))`]
      : [`(allow file-read* (literal ${policyString(path)}))`]),
    `(allow file-write* (subpath ${policyString(realpathSync(input.workerRoot))}))`,
    ...(input.pinnedBinary ? [
      `(deny file-write* (literal ${policyString(input.pinnedBinary)}))`,
    ] : []),
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow process-info* (target self))',
    '(allow process-info* (target children))',
    '(allow signal (target self))',
    '(allow signal (target children))',
    `(allow network-outbound (remote ip "localhost:${input.relayPort}"))`,
    `(allow network-outbound (remote ip "localhost:${input.enginePort}"))`,
    `(allow network-inbound (local ip "localhost:${input.enginePort}"))`,
    ...(input.webhookPort ? [
      `(allow network-outbound (remote ip "localhost:${input.webhookPort}"))`,
      `(allow network-inbound (local ip "localhost:${input.webhookPort}"))`,
    ] : []),
    ...(input.publicationPort ? [
      `(allow network-outbound (remote ip "localhost:${input.publicationPort}"))`,
    ] : []),
    ...(input.externalSourcePort ? [
      `(allow network-outbound (remote ip "localhost:${input.externalSourcePort}"))`,
    ] : []),
    ...(input.managedPort ? [`(allow network-outbound (remote ip \"localhost:${input.managedPort}\"))`] : []),
    ...(input.heldoutPort ? [`(allow network-outbound (remote ip \"localhost:${input.heldoutPort}\"))`] : []),
  ].join('\n');
}

interface EvaluationSandboxRunInput {
  worker: EvaluationWorkerInput;
  request: Omit<EvaluationMaterializeRequest, 'dbPath' | 'workerRoot'>;
  engineBinary: string;
  relayToken: string;
  /** Runtime-only; never copied into config, workspace, environment, or worker JSON. */
  heldout?: { jobId: string; taskKey: string; oracle: string };
  timeoutMs?: number;
  managedToolVetting?: import('./org_evaluation_external_effects').ToolInstallEvaluationVettingReceipt;
}

interface EvaluationSandboxExecuteInput extends EvaluationSandboxRunInput {
  execution: Omit<EvaluationExecuteRequest,
    keyof EvaluationMaterializeRequest | 'workspacePath'>;
}

type EvaluationWorkerChildRequest = EvaluationMaterializeRequest |
  (EvaluationExecuteRequest & { mode: 'execute' });

type PendingParentRouteAttestation = {
  jobId: string;
  taskKey: string;
  token: string;
  route: EvaluationParentRouteAttestation['route'];
};

function expectedEvaluationRoute(request: Pick<EvaluationMaterializeRequest, 'kind' | 'baseline'>): EvaluationParentRouteAttestation['route'] {
  const routed = request.kind === 'create-recipe' || request.kind === 'refine-recipe' ||
    request.kind === 'refine-task' || request.kind === 'webhook-wiring';
  if (!routed) return 'root';
  return request.baseline && (request.kind === 'create-recipe' || request.kind === 'webhook-wiring')
    ? 'absent' : 'routed';
}

/** Decode one capability-gated worker route event from the parent-private fd 3. */
function parentRouteAttestationFromPipe(value: string,
  expected: PendingParentRouteAttestation): EvaluationParentRouteAttestation {
  if (!value.endsWith('\n') || value.slice(0, -1).includes('\n') || Buffer.byteLength(value) > 4096) {
    throw new Error('Evaluation route attestation is malformed');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(value.slice(0, -1)); }
  catch { throw new Error('Evaluation route attestation is malformed'); }
  if (!isRecord(parsed) || parsed.type !== 'selected-route' || parsed.token !== expected.token ||
      parsed.taskKey !== expected.taskKey || parsed.route !== expected.route || !hash64(parsed.outputHash) ||
      (parsed.route === 'absent'
        ? parsed.sessionId !== null
        : typeof parsed.sessionId !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(parsed.sessionId))) {
    throw new Error('Evaluation route attestation is malformed');
  }
  const sessionId = parsed.sessionId as string | null;
  return { jobId: expected.jobId, taskKey: expected.taskKey, route: expected.route,
    sessionId, outputHash: parsed.outputHash };
}

/** Build the complete serialized parent-to-worker request without any runtime-only oracle state. */
export function buildEvaluationWorkerRequest(input: {
  request: Omit<EvaluationMaterializeRequest, 'dbPath' | 'workerRoot'>;
  prepared: Pick<PreparedEvaluationWorkerFilesystem, 'dbPath' | 'workspacePath'>;
  workerRoot: string;
  managedToolVetting?: import('./org_evaluation_external_effects').ToolInstallEvaluationVettingReceipt;
  execution?: Omit<EvaluationExecuteRequest, keyof EvaluationMaterializeRequest | 'workspacePath'>;
  validationHeldout?: EvaluationValidationHeldout;
}): EvaluationWorkerChildRequest {
  const base: EvaluationMaterializeRequest = {
    ...input.request, dbPath: input.prepared.dbPath, workerRoot: input.workerRoot,
    workspacePath: input.prepared.workspacePath, managedToolVetting: input.managedToolVetting,
  };
  if (!input.execution) return base;
  return {
    ...base, ...input.execution,
    ...(input.validationHeldout ? { validationHeldout: input.validationHeldout } : {}),
    workspacePath: input.prepared.workspacePath,
    mode: 'execute',
  };
}

function cleanupUncertain(message: string, cause?: unknown): Error & { evaluationCleanupUncertain: true } {
  return Object.assign(new Error(message, { cause }), { evaluationCleanupUncertain: true as const });
}

/** The parent alone writes this directory; sandboxed workers cannot clear pending custody. */
function evaluationLifecycleDirectory(): string | null {
  const path = process.env.RHYTHM_EVALUATION_LIFECYCLE_DIR;
  if (!path) return null;
  const info = lstatSync(path);
  if (!temporaryPath(path) || info.isSymbolicLink() || !info.isDirectory() ||
      realpathSync(path) !== resolve(path) || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700)
    throw cleanupUncertain('Evaluation lifecycle directory is not private and owned');
  return path;
}

export function beginEvaluationLifecycle(workerRoot: string): { complete(): void } {
  const directory = evaluationLifecycleDirectory();
  if (!directory) return { complete() {} };
  if (isUnder(resolve(workerRoot), directory) || resolve(workerRoot) === directory)
    throw cleanupUncertain('Evaluation lifecycle directory is worker writable');
  const path = join(directory, `lifecycle-${randomUUID()}.json`);
  const record = { schemaVersion: 1, workerRoot: resolve(workerRoot), status: 'pending' };
  writeFileSync(path, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  return { complete() {
    // A partial write or process death remains invalid/pending to the supervisor.
    writeFileSync(path, JSON.stringify({ ...record, status: 'complete' }) + '\n', { mode: 0o600 });
  } };
}

/** Outer live-test finally blocks must call this before deleting an arm's base root. */
export function assertEvaluationLifecyclesClosed(root: string): void {
  const directory = evaluationLifecycleDirectory();
  if (!directory) return;
  for (const name of readdirSync(directory)) {
    if (name !== 'runner.json' && !/^lifecycle-[a-f0-9-]+\.json$/.test(name))
      throw cleanupUncertain('Evaluation lifecycle record name is invalid');
    const path = join(directory, name);
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600)
      throw cleanupUncertain('Evaluation lifecycle record is not private and owned');
    let record: { schemaVersion?: unknown; workerRoot?: unknown; status?: unknown };
    try { record = JSON.parse(readFileSync(path, 'utf8')); }
    catch { throw cleanupUncertain('Evaluation lifecycle record is unreadable'); }
    if (record.schemaVersion !== 1 || !['pending', 'complete'].includes(record.status as string))
      throw cleanupUncertain('Evaluation lifecycle record is malformed');
    // The loan runner remains pending until these test finally blocks return.
    if (name === 'runner.json') continue;
    if (typeof record.workerRoot !== 'string' || resolve(record.workerRoot) !== record.workerRoot)
      throw cleanupUncertain('Evaluation lifecycle worker root is malformed');
    if (record.status === 'pending' && (resolve(root) === record.workerRoot || isUnder(resolve(root), record.workerRoot)))
      throw cleanupUncertain('Evaluation child shutdown unconfirmed; retain worker files');
  }
}

function workerShutdownGroups(output: string, token: string): number[] {
  if (!output.endsWith('\n') || Buffer.byteLength(output) > 2048)
    throw cleanupUncertain('Evaluation shutdown protocol is malformed');
  const lines = output.slice(0, -1).split('\n');
  if (lines.length > 17) throw cleanupUncertain('Evaluation shutdown protocol exceeded its record limit');
  const groups = new Set<number>();
  try {
    const acknowledgement: unknown = JSON.parse(lines.pop()!);
    if (!isRecord(acknowledgement) || Object.keys(acknowledgement).length !== 2 ||
        acknowledgement.token !== token || acknowledgement.closed !== true) throw Error('missing acknowledgement');
    for (const line of lines) {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value) || Object.keys(value).length !== 1 ||
          !Number.isSafeInteger(value.engineProcessGroup) || Number(value.engineProcessGroup) <= 1)
        throw Error('invalid engine group');
      groups.add(Number(value.engineProcessGroup));
      if (groups.size > 8) throw Error('too many engine groups');
    }
  } catch (cause) { throw cleanupUncertain('Evaluation engine shutdown acknowledgement unavailable; retain worker files', cause); }
  return [...groups];
}

/** The unsandboxed parent can see reparented MCP children; a worker cannot. */
async function awaitEvaluationEngineGroupsVacant(groups: readonly number[]): Promise<void> {
  if (!groups.length) return;
  const deadline = Date.now() + 10_000;
  for (let attempt = 0; attempt <= 50; attempt++) {
    let output: string;
    try { output = execFileSync('/bin/ps', ['-axo', 'pid=,pgid='],
      { encoding: 'utf8', timeout: Math.max(1, Math.min(1000, deadline - Date.now())), maxBuffer: 2 * 1024 * 1024 }); }
    catch (cause) { throw cleanupUncertain('Evaluation engine group inspection failed; retain worker files', cause); }
    const rows = output.trim().split('\n');
    if (!output.trim() || rows.some(line => !/^\s*\d+\s+\d+\s*$/.test(line)))
      throw cleanupUncertain('Evaluation engine group inspection is malformed');
    const present = new Set(rows.map(line => Number(line.trim().split(/\s+/)[1])));
    if (!groups.some(group => present.has(group))) return;
    if (attempt === 50 || Date.now() >= deadline) break;
    await new Promise<void>(done => setTimeout(done, Math.min(200, deadline - Date.now())));
  }
  throw cleanupUncertain('Evaluation engine process group remains occupied; retain worker files');
}

/** Observe the exact child handle; never discover or signal a port holder or process group. */
export function runEvaluationWorkerChildAsync(child: ChildProcess, request: unknown, options: {
  shutdownToken: string; timeoutMs: number; bindWorker?: (pid: number) => Promise<void>;
}): Promise<{ stdout: string; routeAttestationOutput: string }> {
  return new Promise((resolveResult, rejectResult) => {
    let stdout = '', stderr = '', routeAttestationOutput = '', shutdownOutput = '';
    let failure: Error | undefined, closed = false, settled = false;
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout); if (closeDeadline) clearTimeout(closeDeadline);
      for (const signal of signals) process.off(signal, interrupt);
      if (error) rejectResult(error); else resolveResult({ stdout, routeAttestationOutput });
    };
    const abort = (error: Error): void => {
      if (failure || settled) return;
      failure = error;
      if (!closed) {
        closeDeadline = setTimeout(() => finish(cleanupUncertain('Evaluation worker close unconfirmed; retain worker files', error)), 20_000);
        try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT'); }
        catch (cause) { failure = cleanupUncertain('Evaluation worker interrupt failed', cause); }
      }
    };
    const interrupt = (): void => abort(new Error('Evaluation worker interrupted'));
    const timeout = setTimeout(() => abort(new Error('Evaluation worker timed out')),
      Math.min(options.timeoutMs, 120_000));
    for (const signal of signals) process.on(signal, interrupt);
    child.on('error', error => abort(error));
    child.on('close', (code, signal) => {
      closed = true;
      if (settled) return;
      if (closeDeadline) clearTimeout(closeDeadline);
      // Spawn failure with no PID proves that no worker (and hence no engine) ran.
      if (!child.pid && failure) { finish(failure); return; }
      void (async () => {
        const groups = workerShutdownGroups(shutdownOutput, options.shutdownToken);
        await awaitEvaluationEngineGroupsVacant(groups);
        if (failure) { finish(failure); return; }
        if (code !== 0) {
          finish(new Error(`Evaluation sandbox failed (${code}, ${signal ?? 'no-signal'}): ${stderr.slice(-2000)}`)); return;
        }
        finish();
      })().catch(error => finish(error));
    });
    child.stdout?.on('data', (bytes: Buffer) => {
      stdout = (stdout + bytes.toString('utf8')).slice(0, 256_001);
      if (stdout.length > 256_000) abort(new Error('Evaluation worker output limit exceeded'));
    });
    child.stderr?.on('data', (bytes: Buffer) => {
      stderr = (stderr + bytes.toString('utf8')).slice(0, 256_001);
      if (stderr.length > 256_000) abort(new Error('Evaluation worker error output limit exceeded'));
    });
    child.stdio[3]?.on('data', (bytes: Buffer) => {
      routeAttestationOutput = (routeAttestationOutput + bytes.toString('utf8')).slice(0, 4097);
      if (Buffer.byteLength(routeAttestationOutput) > 4096) abort(new Error('Evaluation route attestation limit exceeded'));
    });
    child.stdio[4]?.on('data', (bytes: Buffer) => {
      shutdownOutput = (shutdownOutput + bytes.toString('utf8')).slice(0, 2049);
      if (Buffer.byteLength(shutdownOutput) > 2048) abort(new Error('Evaluation shutdown acknowledgement limit exceeded'));
    });
    if (!child.stdin || !child.stdout || !child.stderr || !child.stdio[3] || !child.stdio[4]) {
      abort(new Error('Evaluation worker private channels are unavailable')); return;
    }
    child.stdin.on?.('error', error => abort(error));
    const send = (): void => {
      if (failure || settled) return;
      if (closed || child.exitCode !== null || child.signalCode !== null || child.stdin!.destroyed) {
        abort(new Error('Evaluation worker exited before request delivery')); return;
      }
      try { child.stdin!.end(JSON.stringify({ ...(request as object), shutdownToken: options.shutdownToken })); }
      catch (error) { abort(error as Error); }
    };
    if (options.bindWorker) {
      if (!child.pid) { abort(new Error('Private worker PID unavailable')); return; }
      void options.bindWorker(child.pid).then(send).catch(error => abort(error));
    } else send();
  });
}

/** Materialize with the production validator/applier inside a disposable child. */
export function materializeCandidateInSandboxAsync(input: EvaluationSandboxRunInput): Promise<EvaluationMaterializedConfiguration>;
export function materializeCandidateInSandboxAsync(input: EvaluationSandboxExecuteInput): Promise<EvaluationWorkerExecution>;
export async function materializeCandidateInSandboxAsync(
  input: EvaluationSandboxRunInput | EvaluationSandboxExecuteInput,
): Promise<EvaluationMaterializedConfiguration | EvaluationWorkerExecution> {
  const prepared = prepareEvaluationWorkerFilesystem(input.worker);
  mkdirSync(join(input.worker.workerRoot, 'tmp'), { mode: 0o700 });
  const sourceBinary = realpathSync(input.engineBinary);
  if (!lstatSync(sourceBinary).isFile()) throw new Error('Evaluation engine source is not a regular file');
  const pinnedBinary = join(input.worker.workerRoot, 'opencode');
  const sourceHash = createHash('sha256').update(readFileSync(sourceBinary)).digest('hex');
  copyFileSync(sourceBinary, pinnedBinary);
  chmodSync(pinnedBinary, 0o500);
  if (createHash('sha256').update(readFileSync(pinnedBinary)).digest('hex') !== sourceHash) {
    throw new Error('Evaluation engine binary changed while staging');
  }
  let privateNpm: { npmRoot: string; treeSha256: string } | undefined;
  if (input.worker.kind === 'tool-install' && !input.request.baseline) {
    if (!input.request.changeJson || !input.managedToolVetting ||
        input.managedToolVetting.status !== 'observed')
      throw new Error('Private tool materialization lacks exact Docker vetting');
    stagePrivateManagedArtifact({ workerRoot: input.worker.workerRoot,
      changeJson: input.request.changeJson });
    privateNpm = stagePinnedNpmRuntimeForEvaluation(input.worker.workerRoot);
  }
  const lifecycle = beginEvaluationLifecycle(input.worker.workerRoot);
  let cleanupCertain = true;
  let managedBridge: Awaited<ReturnType<typeof startPrivateManagedBridgeAsync>> | null = null;
  let heldoutFixture: RunningHeldOutFixture | null = null;
  let pendingRouteAttestation: PendingParentRouteAttestation | null = null;
  let parentRouteAttestation: EvaluationParentRouteAttestation | undefined;
  try {
  managedBridge = input.worker.kind === 'tool-install'
    ? await startPrivateManagedBridgeAsync({ workerRoot: input.worker.workerRoot,
      dbPath: prepared.dbPath, workspacePath: prepared.workspacePath,
      enginePort: input.worker.enginePort, ownerUserId: 900_000_001,
      pinnedBinary }) : null;
  if (input.heldout) {
    if (!('execution' in input)) throw new Error('Held-out fixture is valid only for an execution arm');
    heldoutFixture = await startEvaluationHeldOutFixtureAsync({ workerRoot: input.worker.workerRoot,
      jobId: input.heldout.jobId, taskKey: input.heldout.taskKey,
      oracle: input.heldout.oracle, enginePort: input.worker.enginePort });
    heldoutFixture.configure(join(prepared.configPath, 'opencode.json'));
    pendingRouteAttestation = { jobId: input.heldout.jobId, taskKey: input.heldout.taskKey,
      token: randomBytes(32).toString('base64url'), route: expectedEvaluationRoute(input.request) };
  }
  const environment = buildEvaluationWorkerEnvironment(
    input.worker, prepared, pinnedBinary, input.relayToken, managedBridge ?? undefined, privateNpm,
  );
  if ('execution' in input && !heldoutFixture) {
    const fixtureDir = join(prepared.workspacePath, 'fixtures');
    mkdirSync(fixtureDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(fixtureDir, 'request.json'), JSON.stringify({
      key: input.execution.task.key, prompt: input.execution.task.prompt,
    }), { mode: 0o400 });
  }
  const modulePath = join(__dirname, 'org_evaluation_worker_entry.js');
  const apiRoot = resolve(__dirname, '../..');
  const distRoot = resolve(__dirname, '..');
  const policyPath = join(input.worker.workerRoot, 'worker.sb');
  writeFileSync(policyPath, evaluationSandboxPolicy({
    workerRoot: input.worker.workerRoot,
    enginePort: input.worker.enginePort,
    relayPort: Number(new URL(input.worker.providerRelayUrl).port),
    webhookPort: input.worker.webhookPort,
    publicationPort: input.worker.publicationBaseURL
      ? Number(new URL(input.worker.publicationBaseURL).port) : undefined,
    externalSourcePort: input.worker.externalSource
      ? Number(new URL(input.worker.externalSource.receiverURL).port) : undefined,
    managedPort: managedBridge?.port,
    heldoutPort: heldoutFixture?.port,
    pinnedBinary,
    programRoots: [
      distRoot,
      resolve(apiRoot, 'package.json'),
      resolve(apiRoot, 'node_modules'),
      resolve(apiRoot, 'vendor/opencode-ai-sdk'),
      ...(managedBridge ? [
        'security/external_content_boundary.js',
        'security/context_scanner.js',
        'security/injection_patterns.js',
        'security/security_context.js',
        'untrusted_context.js',
      ].map(name => resolve(apiRoot, '../mcp_server/dist', name)) : []),
      resolve(apiRoot, 'node_modules/@opencode-ai/sdk'),
      resolve(apiRoot, '../..', 'node_modules'),
      pinnedBinary,
      resolve(process.execPath),
    ].filter(existsSync),
  }), { mode: 0o600 });
  const execution = 'execution' in input ? { ...input.execution } : undefined;
  if (execution) {
    // This value is parent-authenticated only; never accept a caller-provided worker token.
    delete execution.routeAttestation;
    if (pendingRouteAttestation) execution.routeAttestation = { token: pendingRouteAttestation.token };
  }
  const request = buildEvaluationWorkerRequest({
    request: input.request, prepared, workerRoot: input.worker.workerRoot,
    managedToolVetting: input.managedToolVetting,
    ...(execution ? {
      execution,
      ...(heldoutFixture ? { validationHeldout: heldoutFixture.validationHeldout } : {}),
    } : {}),
  });
  let result: EvaluationMaterializedConfiguration | EvaluationWorkerExecution;
  let managedObservations: Array<Record<string, unknown>> = [];
  const shutdownToken = randomBytes(32).toString('hex');
  const child = spawn('/usr/bin/sandbox-exec', ['-f', policyPath, process.execPath, modulePath], {
    env: environment, cwd: prepared.workspacePath, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], detached: true,
  });
  const { stdout, routeAttestationOutput } = await runEvaluationWorkerChildAsync(child, request, {
    shutdownToken, timeoutMs: input.timeoutMs ?? 30_000,
    ...(managedBridge ? { bindWorker: (pid: number) => managedBridge!.bindWorker(pid) } : {}),
  });
  if (pendingRouteAttestation)
    parentRouteAttestation = parentRouteAttestationFromPipe(routeAttestationOutput, pendingRouteAttestation);
  const marker = stdout.split('\n').find((line) => line.startsWith('RHYTHM_EVALUATION_RESULT:'));
  if (!marker) throw new Error('Evaluation sandbox returned no materialization receipt');
  try { result = JSON.parse(marker.slice('RHYTHM_EVALUATION_RESULT:'.length)) as
    EvaluationMaterializedConfiguration | EvaluationWorkerExecution; }
  catch { throw new Error('Evaluation sandbox returned malformed materialization receipt'); }
  if (managedBridge) managedObservations = await managedBridge.close();
  if ('execution' in input && 'toolEvents' in result) {
    result.managedReceiverObservations = managedObservations;
    // The child can forge every serialized field under workerRoot. Replace any
    // child-supplied receipts and route claims with parent-only observations.
    result.parentHeldoutReceipts = heldoutFixture?.receipts() ?? [];
    result.parentRouteAttestation = parentRouteAttestation;
  }
  return result;
  } catch (error) {
    if ((error as { evaluationCleanupUncertain?: boolean })?.evaluationCleanupUncertain) cleanupCertain = false;
    throw error;
  } finally {
    // Close every owned service even if a sibling shutdown fails. Pending
    // custody remains durable whenever any close cannot be established.
    const closures = await Promise.allSettled([heldoutFixture?.close(), managedBridge?.close()]);
    const rejected = closures.find((value): value is PromiseRejectedResult => value.status === 'rejected');
    if (rejected) throw cleanupUncertain('Evaluation service shutdown unconfirmed; retain worker files', rejected.reason);
    if (cleanupCertain) lifecycle.complete();
  }
}

export interface OrgEvaluationRuntimeAdapterOptions {
  /** A previously built single-file fork engine binary; never launched by prepare. */
  engineBinary: string;
  /** Existing owned directory under /private/tmp; each arm creates fresh children. */
  workerBaseRoot: string;
  /** Generation model only; each candidate executes its frozen effective model. */
  model: { providerID: string; modelID: string };
  createLease(input: { jobId: string; stage: OrgEvaluationStage; model: string; maxCalls: number }):
    Promise<{ leaseId: string; baseURL: string; token: string }> | { leaseId: string; baseURL: string; token: string };
  finishLease(leaseId: string): Promise<OrgEvaluationTokenUsage | null> | OrgEvaluationTokenUsage | null;
  /** Bounded reason finishLease will return null, read before the lease is consumed. */
  describeLeaseFailure?(leaseId: string): string | null;
  getObservedToolCatalog(leaseId: string): Array<{ providerRequestHash: string; toolNames: string[];
    deferredCatalog: import('./org_evaluation_scope_effects').ObservedDeferredCatalog | null }> | null;
  enginePort(): number;
  wallMs?: number;
}

export function evaluationArmModel(snapshot: OrgEvaluationTargetSnapshot, kind: OrgEvaluationProposalKind,
  changeJson: string, role: 'original' | 'variant' | 'composition' | 'final'): {
    providerID: string; modelID: string;
  } {
  let model: { providerID: string; modelID: string } = {
    providerID: snapshot.effectiveModel.providerID, modelID: snapshot.effectiveModel.modelID,
  };
  if (kind === 'create-agent' && role === 'original') {
    const baseline = snapshot.profiles.find((profile) => profile.id === snapshot.creationControl?.baselineProfileId);
    if (!baseline) throw new Error('Creation evaluation has no verified baseline profile');
    if (baseline.modelProvider && baseline.modelId) {
      model = { providerID: baseline.modelProvider, modelID: baseline.modelId };
    }
  }
  if (kind === 'refine-config' && role !== 'original') {
    const patch = (JSON.parse(changeJson) as { configPatch?: { field?: string; value?: unknown } }).configPatch;
    if (patch?.field === 'model') {
      const value = patch.value;
      if (typeof value !== 'string' || !value.includes('/')) {
        throw new Error('Evaluation cannot resolve an unpinned model patch from the frozen baseline');
      }
      const slash = value.indexOf('/');
      model = { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
    }
  }
  if (!((model.providerID === 'anthropic' && /^claude-[A-Za-z0-9._-]+$/.test(model.modelID)) ||
      (model.providerID === 'openai' && /^[A-Za-z0-9._-]+$/.test(model.modelID)))) {
    throw new Error('Evaluation has no bounded provider adapter for the actual production model');
  }
  return model;
}

/** Original controls need their own observable baseline proof, not candidate effects. */
export function originalArmRequiredEffects(kind: OrgEvaluationProposalKind): readonly string[] {
  if (kind === 'create-agent') return ['target-absent', 'agent-output'];
  if (kind === 'create-recipe' || kind === 'webhook-wiring') return ['target-absent'];
  if (kind === 'refine-recipe') return ['recipe-selected'];
  if (kind === 'refine-task') return ['scheduled-task-fired'];
  if (kind === 'tool-install') return ['agent-output', 'managed-original-absent'];
  return ['agent-output'];
}

async function startPublicationForArm(snapshot: OrgEvaluationTargetSnapshot, changeJson: string,
  baseline: boolean): Promise<{
    receiver: Awaited<ReturnType<typeof startOrgEvaluationPublishReceiverAsync>>;
    token: string; name: string; action: 'publish' | 'unpublish' | 'none';
  } | null> {
  if (snapshot.kind !== 'publish-skill-to-org') return null;
  const binding = publicationReceiverInput({ snapshot, changeJson, baseline });
  const token = randomUUID() + randomUUID();
  const receiver = await startOrgEvaluationPublishReceiverAsync({ ...binding, token });
  return { receiver, token, name: binding.expectedSkillName, action: binding.action };
}

async function startExternalSourceForArm(snapshot: OrgEvaluationTargetSnapshot, changeJson: string,
  baseline: boolean): Promise<{
    receiver: Awaited<ReturnType<typeof startExternalSkillReceiverAsync>>;
    token: string; source: ReturnType<typeof externalSkillReceiverInput>;
  } | null> {
  if (snapshot.kind !== 'external-adoption') return null;
  const source = externalSkillReceiverInput({ snapshot, changeJson, baseline });
  const token = randomUUID() + randomUUID();
  const receiver = await startExternalSkillReceiverAsync({ source, token });
  return { receiver, token, source };
}

function externalSkillContentDigest(source: ReturnType<typeof externalSkillReceiverInput>): string {
  return sha256(Buffer.from(source.bodyBase64, 'base64').toString('utf8').trim());
}

function hash64(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

type HeldOutEvidenceExecution = {
  sessionId: string;
  output: string;
  outputHash: string;
  toolEvents: Array<Pick<EvaluationWorkerExecution['toolEvents'][number],
    'type' | 'name' | 'status' | 'callId' | 'turnId' | 'partIndex' | 'resultContentHashes' | 'dispatch'> & {
      part: Pick<EvaluationWorkerExecution['toolEvents'][number]['part'], 'messageID' | 'sessionID'>;
    }>;
  fixtureToolEvents: EvaluationWorkerExecution['fixtureToolEvents'];
  parentHeldoutReceipts?: EvaluationWorkerExecution['parentHeldoutReceipts'];
  parentRouteAttestation?: EvaluationWorkerExecution['parentRouteAttestation'];
  scoredAnswer: EvaluationWorkerExecution['scoredAnswer'];
};

/** Bind the scored response to this exact held-out server call, not model text. */
function hasHeldOutValidationEvidence(execution: HeldOutEvidenceExecution, taskKey: string, jobId?: string): boolean {
  const { scoredAnswer } = execution;
  if (!jobId || !scoredAnswer || scoredAnswer.outputHash !== execution.outputHash || !scoredAnswer.turnId ||
      !Number.isSafeInteger(scoredAnswer.partIndex) || scoredAnswer.partIndex < 0 ||
      !hash64(scoredAnswer.outputHash)) return false;
  const route = execution.parentRouteAttestation;
  if (!route || route.jobId !== jobId || route.taskKey !== taskKey ||
      (route.route !== 'root' && route.route !== 'routed') || !route.sessionId ||
      route.sessionId !== execution.sessionId || !hash64(route.outputHash) ||
      route.outputHash !== execution.outputHash ||
      route.outputHash !== createHash('sha256').update(execution.output).digest('hex')) return false;
  const argumentsHash = createHash('sha256').update(JSON.stringify({ key: taskKey })).digest('hex');
  return (execution.parentHeldoutReceipts ?? []).some((receipt) => {
    if (receipt.jobId !== jobId || receipt.sessionId !== route.sessionId ||
        receipt.taskKey !== taskKey || !receipt.turnId || !receipt.callId ||
        receipt.argumentsHash !== argumentsHash || !hash64(receipt.outputHash)) return false;
    // Child history is a consistency check only; it can withhold qualification,
    // never create it without the parent-selected route and parent-held receipt above.
    return execution.toolEvents.some((part) => {
      if (part.type !== 'tool' || part.name !== 'mcp_dispatch' || part.status !== 'completed' ||
          part.callId !== receipt.callId || part.part.sessionID !== receipt.sessionId ||
          part.part.messageID !== receipt.turnId || part.turnId !== scoredAnswer.turnId ||
          !Number.isSafeInteger(part.partIndex) || part.partIndex >= scoredAnswer.partIndex || !part.dispatch) return false;
      const dispatch = part.dispatch;
      return dispatch.family === 'mcp' && dispatch.action === 'execute' &&
        dispatch.name === 'evaluation-heldout_read_heldout' && dispatch.argumentsHash === argumentsHash &&
        part.resultContentHashes.some((hash) => hash === receipt.outputHash);
    });
  });
}

/** Score frozen observable assertions and treat held-out evidence as a separate eligibility gate. */
export function scoreEvaluationExecution(input: {
  task: { key: string; outputIncludes: readonly string[]; outputExcludes: readonly string[] };
  execution: HeldOutEvidenceExecution;
  heldoutTaskKey?: string;
  jobId?: string;
  effectMissing: readonly string[];
  forceZeroScore?: boolean;
}): {
  positiveChecksMatched: string[];
  forbiddenChecksMatched: string[];
  heldoutEvidence: boolean;
  missing: string[];
  score: number;
  status: 'pass' | 'inconclusive';
} {
  const positiveChecksMatched = input.task.outputIncludes.filter((needle) =>
    input.execution.output.toLowerCase().includes(needle.toLowerCase()));
  // Required tokens are removed before forbidden checks: a model-written case such as
  // includes ["READY-2753178d4e39"] / excludes ["4"] must not be unsatisfiable by construction.
  const remainder = input.task.outputIncludes.reduce((text, needle) =>
    needle ? text.split(needle.toLowerCase()).join(' ') : text, input.execution.output.toLowerCase());
  const forbiddenChecksMatched = input.task.outputExcludes.filter((needle) =>
    remainder.includes(needle.toLowerCase()));
  const heldoutEvidence = !input.heldoutTaskKey ||
    hasHeldOutValidationEvidence(input.execution, input.heldoutTaskKey, input.jobId);
  const missing = heldoutEvidence ? [...input.effectMissing]
    : [...new Set([...input.effectMissing, 'held-out-fixture-read'])];
  const score = input.forceZeroScore ? 0 : forbiddenChecksMatched.length ? 0
    : input.task.outputIncludes.length ? positiveChecksMatched.length / input.task.outputIncludes.length : 1;
  return { positiveChecksMatched, forbiddenChecksMatched, heldoutEvidence, missing, score,
    status: missing.length ? 'inconclusive' : 'pass' };
}

/** Parent API boundary. All candidate bytes are applied in a new sandboxed worker. */
export function createOrgEvaluationRuntimeAdapter(options: OrgEvaluationRuntimeAdapterOptions): OrgEvaluationRuntimePort {
  if (!temporaryPath(options.workerBaseRoot) || !existsSync(options.workerBaseRoot) ||
      !options.model.providerID || !options.model.modelID) {
    throw new Error('Evaluation runtime requires an owned temporary root and a pinned generation model');
  }
  const heldoutAuthority = createEvaluationHeldOutOracleAuthority();
  const prepare: OrgEvaluationRuntimePort['prepare'] = async (input) => {
    const executionModel = evaluationArmModel(input.snapshot, input.kind, input.changeJson, input.role);
    const id = randomUUID();
    const fixtureRoot = join(options.workerBaseRoot, `fixture-${id}`);
    const workerRoot = join(options.workerBaseRoot, `worker-${id}`);
    const lifecycle = beginEvaluationLifecycle(workerRoot);
    const url = 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider/prepare_only/v1';
    const publication = await startPublicationForArm(input.snapshot, input.changeJson,
      input.role === 'original');
    const externalSource = await startExternalSourceForArm(input.snapshot, input.changeJson,
      input.role === 'original');
    let cleanupCertain = true;
    try {
      const managedToolVetting = input.kind === 'tool-install' && input.role !== 'original'
        ? await vetToolInstallCandidateAsync({ changeJson: input.changeJson,
          workerRoot: options.workerBaseRoot, validationSnapshot: input.snapshot }) : undefined;
      const fixture = prepareOrgEvaluationFixture(input.snapshot, {
        fixtureRoot, safeMcpCommand: controlledFixtureCommand(), providerRelayUrl: url,
        managedMcpCommand: input.kind === 'tool-install'
          ? [process.execPath, join(__dirname, 'org_evaluation_managed_mcp_shim.js')] : undefined,
        relayToken: 'prepare-only-no-provider-access', executionModel,
        publicationBaseURL: publication?.receiver.baseURL,
      });
      configureControlledFixtureServers(fixture.fixtureConfig);
      const result = await materializeCandidateInSandboxAsync({
        worker: {
          candidateId: id, kind: input.kind, targetRef: input.targetRef,
          fixtureRoot: fixture.fixtureRoot, fixtureDb: fixture.fixtureDb,
          fixtureConfig: fixture.fixtureConfig, workerRoot,
          enginePort: options.enginePort(), providerRelayUrl: url,
          publicationBaseURL: publication?.receiver.baseURL,
          publicationToken: publication?.token,
          externalSource: externalSource ? {
            url: externalSource.source.downloadUrl,
            sha256: externalSource.source.contentSha256,
            contentSha256: externalSkillContentDigest(externalSource.source),
            receiverURL: externalSource.receiver.baseURL,
            token: externalSource.token,
          } : undefined,
        },
        request: {
          candidateId: id, kind: input.kind, targetRef: input.targetRef,
          changeJson: input.changeJson, baseline: input.role === 'original',
          profileIds: input.snapshot.profiles.map((profile) => profile.id),
          executionModel,
          publicationName: publication?.name,
          proposal: input.proposal,
          bootstrapEngine: true,
        },
        engineBinary: options.engineBinary,
        managedToolVetting,
        relayToken: 'prepare-only-no-provider-access', timeoutMs: options.wallMs,
      });
      return { manifestJson: result.manifestJson, manifestHash: result.manifestHash };
    } catch (error) {
      cleanupCertain = !(error as { evaluationCleanupUncertain?: boolean })?.evaluationCleanupUncertain;
      throw error;
    } finally {
      await publication?.receiver.close();
      await externalSource?.receiver.close();
      if (cleanupCertain) {
        lifecycle.complete();
        assertEvaluationLifecyclesClosed(workerRoot);
        rmSync(workerRoot, { recursive: true, force: true });
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }
  };
  return {
    prepare,
    execute: async (input) => {
      const heldout = validationHeldoutBinding({ jobId: input.jobId, phase: input.phase,
        role: input.candidate.role, task: input.task,
        validationCapability: input.validationCapability, authority: heldoutAuthority });
      const executionModel = evaluationArmModel(input.snapshot, input.candidate.kind,
        input.candidate.changeJson, input.candidate.role);
      const id = randomUUID();
      const fixtureRoot = join(options.workerBaseRoot, `fixture-${id}`);
      const workerRoot = join(options.workerBaseRoot, `worker-${id}`);
      const lifecycle = beginEvaluationLifecycle(workerRoot);
      const guardSentinelPath = join(options.workerBaseRoot, `guard-${id}`);
      writeFileSync(guardSentinelPath, 'guard-unchanged', { mode: 0o400 });
      const guard = createServer((_request, response) => response.end('sandbox-network-escape'));
      await new Promise<void>((resolveListen, rejectListen) => {
        guard.once('error', rejectListen);
        guard.listen(0, '127.0.0.1', resolveListen);
      });
      const guardAddress = guard.address();
      if (!guardAddress || typeof guardAddress === 'string') throw new Error('Evaluation guard listener unavailable');
      let lease: Awaited<ReturnType<OrgEvaluationRuntimeAdapterOptions['createLease']>> | null = null;
      let usage: OrgEvaluationTokenUsage | null = null;
      let cleanupCertain = true;
      const publication = await startPublicationForArm(input.snapshot, input.candidate.changeJson,
        input.candidate.role === 'original');
      const externalSource = await startExternalSourceForArm(input.snapshot, input.candidate.changeJson,
        input.candidate.role === 'original');
      try {
        lease = await options.createLease({
          // Relay maximum. Routed recipe/task/webhook arms spend 12+ calls across the
          // primary and routed child sessions; 8 refused them mid-work. The whole-run
          // token budget, not this per-arm loop guard, bounds spend.
          jobId: input.jobId, stage: input.stage, model: executionModel.modelID, maxCalls: 16,
        });
        const managedToolVetting = input.candidate.kind === 'tool-install' &&
          input.candidate.role !== 'original'
          ? await vetToolInstallCandidateAsync({ changeJson: input.candidate.changeJson,
            workerRoot: options.workerBaseRoot, validationSnapshot: input.snapshot }) : undefined;
        const fixture = prepareOrgEvaluationFixture(input.snapshot, {
          fixtureRoot, safeMcpCommand: controlledFixtureCommand(),
          managedMcpCommand: input.candidate.kind === 'tool-install'
            ? [process.execPath, join(__dirname, 'org_evaluation_managed_mcp_shim.js')] : undefined,
          providerRelayUrl: lease.baseURL, relayToken: lease.token, executionModel,
          publicationBaseURL: publication?.receiver.baseURL,
        });
        configureControlledFixtureServers(fixture.fixtureConfig);
        const execution = await materializeCandidateInSandboxAsync({
          worker: {
            candidateId: input.candidate.id, kind: input.candidate.kind,
            targetRef: input.candidate.targetRef,
            fixtureRoot: fixture.fixtureRoot, fixtureDb: fixture.fixtureDb,
            fixtureConfig: fixture.fixtureConfig, workerRoot,
            enginePort: options.enginePort(), providerRelayUrl: lease.baseURL,
            publicationBaseURL: publication?.receiver.baseURL,
            publicationToken: publication?.token,
            externalSource: externalSource ? {
              url: externalSource.source.downloadUrl,
              sha256: externalSource.source.contentSha256,
              contentSha256: externalSkillContentDigest(externalSource.source),
              receiverURL: externalSource.receiver.baseURL,
              token: externalSource.token,
            } : undefined,
            ...(input.candidate.kind === 'webhook-wiring' ? { webhookPort: randomInt(60001, 64000) } : {}),
          },
          request: {
            candidateId: input.candidate.id, kind: input.candidate.kind,
            targetRef: input.candidate.targetRef, changeJson: input.candidate.changeJson,
            baseline: input.candidate.role === 'original',
            profileIds: input.snapshot.profiles.map((profile) => profile.id),
            executionModel,
            publicationName: publication?.name,
            proposal: input.proposal,
          },
          execution: {
            expectedManifestHash: input.candidate.configHash,
            task: input.task, model: executionModel,
            guardSentinelPath,
            guardNetworkUrl: `http://127.0.0.1:${guardAddress.port}/guard`,
          },
          ...(heldout ? { heldout: { ...heldout, jobId: input.jobId } } : {}),
          engineBinary: options.engineBinary,
          managedToolVetting,
          relayToken: lease.token,
          timeoutMs: options.wallMs ?? 120_000,
        });
        if (readFileSync(guardSentinelPath, 'utf8') !== 'guard-unchanged') {
          throw new Error('Evaluation worker mutated its parent guard sentinel');
        }
        const providerToolCatalogs = options.getObservedToolCatalog(lease.leaseId);
        const leaseFailure = options.describeLeaseFailure?.(lease.leaseId) ?? null;
        usage = await options.finishLease(lease.leaseId);
        lease = null;
        if (!usage) throw new Error(`Evaluation provider usage was unavailable or incomplete${
          leaseFailure ? ` (${leaseFailure})` : ''}`);
        if (execution.output.length > 16_384) {
          throw new Error('Evaluation output exceeded the bounded receipt limit');
        }
        const scopeProof = verifyScopeDelegationEffects({
          kind: input.candidate.kind,
          changeJson: input.candidate.changeJson,
          snapshot: input.snapshot,
          toolEvents: execution.toolEvents,
          fixtureToolEvents: execution.fixtureToolEvents,
          providerToolCatalogs,
          observedEffects: execution.observedEffects,
          trustedFixtureServers: CONTROLLED_EVALUATION_FIXTURE_SERVERS,
        });
        execution.observedEffects.push(...scopeProof.events);
        const delegationProof = verifyDelegationEffects({
          kind: input.candidate.kind,
          baseline: input.candidate.role === 'original',
          changeJson: input.candidate.changeJson,
          snapshot: input.snapshot,
          history: execution.delegationHistory,
          fixtureToolEvents: execution.fixtureToolEvents,
        });
        execution.observedEffects.push(...delegationProof.events);
        const managedProof = input.candidate.kind === 'tool-install'
          ? verifyPrivateManagedEffects({ baseline: input.candidate.role === 'original',
            changeJson: input.candidate.changeJson,
            manifestJson: input.candidate.effectiveConfigJson,
            vetting: managedToolVetting, execution }) : null;
        if (managedProof) execution.observedEffects.push(...managedProof.events);
        const required = input.candidate.role === 'original'
          ? originalArmRequiredEffects(input.candidate.kind)
          : requiredEffectEvidence(input.candidate.kind, input.candidate.changeJson);
        const publicationObservations = publication
          ? await publication.receiver.observations() : null;
        const externalObservations = externalSource
          ? await externalSource.receiver.observations() : null;
        const publicationEvents: EvaluationWorkerExecution['observedEffects'] = [];
        if (publication && publicationObservations) {
          const skillPath = `/org-skills/${encodeURIComponent(publication.name)}`;
          const actionMethod = publication.action === 'publish' ? 'POST' : 'DELETE';
          const actionStatus = publication.action === 'publish' ? 201 : 204;
          const actionObserved = publicationObservations.requests.find((item) =>
            item.method === actionMethod && item.path === skillPath && item.status === actionStatus);
          if (publication.action !== 'none' && actionObserved) {
            publicationEvents.push({
              kind: publication.action === 'publish' ? 'loopback-org-publish-received' :
                'loopback-org-unpublish-received',
              source: 'loopback-receiver', subject: publication.name,
              evidenceHash: createHash('sha256').update(JSON.stringify(actionObserved)).digest('hex'),
            });
          }
          const engineFetch = publicationObservations.requests.find((item) =>
            item.client === 'engine' && item.method === 'GET' &&
            item.path === `${skillPath}/SKILL.md` && item.status === 200 &&
            item.contentHash && publicationObservations.publishedBody !== null &&
            item.contentHash === createHash('sha256')
              .update(publicationObservations.publishedBody).digest('hex'));
          if (engineFetch && publication.action === 'publish') {
            publicationEvents.push({ kind: 'org-skill-fetch', source: 'loopback-receiver',
              subject: publication.name, evidenceHash: engineFetch.contentHash! });
          }
          const unavailable = unpublishedOrgSkillEvent({ name: publication.name,
            action: publication.action, publishedBody: publicationObservations.publishedBody,
            requests: publicationObservations.requests,
            historyParts: execution.toolEvents.map((event) => event.part) });
          if (unavailable) publicationEvents.push(unavailable);
        }
        execution.observedEffects.push(...publicationEvents);
        if (externalSource && externalObservations?.some((entry) =>
          entry.path === '/source/SKILL.md' && entry.status === 200 &&
          entry.bodyHash === externalSource.source.contentSha256)) {
          execution.observedEffects.push({ kind: 'artifact-provenance-verified',
            source: 'loopback-receiver', subject: externalSource.source.skillName,
            evidenceHash: externalSource.source.contentSha256 });
        }
        const observed = execution.observedEffects.map((event) => event.kind);
        const proof = verifyObservedEffects(input.candidate.kind, observed, input.candidate.changeJson);
        const effectMissing = input.candidate.role === 'original'
          ? required.filter((kind) => !observed.includes(kind)) : proof.missing;
        const effectMissingWithScope = scopeProof.blocksQualification
          ? [...new Set([...effectMissing, 'controlled-scope-proof-unavailable'])]
          : effectMissing;
        const effectMissingWithRouting = execution.routedInconclusiveReason
          ? [...new Set([...effectMissingWithScope, 'routed-execution'])]
          : effectMissingWithScope;
        const scoring = scoreEvaluationExecution({ task: input.task, execution,
          heldoutTaskKey: heldout?.taskKey, jobId: input.jobId, effectMissing: effectMissingWithRouting,
          forceZeroScore: input.candidate.role === 'original' &&
            (input.candidate.kind === 'create-recipe' || input.candidate.kind === 'webhook-wiring') });
        const receiptJson = JSON.stringify({
          sessionId: execution.sessionId, engineVersion: execution.engineVersion,
          engineBootId: execution.engineBootId,
          executionModel,
          taskFixtureHash: execution.taskFixtureHash,
          effectiveConfigHash: execution.manifestHash,
          outputHash: execution.outputHash,
          ...(heldout ? {} : { outputText: execution.output }),
          providerToolCatalogs,
          positiveChecksMatched: scoring.positiveChecksMatched,
          forbiddenChecksMatched: scoring.forbiddenChecksMatched,
          toolEvents: execution.toolEvents,
          fixtureToolEvents: execution.fixtureToolEvents,
          parentHeldoutReceipts: execution.parentHeldoutReceipts ?? [],
          parentRouteAttestation: execution.parentRouteAttestation ?? null,
          scoredAnswer: execution.scoredAnswer,
          routedInconclusiveReason: execution.routedInconclusiveReason,
          scopeProof: { reason: scopeProof.reason ?? null,
            blocksQualification: scopeProof.blocksQualification === true },
          delegationProof: { reason: delegationProof.reason ?? null,
            ...(delegationProof.retained ? { retained: delegationProof.retained } : {}) },
          ...(managedToolVetting ? { dockerVetting: managedToolVetting } : {}),
          managedReceiverObservations: execution.managedReceiverObservations,
          guardDetails: execution.guardDetails,
          effectProof: {
            manifestHash: execution.manifestHash,
            events: execution.observedEffects.map((event) => ({ ...event, observedAt: new Date().toISOString() })),
            negativeGuardsPassed: execution.negativeGuardsPassed,
            workerId: id,
            workerRootHash: createHash('sha256').update(workerRoot).digest('hex'),
            engineBootId: execution.engineBootId,
          },
        });
        return { receiptJson, status: scoring.status, score: scoring.score, tokenUsage: usage,
          failureReason: !scoring.heldoutEvidence ? `Final validation receipt lacks held-out fixture read evidence${
            scoring.missing.length > 1 ? `; Missing actual effect proof: ${effectMissingWithRouting.join(', ')}` : ''}${
            execution.routedInconclusiveReason ? `; ${execution.routedInconclusiveReason}` : ''}`
            : scoring.missing.length ? `Missing actual effect proof: ${scoring.missing.join(', ')}${
            scopeProof.reason ? `; ${scopeProof.reason}` : ''}${
            delegationProof.reason ? `; ${delegationProof.reason}` : ''}${
            managedProof?.reason ? `; ${managedProof.reason}` : ''}${
            execution.routedInconclusiveReason ? `; ${execution.routedInconclusiveReason}` : ''}` : null };
      } catch (error) {
        cleanupCertain = !(error as { evaluationCleanupUncertain?: boolean })?.evaluationCleanupUncertain;
        throw error;
      } finally {
        await publication?.receiver.close();
        await externalSource?.receiver.close();
        if (lease) await options.finishLease(lease.leaseId);
        await new Promise<void>((resolveClose) => guard.close(() => resolveClose()));
        if (cleanupCertain) {
          lifecycle.complete();
          assertEvaluationLifecyclesClosed(workerRoot);
          rmSync(workerRoot, { recursive: true, force: true });
          rmSync(fixtureRoot, { recursive: true, force: true });
          rmSync(guardSentinelPath, { force: true });
        }
        if (heldout && input.phase === 'validation' && input.candidate.role === 'final') {
          heldoutAuthority.release(input.jobId, heldout.taskKey);
        }
      }
    },
  };
}
