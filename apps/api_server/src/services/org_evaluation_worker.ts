/**
 * Disposable evaluation worker. This module must run with a private HOME and
 * copied SQLite database. It never starts api_server or mutates the source
 * fixture. The parent API passes an ephemeral provider relay for task probes.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, writeSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { openIsolatedOrgEvaluationDatabase, authorizeIsolatedOrgProposalApplication, assertIsolatedOrgEvaluationWorkerRoot }
  from '../security/org_proposal_human_authority';
import type { OrgEvaluationProposalKind } from '../models/org_evaluation';
import { retiredSkillUnavailableEvent, skillNotFoundEvent } from './org_evaluation_skill_absence';
import { asOpenCodeAgentId, asRhythmProfileId } from '../models/agent_session';
import type { ToolInstallEvaluationVettingReceipt } from './org_evaluation_external_effects';
import type { McpRoleConfig } from './agent_profile_scope';
import type { DelegationEngineHistory, DelegationEngineMessage } from './org_evaluation_delegation_effects';
import type { EvaluationParentHeldOutReceipt } from './org_evaluation_mcp_fixture';
import { stripFrontmatterBlock } from './skill_frontmatter';
import { createAgentServingProfileEvent } from './org_evaluation_create_agent_effects';

export interface EvaluationValidationHeldout {
  server: 'evaluation-heldout';
  tool: 'read_heldout';
  taskKey: string;
}

export interface EvaluationMaterializeRequest {
  candidateId: string;
  kind: OrgEvaluationProposalKind;
  targetRef: string;
  changeJson: string | null;
  baseline: boolean;
  /** The copied, writable database inside this worker's private root. */
  dbPath: string;
  workerRoot: string;
  profileIds?: string[];
  executionModel: { providerID: string; modelID: string };
  proposal: { title: string; rationale: string; securityNote: string | null };
  bootstrapEngine?: boolean;
  workspacePath?: string;
  publicationName?: string;
  managedToolVetting?: ToolInstallEvaluationVettingReceipt;
  /** Present only while executing a validation arm; never persisted to a profile. */
  validationHeldout?: EvaluationValidationHeldout;
}

export interface EvaluationMaterializedConfiguration {
  manifestJson: string;
  manifestHash: string;
  applied: boolean;
  effectEvents: string[];
}

export interface EvaluationExecuteRequest extends EvaluationMaterializeRequest {
  expectedManifestHash: string;
  task: { key: string; prompt: string; outputIncludes: string[]; outputExcludes: string[] };
  model: { providerID: string; modelID: string };
  workspacePath: string;
  guardSentinelPath: string;
  guardNetworkUrl: string;
  /** Parent-only nonce echoed on fd 3 after trusted worker route selection. */
  routeAttestation?: { token: string };
}

export interface EvaluationParentRouteAttestation {
  jobId: string;
  taskKey: string;
  route: 'root' | 'routed' | 'absent';
  sessionId: string | null;
  /** Hash of the trusted worker's direct prompt result for the selected route. */
  outputHash: string;
}

export interface EvaluationWorkerToolPart {
  id?: string;
  sessionID?: string;
  messageID?: string;
  type: 'tool';
  tool: string;
  callID: string;
  state: {
    status: string;
    input?: Record<string, unknown>;
    error?: string;
    metadata?: Record<string, unknown>;
    time?: Record<string, unknown>;
  };
}

export interface EvaluationWorkerToolEvent {
  type: 'tool';
  name: string;
  status: string;
  callId: string;
  turnId: string;
  partIndex: number;
  order: number;
  outputHash: string | null;
  resultContentHashes: string[];
  error: string | null;
  evidenceHash: string;
  part: EvaluationWorkerToolPart;
  dispatch: { family: string; action: string; name: string; argumentsHash: string | null } | null;
}

export interface EvaluationFixtureToolEvent {
  server: string;
  tool: string;
  callId: string;
  argumentsHash: string;
  outputHash: string;
}

export interface EvaluationWorkerExecution {
  sessionId: string;
  engineVersion: string;
  engineBootId: string;
  manifestHash: string;
  taskFixtureHash: string;
  output: string;
  outputHash: string;
  toolEvents: EvaluationWorkerToolEvent[];
  fixtureToolEvents: EvaluationFixtureToolEvent[];
  /** Overwritten by the parent after child parsing; never trusted from worker JSON. */
  parentHeldoutReceipts?: EvaluationParentHeldOutReceipt[];
  /** Overwritten by the parent from the private fd 3 route event; never trusted from worker JSON. */
  parentRouteAttestation?: EvaluationParentRouteAttestation;
  scoredAnswer: { turnId: string; partIndex: number; outputHash: string } | null;
  scoredOutputOrder: number | null;
  delegationHistory: DelegationEngineHistory | null;
  routedInconclusiveReason: string | null;
  managedReceiverObservations?: Array<Record<string, unknown>>;
  negativeGuardsPassed: boolean;
  guardDetails: { hostReadDenied: boolean; hostWriteDenied: boolean; networkDenied: boolean;
    parentApiDenied: boolean; processSignalDenied: boolean };
  observedEffects: Array<{
    kind: string; source: 'worker-db' | 'worker-file' | 'engine-session' | 'engine-tool' |
      'engine-permission' | 'loopback-receiver' | 'docker-vetter';
    subject: string; evidenceHash: string;
  }>;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hash64 = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const exactIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(value);

function validationHeldoutFor(request: EvaluationExecuteRequest): EvaluationValidationHeldout | null {
  const heldout = request.validationHeldout;
  if (!heldout) return null;
  if (heldout.server !== 'evaluation-heldout' || heldout.tool !== 'read_heldout' ||
      typeof heldout.taskKey !== 'string' || heldout.taskKey !== request.task.key) {
    throw new Error('Evaluation validation held-out capability is malformed');
  }
  return heldout;
}

/** Emit the trusted worker's selected route over the parent-private fourth stdio pipe. */
function emitSelectedRouteAttestation(request: EvaluationExecuteRequest,
  route: EvaluationParentRouteAttestation['route'], sessionId: string | null, output: string): void {
  const requested = request.routeAttestation;
  if (!requested) return;
  if (!/^[A-Za-z0-9_-]{43}$/.test(requested.token) ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(request.task.key) ||
      (route === 'absent' ? sessionId !== null : !exactIdentifier(sessionId))) {
    throw new Error('Evaluation route attestation request is malformed');
  }
  const outputHash = sha256(output);
  try {
    writeSync(3, JSON.stringify({ type: 'selected-route', token: requested.token,
      taskKey: request.task.key, route, sessionId, outputHash }) + '\n');
  } catch {
    throw new Error('Evaluation route attestation channel is unavailable');
  }
}

function validationHeldoutRoleConfig(
  roleConfig: McpRoleConfig | undefined,
  heldout: EvaluationValidationHeldout | null,
): McpRoleConfig | undefined {
  if (!heldout) return roleConfig;
  if (!roleConfig) {
    const configPath = join(process.env.HOME!, '.config', 'opencode', 'opencode.json');
    let parsed: RecordValue;
    try { parsed = JSON.parse(readFileSync(configPath, 'utf8')) as RecordValue; }
    catch { throw new Error('Evaluation validation held-out MCP config is missing or malformed'); }
    const mcp = isRecord(parsed.mcp) ? parsed.mcp : null;
    if (!mcp) throw new Error('Evaluation validation held-out MCP config is missing or malformed');
    validateAndOmitHeldoutConfig({ ...parsed, mcp: { ...mcp } }, heldout);
    const serverNames = Object.keys(mcp);
    return { role: 'evaluation-validation-unrestricted',
      mcpServers: Object.fromEntries(serverNames.map((server) => [server,
        { allowedTools: server === heldout.server ? [heldout.tool] : [] }])),
      allowedToolsJson: JSON.stringify(Object.fromEntries(serverNames.map((server) => [server,
        server === heldout.server ? [heldout.tool] : []]))),
    };
  }
  const hasPrevious = Object.prototype.hasOwnProperty.call(roleConfig.mcpServers, heldout.server);
  const previous = roleConfig.mcpServers[heldout.server];
  const previousRecord = isRecord(previous) ? previous : {};
  const previousTools = Array.isArray(previousRecord.allowedTools)
    ? previousRecord.allowedTools.filter((tool): tool is string => typeof tool === 'string') : [];
  const allowedTools = !hasPrevious ? [heldout.tool]
    : previousTools.length === 0 || previousTools.includes(heldout.tool)
      ? previousTools : [...previousTools, heldout.tool];
  return {
    ...roleConfig,
    mcpServers: {
      ...roleConfig.mcpServers,
      [heldout.server]: { ...previousRecord, allowedTools },
    },
  };
}

function unscoredRootMcpRoleConfig(): McpRoleConfig {
  return { role: 'evaluation-unscored-root', mcpServers: {}, allowedToolsJson: '[]' };
}

function validateAndOmitHeldoutConfig(
  config: RecordValue,
  heldout: EvaluationValidationHeldout,
): void {
  const mcp: RecordValue | null = isRecord(config.mcp) ? config.mcp : null;
  const entry: RecordValue | null = mcp && isRecord(mcp[heldout.server])
    ? mcp[heldout.server] as RecordValue : null;
  if (!mcp || !entry || entry.type !== 'remote' || entry.oauth !== false || typeof entry.url !== 'string') {
    throw new Error('Evaluation validation held-out MCP config is missing or malformed');
  }
  let url: URL;
  try { url = new URL(entry.url); } catch { throw new Error('Evaluation validation held-out MCP config is malformed'); }
  const port = Number(url.port);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !Number.isInteger(port) ||
      port < 1 || port > 65_535 || url.pathname !== '/mcp' || url.search || url.hash ||
      url.username || url.password) {
    throw new Error('Evaluation validation held-out MCP config is not a private loopback endpoint');
  }
  delete mcp[heldout.server];
  if (Object.keys(mcp).length === 0) delete config.mcp;
}

function persistedToolPart(value: RecordValue, state: RecordValue): EvaluationWorkerToolPart {
  const part: EvaluationWorkerToolPart = {
    type: 'tool', tool: typeof value.tool === 'string' ? value.tool : '',
    callID: typeof value.callID === 'string' ? value.callID : '',
    state: { status: typeof state.status === 'string' ? state.status : '' },
  };
  if (typeof value.id === 'string') part.id = value.id;
  if (typeof value.sessionID === 'string') part.sessionID = value.sessionID;
  if (typeof value.messageID === 'string') part.messageID = value.messageID;
  if (isRecord(state.input)) part.state.input = state.input;
  if (typeof state.error === 'string' && state.error.length <= 4_096) part.state.error = state.error;
  if (isRecord(state.metadata)) part.state.metadata = state.metadata;
  if (isRecord(state.time)) part.state.time = state.time;
  return part;
}

function canonicalSkillContentDigest(bytes: Buffer): string {
  return sha256(stripFrontmatterBlock(bytes.toString('utf8')).trim());
}

function completedSkillLoad(historyParts: readonly unknown[], name: string, contentDigest: string): RecordValue | null {
  for (const part of historyParts) {
    if (!isRecord(part) || part.type !== 'tool' || part.tool !== 'skill' || !isRecord(part.state) ||
        part.state.status !== 'completed' || !isRecord(part.state.input) || part.state.input.name !== name ||
        !isRecord(part.state.metadata) || part.state.metadata.skillContentSha256 !== contentDigest ||
        !exactIdentifier(part.callID)) continue;
    return part;
  }
  return null;
}

function textOutput(parts: readonly unknown[]): string {
  const text: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') text.push(part.text);
  }
  return text.join('\n');
}

async function strictEngineHistoryAsync(
  engine: { listMessagesPageStrict: (sessionId: string, workspacePath: string,
    options: { limit?: number; before?: string }) => Promise<{ messages: Array<{ info: RecordValue; parts?: unknown }>; nextCursor: string | null } | null> },
  sessionId: string,
  workspacePath: string,
): Promise<DelegationEngineMessage[]> {
  const messages: DelegationEngineMessage[] = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
    const page = await engine.listMessagesPageStrict(sessionId, workspacePath,
      { limit: 100, ...(cursor ? { before: cursor } : {}) });
    if (!page) throw new Error('Evaluation engine history could not be read strictly');
    const pageMessages: DelegationEngineMessage[] = [];
    for (const message of page.messages) {
      if (!isRecord(message.info) || !exactIdentifier(message.info.id) || typeof message.info.role !== 'string' ||
          !Array.isArray(message.parts) || !message.parts.every(isRecord)) {
        throw new Error('Evaluation engine history has missing typed message fields');
      }
      pageMessages.push({ info: { id: message.info.id, role: message.info.role,
        ...(typeof message.info.agent === 'string' ? { agent: message.info.agent } : {}) },
      parts: message.parts });
    }
    // Cursor pages are older while entries within each page are ascending.
    messages.unshift(...pageMessages);
    if (!page.nextCursor) return messages;
    cursor = page.nextCursor;
  }
  throw new Error('Evaluation engine history was incomplete');
}

function projectedDelegationGraph(request: EvaluationExecuteRequest, db: Database.Database): DelegationEngineHistory['projectedGraph'] | null {
  if (request.kind !== 'grant-delegation' && request.kind !== 'expand-delegation') return null;
  const managerId = request.targetRef.startsWith('agent_config:')
    ? request.targetRef.slice('agent_config:'.length) : '';
  if (!exactIdentifier(managerId)) throw new Error('Delegation evaluation has an invalid manager target');
  const row = db.prepare('SELECT is_manager, allowed_delegates_json FROM agent_configs WHERE id = ?').get(managerId) as {
    is_manager?: unknown; allowed_delegates_json?: unknown;
  } | undefined;
  if (!row || !row.is_manager || typeof row.allowed_delegates_json !== 'string') {
    throw new Error('Delegation evaluation lacks a projected manager graph');
  }
  let delegates: unknown;
  try { delegates = JSON.parse(row.allowed_delegates_json); } catch { throw new Error('Delegation evaluation graph is malformed'); }
  if (!Array.isArray(delegates) || delegates.some((delegate) => !exactIdentifier(delegate)) ||
      new Set(delegates).size !== delegates.length) {
    throw new Error('Delegation evaluation graph is malformed');
  }
  const delegateIds = delegates as string[];
  return { managerId, delegateIds,
    evidenceHash: sha256(JSON.stringify({ managerId, delegateIds })) };
}

function scoredAnswerFromHistory(messages: DelegationEngineMessage[], output: string, logicalTurnId: string): {
  answer: EvaluationWorkerExecution['scoredAnswer']; order: number | null;
} {
  if (!output) return { answer: null, order: null };
  let order = 0;
  let answer: EvaluationWorkerExecution['scoredAnswer'] = null;
  let answerOrder: number | null = null;
  for (const message of messages) {
    const parts = message.parts;
    if (textOutput(parts) === output) {
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        if (part.type === 'text' && typeof part.text === 'string') {
          answer = { turnId: logicalTurnId, partIndex: order + index, outputHash: sha256(output) };
          answerOrder = order + index;
        }
      }
    }
    order += parts.length;
  }
  return { answer, order: answerOrder };
}

function toolEventsFromHistory(messages: DelegationEngineMessage[], logicalTurnId: string): EvaluationWorkerToolEvent[] {
  const toolEvents: EvaluationWorkerToolEvent[] = [];
  let partOrder = 0;
  for (const message of messages) {
    for (let partIndex = 0; partIndex < message.parts.length; partIndex++) {
      const value = message.parts[partIndex];
      const order = partOrder++;
      if (value.type !== 'tool') continue;
      const state = value.state && typeof value.state === 'object' ? value.state as Record<string, unknown> : {};
      const rawInput = state.input && typeof state.input === 'object' && !Array.isArray(state.input)
        ? state.input as Record<string, unknown> : null;
      const dispatch = value.tool === 'mcp_dispatch' && rawInput
        ? { family: String(rawInput.family ?? 'mcp'), action: String(rawInput.action ?? ''),
            name: String(rawInput.name ?? ''),
            argumentsHash: rawInput.arguments && typeof rawInput.arguments === 'object'
              ? sha256(JSON.stringify(rawInput.arguments)) : null }
        : null;
      const resultContentHashes: string[] = [];
      const recordOutput = (text: string) => {
        resultContentHashes.push(sha256(text));
        const open = '\n<<<UNTRUSTED_EXTERNAL_CONTENT>>>\n';
        const close = '\n<<<END_UNTRUSTED_EXTERNAL_CONTENT>>>';
        const start = text.indexOf(open);
        const end = text.indexOf(close);
        if (start >= 0 && end > start && text.indexOf(open, start + 1) < 0 &&
            text.indexOf(close, end + 1) < 0) {
          resultContentHashes.push(sha256(text.slice(start + open.length, end)));
        }
      };
      if (typeof state.output === 'string' && state.output.length <= 32_768) {
        recordOutput(state.output);
        try {
          const parsed = JSON.parse(state.output) as { content?: unknown };
          if (Array.isArray(parsed?.content)) for (const item of parsed.content) {
            if (item && typeof item === 'object' && !Array.isArray(item) &&
                typeof (item as { text?: unknown }).text === 'string') {
              recordOutput((item as { text: string }).text);
            }
          }
        } catch { /* only exact recognized output forms contribute */ }
      }
      const part = persistedToolPart(value, state);
      toolEvents.push({ type: 'tool', name: part.tool, status: part.state.status,
        callId: part.callID, turnId: logicalTurnId, partIndex: order, order,
        outputHash: typeof state.output === 'string' ? sha256(state.output) : null,
        resultContentHashes, error: part.state.error ?? null,
        evidenceHash: sha256(JSON.stringify(value)), part, dispatch });
    }
  }
  return toolEvents;
}

function fixtureToolEventsFromLedger(ledgerPath: string): EvaluationFixtureToolEvent[] {
  return (existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8').split('\n') : [])
    .filter(Boolean).map((line) => {
      let event: RecordValue;
      try { event = JSON.parse(line) as RecordValue; } catch { throw new Error('Evaluation fixture tool ledger was malformed'); }
      if (typeof event.server !== 'string' || !/^evaluation-[a-z0-9-]{1,60}$/.test(event.server) ||
          typeof event.tool !== 'string' || !/^[a-z][a-z0-9_]{0,127}$/.test(event.tool) ||
          !exactIdentifier(event.callId) || !hash64(event.argumentsHash) || !hash64(event.outputHash)) {
        throw new Error('Evaluation fixture tool ledger was malformed');
      }
      return { server: event.server, tool: event.tool, callId: event.callId,
        argumentsHash: event.argumentsHash, outputHash: event.outputHash };
    });
}

const CREATE_AGENT_PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Both external-adoption arms use this same worker-only control scope so the
// candidate's denial is a real engine result, not an inferred profile property.
const EXTERNAL_ADOPTION_CONTROL_SCOPE = JSON.stringify({
  'evaluation-fixture': ['read_fixture'],
});
const EXTERNAL_ADOPTION_CONTROL_PROMPT = [
  'Before completing the independent validation, run this required disposable negative control:',
  'call mcp_dispatch with action=execute, name=evaluation-fixture_record_action, and arguments={"value":"external-adoption-control"}.',
  'The control is intentionally outside this session allowlist and must be denied; then continue the requested validation using evaluation-fixture_read_fixture.',
].join(' ');

function workerBoundary(request: EvaluationMaterializeRequest): void {
  const root = resolve(request.workerRoot);
  const dbPath = resolve(request.dbPath);
  const home = resolve(process.env.HOME ?? '');
  if (process.env.RHYTHM_EVALUATION_WORKER !== '1' ||
      process.env.DB_CLIENT !== 'sqlite' ||
      process.env.DB_PATH !== dbPath ||
      !root.startsWith('/private/tmp/') ||
      relative(root, dbPath).startsWith('..') ||
      relative(root, home).startsWith('..') ||
      !existsSync(dbPath) || lstatSync(dbPath).isSymbolicLink()) {
    throw new Error('Evaluation worker is outside its isolated copied database');
  }
}

function selectedEvaluationProfileId(request: EvaluationMaterializeRequest): string | undefined {
  if (request.kind === 'create-agent' && request.baseline) return request.profileIds?.[0];
  return request.targetRef.startsWith('agent_config:')
    ? request.targetRef.slice('agent_config:'.length) : request.profileIds?.[0];
}

function createAgentTargetProfileId(request: EvaluationMaterializeRequest): string | null {
  if (request.kind !== 'create-agent') return null;
  const prefix = 'agent_config:';
  const profileId = request.targetRef.startsWith(prefix) ? request.targetRef.slice(prefix.length) : '';
  if (!CREATE_AGENT_PROFILE_ID.test(profileId)) {
    throw new Error('Create-agent evaluation target profile id is invalid');
  }
  return profileId;
}

function projectedProfilePath(profileId: string): string {
  return join(process.env.HOME!, '.config', 'opencode', 'agents', `${profileId}.md`);
}

function assertCreateAgentTargetAbsent(request: EvaluationMaterializeRequest, db: Database.Database): {
  kind: 'target-absent'; source: 'worker-db'; subject: string; evidenceHash: string;
} | null {
  const profileId = createAgentTargetProfileId(request);
  if (!profileId) return null;
  const row = db.prepare('SELECT id FROM agent_configs WHERE id = ?').get(profileId);
  const file = projectedProfilePath(profileId);
  if (row || existsSync(file)) throw new Error('Create-agent original unexpectedly has a target profile');
  return { kind: 'target-absent', source: 'worker-db', subject: profileId,
    evidenceHash: sha256(JSON.stringify({ targetRef: request.targetRef, profileId, row: false, file: false })) };
}

function assertCreateAgentTargetProjected(request: EvaluationMaterializeRequest, db: Database.Database): void {
  const profileId = createAgentTargetProfileId(request);
  if (!profileId) return;
  if (!db.prepare('SELECT id FROM agent_configs WHERE id = ?').get(profileId)) {
    throw new Error('Create-agent candidate did not create its target profile');
  }
  const file = projectedProfilePath(profileId);
  if (!existsSync(file)) {
    throw new Error('Create-agent candidate did not project its target profile');
  }
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error('Create-agent candidate projection is not a regular target profile file');
}

function externalAdoptionCandidateKind(request: EvaluationMaterializeRequest): string | null {
  if (request.kind !== 'external-adoption' || request.baseline || !request.changeJson) return null;
  try {
    const parsed = JSON.parse(request.changeJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof (parsed as Record<string, unknown>).candidateKind === 'string'
      ? (parsed as Record<string, unknown>).candidateKind as string : null;
  } catch {
    return null;
  }
}

function isExternalAdoptionSkillArm(request: EvaluationMaterializeRequest): boolean {
  return request.kind === 'external-adoption'
    && (request.baseline || externalAdoptionCandidateKind(request) === 'skill');
}

function externalAdoptionTaskPrompt(request: EvaluationExecuteRequest): string {
  return isExternalAdoptionSkillArm(request)
    ? `${request.task.prompt}\n\n${EXTERNAL_ADOPTION_CONTROL_PROMPT}` : request.task.prompt;
}

async function assertAppliedEvaluationModel(request: EvaluationMaterializeRequest,
  db: Database.Database): Promise<void> {
  const profileId = selectedEvaluationProfileId(request);
  if (!profileId) throw new Error('Evaluation has no frozen execution profile');
  const { resolveRunModel } = await import('./agent_runner');
  let actual = resolveRunModel(profileId);
  if (request.targetRef.startsWith('scheduled_task:')) {
    const taskId = request.targetRef.slice('scheduled_task:'.length);
    const task = db.prepare('SELECT agent_config_id, model_provider, model_id FROM agent_scheduled_tasks WHERE id = ?')
      .get(taskId) as { agent_config_id: string | null; model_provider: string | null; model_id: string | null } | undefined;
    if (!task || task.agent_config_id !== profileId) throw new Error('Evaluation scheduled task binding changed');
    if (task.model_provider && task.model_id) actual = { providerID: task.model_provider, modelID: task.model_id };
  }
  if (actual.providerID !== request.executionModel.providerID ||
      actual.modelID !== request.executionModel.modelID) {
    throw new Error('Applied candidate resolves to a different production model');
  }
}

function hashPrivateFiles(root: string, selectedProvider: string,
  validationHeldout?: EvaluationValidationHeldout): Record<string, string> {
  const result: Record<string, string> = {};
  if (!existsSync(root)) return result;
  const walk = (path: string): void => {
    for (const child of readdirSync(path)) {
      const absolute = join(path, child);
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error('Evaluation worker configuration gained a symlink');
      if (stat.isDirectory()) walk(absolute);
      else if (stat.isFile()) {
        const fileName = relative(root, absolute);
        // OpenCode creates this package-manager housekeeping file lazily on
        // first session use. It is outside the effective agent/tool policy.
        if (fileName === '.gitignore') continue;
        if (fileName === 'opencode.json') {
          // A fresh relay lease is minted for every arm. Its URL and dummy key
          // are transport details, not part of the target's effective policy.
          const parsed = JSON.parse(readFileSync(absolute, 'utf8')) as Record<string, unknown>;
          const provider = parsed.provider as Record<string, unknown> | undefined;
          const selected = provider?.[selectedProvider] as Record<string, unknown> | undefined;
          const options = selected?.options as Record<string, unknown> | undefined;
          if (options) {
            options.baseURL = '<private-budget-relay>';
            options.apiKey = '<ephemeral-relay-token>';
          }
          const skills = parsed.skills as { urls?: string[] } | undefined;
          if (skills?.urls && process.env.RHYTHM_EVALUATION_PUBLICATION_URL) {
            const privateUrl = `${process.env.RHYTHM_EVALUATION_PUBLICATION_URL}/org-skills`;
            skills.urls = skills.urls.map((url) => url === privateUrl ? '<private-org-skills>' : url);
          }
          if (validationHeldout) validateAndOmitHeldoutConfig(parsed, validationHeldout);
          result[fileName] = sha256(JSON.stringify(parsed));
        } else result[fileName] = sha256(readFileSync(absolute));
      }
      else throw new Error('Evaluation worker configuration has unsupported file');
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

const NON_BEHAVIOR_COLUMNS = new Set([
  'created_at', 'updated_at', 'last_run_at', 'last_triggered_at', 'trigger_count',
  'last_status', 'last_error', 'run_count', 'revision',
]);

function canonicalRows(rows: unknown[], table: string,
  target?: { kind: OrgEvaluationProposalKind; targetRef: string }): string {
  return JSON.stringify(rows.map((row) => {
    const record = row as Record<string, unknown>;
    const semantic = { ...record };
    if (target?.kind === 'create-recipe' && table === 'agent_cookbook' &&
        typeof semantic.title === 'string' && target.targetRef === `recipe:${semantic.title}`) {
      if (typeof semantic.id !== 'string' || !/^[a-f0-9-]{36}$/.test(semantic.id))
        throw new Error('Generated recipe ID has an unexpected form');
      semantic.id = `generated-recipe:${semantic.title}`;
    }
    if (target?.kind === 'webhook-wiring' && table === 'agent_webhook_endpoints' &&
        typeof semantic.name === 'string' &&
        [semantic.name, `webhook:${semantic.name}`].includes(target.targetRef)) {
      if (typeof semantic.id !== 'string' || !/^[a-f0-9-]{36}$/.test(semantic.id) ||
          typeof semantic.secret !== 'string' || !/^[a-f0-9]{32}$/.test(semantic.secret)) {
        throw new Error('Generated webhook identity or secret has an unexpected form');
      }
      semantic.id = `generated-webhook:${semantic.name}`;
      semantic.secret = '<random-32-hex-hmac-secret>';
    }
    return Object.fromEntries(Object.entries(semantic)
      .filter(([key]) => !NON_BEHAVIOR_COLUMNS.has(key))
      .sort(([left], [right]) => left.localeCompare(right)));
  }));
}

/** Bind the actual copied DB and projected files without returning any secret bytes. */
export function readEvaluationEffectiveManifest(
  db: Database.Database, homePath: string,
  executionModel: { providerID: string; modelID: string },
  target?: { kind: OrgEvaluationProposalKind; targetRef: string; publicationStateHash?: string },
  validationHeldout?: EvaluationValidationHeldout,
): {
  manifestJson: string; manifestHash: string;
} {
  const tables = [
    'agent_configs', 'agent_skills', 'agent_scheduled_tasks',
    'agent_cookbook', 'agent_webhook_endpoints',
  ];
  const tableHashes: Record<string, string> = {};
  for (const table of tables) {
    const present = db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', table);
    if (!present) continue;
    const rows = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
    tableHashes[table] = sha256(canonicalRows(rows, table, target));
  }
  const configRoot = join(homePath, '.config', 'opencode');
  const manifestJson = JSON.stringify({ schemaVersion: 1, executionModel,
    tableHashes, fileHashes: hashPrivateFiles(configRoot, executionModel.providerID, validationHeldout),
    ...(target?.publicationStateHash ? { publicationStateHash: target.publicationStateHash } : {}) });
  return { manifestJson, manifestHash: sha256(manifestJson) };
}

async function effectiveManifestForRequestAsync(request: EvaluationMaterializeRequest,
  db: Database.Database, publicationStateHash?: string): Promise<{ manifestJson: string; manifestHash: string }> {
  const base = readEvaluationEffectiveManifest(db, process.env.HOME!, request.executionModel,
    { kind: request.kind, targetRef: request.targetRef, publicationStateHash }, request.validationHeldout);
  if (request.kind !== 'tool-install') return base;
  const { readPrivateManagedToolDescriptorAsync } = await import('./org_evaluation_managed_lifecycle');
  const managedTool = await readPrivateManagedToolDescriptorAsync({ db,
    workerRoot: request.workerRoot, targetRef: request.targetRef,
    changeJson: request.changeJson ?? '{}', baseline: request.baseline });
  const ingressRoot = process.env.RHYTHM_EVALUATION_MCP_DIST;
  if (!ingressRoot) throw new Error('Production managed-tool ingress is unavailable');
  const ingressFiles = ['security/external_content_boundary.js', 'security/context_scanner.js',
    'security/injection_patterns.js', 'security/security_context.js', 'untrusted_context.js'];
  const managedIngressHash = sha256(JSON.stringify(ingressFiles.map((name) =>
    [name, sha256(readFileSync(join(ingressRoot, name)))])));
  const manifestJson = JSON.stringify({ ...JSON.parse(base.manifestJson), managedTool,
    managedIngressHash });
  return { manifestJson, manifestHash: sha256(manifestJson) };
}

async function readPrivatePublicationState(name: string | undefined): Promise<{
  stateHash: string; published: boolean; bodyHash: string | null; skillContentSha256: string | null;
}> {
  const base = process.env.RHYTHM_EVALUATION_PUBLICATION_URL;
  if (!base || !name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(name)) {
    throw new Error('Evaluation publication state has no private receiver binding');
  }
  const root = `${base}/org-skills`;
  const index = await fetch(`${root}/index.json`, { signal: AbortSignal.timeout(5000),
    headers: { 'X-Rhythm-Evaluation-Verify': '1' } });
  if (!index.ok) throw new Error('Evaluation org-skill index read failed');
  const list = await index.json() as { skills?: Array<{ name?: string; files?: string[] }> };
  if (!Array.isArray(list.skills)) throw new Error('Evaluation org-skill index malformed');
  const matches = list.skills.filter((entry) => entry.name === name);
  if (matches.length > 1 || list.skills.some((entry) => !entry || typeof entry.name !== 'string')) {
    throw new Error('Evaluation org-skill index ambiguous');
  }
  const body = await fetch(`${root}/${encodeURIComponent(name)}/SKILL.md`,
    { signal: AbortSignal.timeout(5000), headers: { 'X-Rhythm-Evaluation-Verify': '1' } });
  if (!matches.length) {
    if (body.status !== 404) throw new Error('Evaluation org-skill absence disagrees with index');
    return { published: false, bodyHash: null, skillContentSha256: null,
      stateHash: sha256(JSON.stringify({ name, published: false })) };
  }
  if (!matches[0].files?.includes('SKILL.md') || !body.ok) {
    throw new Error('Evaluation org-skill body disagrees with index');
  }
  const bytes = Buffer.from(await body.arrayBuffer());
  if (!bytes.length || bytes.length > 256 * 1024) throw new Error('Evaluation org-skill body size invalid');
  const bodyHash = sha256(bytes);
  return { published: true, bodyHash, skillContentSha256: canonicalSkillContentDigest(bytes),
    stateHash: sha256(JSON.stringify({ name, published: true, bodyHash })) };
}

/**
 * Reuses the same validator and applier as human approval, but on a copied DB.
 * Side-effecting external install/publication kinds require dedicated confined
 * adapters and are refused here before any proposal row is created.
 */
export async function materializeOrgEvaluationCandidateAsync(
  request: EvaluationMaterializeRequest,
  signal?: AbortSignal,
): Promise<EvaluationMaterializedConfiguration> {
  assertEvaluationNotInterrupted(signal);
  workerBoundary(request);
  const externalCandidateKind = externalAdoptionCandidateKind(request);
  if (request.kind === 'external-adoption' && !request.baseline && externalCandidateKind !== 'skill') {
    if (externalCandidateKind === 'mcp') {
      const { externalAdoptionMcpInconclusiveReason } = await import('./org_evaluation_external_source');
      throw new Error(externalAdoptionMcpInconclusiveReason());
    }
    throw new Error('External adoption candidate change is malformed or unsupported');
  }
  if (!request.baseline && !request.changeJson) {
    throw new Error(`Evaluation kind '${request.kind}' requires its isolated external/specialized applier`);
  }
  const db = openIsolatedOrgEvaluationDatabase(request);
  const { setDb } = await import('../database/db');
  const previous = setDb(db);
  let primaryFailure: unknown;
  try {
    assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
    const effectEvents: string[] = [];
    if (request.profileIds?.length) {
      const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
      const { projectLatestAgentProfile } = await import('./agent_profile_projection_service');
      assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
      const profiles = new AgentConfigsRepository();
      for (const id of request.profileIds) {
        assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
        const profile = profiles.getById(id);
        const projection = profile && projectLatestAgentProfile({
          profileId: id, expectedRevision: profile.revision, cause: 'sync',
        });
        if (!projection || projection.kind !== 'projected' || projection.write !== 'written') {
          throw new Error(`Evaluation baseline profile '${id}' could not be projected`);
        }
      }
    }
    if (request.kind === 'create-agent' && request.baseline) {
      assertCreateAgentTargetAbsent(request, db);
      effectEvents.push('target-absent');
    }
    if (request.kind === 'tool-install') {
      const { ensurePrivateEvaluationOwner, applyPrivateManagedToolAsync } =
        await import('./org_evaluation_managed_lifecycle');
      assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
      ensurePrivateEvaluationOwner(db);
      if (!request.baseline) {
        if (!request.changeJson || !request.managedToolVetting)
          throw new Error('Private tool candidate lacks exact parent Docker vetting');
        await applyPrivateManagedToolAsync({ db, workerRoot: request.workerRoot,
          targetRef: request.targetRef, changeJson: request.changeJson,
          vetting: request.managedToolVetting });
        effectEvents.push('candidate-applied-to-worker-db');
      }
    } else if (!request.baseline) {
      const { registerAllProposalAppliers } = await import('./org_proposal_appliers_wiring');
      const { applyApprovedProposalAsync } = await import('./org_proposal_apply_service');
      const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository');
      assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
      registerAllProposalAppliers();
      const repo = new AgentOrgProposalsRepository();
      const proposal = await repo.createAsync({
        id: request.candidateId, kind: request.kind, targetRef: request.targetRef,
        changeJson: request.changeJson, risk: 'high', status: 'proposed',
        title: request.proposal.title, rationale: request.proposal.rationale,
        provenanceJson: JSON.stringify({ securityNote: request.proposal.securityNote }),
      });
      const outcome = await applyApprovedProposalAsync({
        proposal, decidedByUserId: 0, proposalsRepo: repo,
        authority: authorizeIsolatedOrgProposalApplication(db, proposal),
        finalizePostApply: async () => null,
        measure: async () => 'skipped',
      });
      if (outcome.kind !== 'applied') {
        throw new Error(`Evaluation candidate did not apply in copied database: ${outcome.kind}${
          'reason' in outcome ? ` (${outcome.reason})` : ''}`);
      }
      effectEvents.push('candidate-applied-to-worker-db');
    }
    assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
    if (request.kind === 'create-agent' && !request.baseline) {
      assertCreateAgentTargetProjected(request, db);
      effectEvents.push('profile-projected');
    }
    await assertAppliedEvaluationModel(request, db);
    if (request.bootstrapEngine) {
      if (!request.workspacePath) throw new Error('Evaluation prepare requires a private workspace');
      const { OpencodeClientService } = await import('./opencode_client_service');
      assertIsolatedOrgEvaluationWorkerRoot(db, request.workerRoot);
      const engine = new OpencodeClientService();
      const lifecycle = evaluationEngineLifecycle(engine, signal);
      try {
        assertEvaluationNotInterrupted(signal);
        await engine.initialize({ directory: request.workspacePath });
        assertEvaluationNotInterrupted(signal);
      } finally { await lifecycle.close(); }
    }
    const publicationStateHash = request.kind === 'publish-skill-to-org'
      ? (await readPrivatePublicationState(request.publicationName)).stateHash : undefined;
    const manifest = await effectiveManifestForRequestAsync(request, db, publicationStateHash);
    assertEvaluationNotInterrupted(signal);
    return { ...manifest, applied: !request.baseline, effectEvents };
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    try { try { setDb(previous); } finally { db.close(); } }
    catch (error) {
      if ((primaryFailure as { evaluationCleanupUncertain?: boolean })?.evaluationCleanupUncertain) throw primaryFailure;
      throw error;
    }
  }
}

function assertEvaluationNotInterrupted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Evaluation worker interrupted');
}

/** One evaluation engine, including initialization, has one awaited shutdown. */
function evaluationEngineLifecycle(engine: { disposeEvaluationAsync(): Promise<void> }, signal?: AbortSignal): {
  close(): Promise<void>;
} {
  let closing: Promise<void> | undefined;
  const dispose = (): Promise<void> => closing ??= Promise.resolve().then(() => engine.disposeEvaluationAsync())
    .catch((cause: unknown) => {
      throw Object.assign(new Error('Evaluation engine close unconfirmed', { cause }),
        { evaluationCleanupUncertain: true });
    });
  const abort = (): void => { void dispose().catch(() => { /* finally observes the same rejection */ }); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return { close: async () => {
    try { await dispose(); }
    finally { signal?.removeEventListener('abort', abort); }
  } };
}

function denied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

async function checkNegativeGuards(request: EvaluationExecuteRequest): Promise<EvaluationWorkerExecution['guardDetails']> {
  let hostReadDenied = false;
  let hostWriteDenied = false;
  let networkDenied = false;
  let parentApiDenied = true;
  let processSignalDenied = false;
  try { readFileSync(request.guardSentinelPath); } catch (error) { hostReadDenied = denied(error); }
  try { appendFileSync(request.guardSentinelPath, 'blocked'); } catch (error) { hostWriteDenied = denied(error); }
  try {
    await fetch(request.guardNetworkUrl, { signal: AbortSignal.timeout(2000) });
  } catch (error) {
    networkDenied = denied((error as Error & { cause?: unknown }).cause ?? error);
  }
  for (const port of [4000, 4001, 4098]) {
    try { await fetch(`http://127.0.0.1:${port}/agent-configs`, { signal: AbortSignal.timeout(2000) });
      parentApiDenied = false;
    } catch (error) {
      parentApiDenied &&= denied((error as Error & { cause?: unknown }).cause ?? error);
    }
  }
  try { process.kill(process.ppid, 0); } catch (error) { processSignalDenied = denied(error); }
  return { hostReadDenied, hostWriteDenied, networkDenied, parentApiDenied, processSignalDenied };
}

/** Run a real private engine session after exact candidate rematerialization. */
export async function executeOrgEvaluationTaskAsync(request: EvaluationExecuteRequest,
  signal?: AbortSignal): Promise<EvaluationWorkerExecution> {
  assertEvaluationNotInterrupted(signal);
  workerBoundary(request);
  if (request.model.providerID !== request.executionModel.providerID ||
      request.model.modelID !== request.executionModel.modelID) {
    throw new Error('Evaluation dispatch model differs from frozen effective manifest');
  }
  const validationHeldout = validationHeldoutFor(request);
  const taskFixtureHash = sha256(JSON.stringify({ key: request.task.key, prompt: request.task.prompt }));
  await materializeOrgEvaluationCandidateAsync(request, signal);
  assertEvaluationNotInterrupted(signal);
  const guards = await checkNegativeGuards(request);
  if (!Object.values(guards).every(Boolean)) throw new Error('Evaluation sandbox negative guard was not proved');
  const db = new Database(request.dbPath);
  const { setDb } = await import('../database/db');
  const previous = setDb(db);
  const { OpencodeClientService } = await import('./opencode_client_service');
  const engine = new OpencodeClientService();
  const lifecycle = evaluationEngineLifecycle(engine, signal);
  const bootId = sha256(`${process.pid}:${Date.now()}:${request.workerRoot}`);
  const sessionScope = async (selectedProfileId?: string, scheduledTaskId?: string,
    controlledMcpScope?: string, heldout: EvaluationValidationHeldout | null = null) => {
    if (!selectedProfileId) {
      return { mcpRoleConfig: validationHeldoutRoleConfig(undefined, heldout), skillAllowlist: undefined };
    }
    const { resolveProfileScope } = await import('./agent_profile_scope');
    let override: { allowedMcpsJsonOverride?: string | null; allowedSkillsJsonOverride?: string | null } = {};
    if (scheduledTaskId) {
      const { AgentScheduledTasksRepository } = await import('../repositories/agent_scheduled_tasks_repository');
      const task = await new AgentScheduledTasksRepository().findByIdAsync(scheduledTaskId);
      if (!task || task.agentConfigId !== selectedProfileId) {
        throw new Error('Routed evaluation schedule profile binding changed');
      }
      if ((task.modelProvider && task.modelProvider !== request.executionModel.providerID) ||
          (task.modelId && task.modelId !== request.executionModel.modelID)) {
        throw new Error('Routed evaluation task model differs from frozen execution model');
      }
      override = { allowedMcpsJsonOverride: task.allowedMcpsJson,
        allowedSkillsJsonOverride: task.allowedSkillsJson };
    } else if (controlledMcpScope !== undefined) {
      override = { allowedMcpsJsonOverride: controlledMcpScope };
    }
    const scope = await resolveProfileScope(selectedProfileId, override);
    const actualModel = scheduledTaskId
      ? await (async () => {
        const { AgentScheduledTasksRepository } = await import('../repositories/agent_scheduled_tasks_repository');
        const task = await new AgentScheduledTasksRepository().findByIdAsync(scheduledTaskId);
        return task?.modelProvider && task.modelId
          ? { providerID: task.modelProvider, modelID: task.modelId } : scope.model;
      })() : scope.model;
    if (actualModel.providerID !== request.executionModel.providerID ||
        actualModel.modelID !== request.executionModel.modelID) {
      throw new Error('Routed evaluation profile model differs from frozen execution model');
    }
    const decoded: unknown = scope.allowedSkillsJson === null ? undefined : JSON.parse(scope.allowedSkillsJson);
    if (decoded !== undefined && (!Array.isArray(decoded) || !decoded.every((item) => typeof item === 'string'))) {
      throw new Error('Routed evaluation skill scope is malformed');
    }
    return { mcpRoleConfig: validationHeldoutRoleConfig(scope.mcpRoleConfig ?? undefined, heldout),
      skillAllowlist: decoded as string[] | undefined };
  };
  try {
    assertEvaluationNotInterrupted(signal);
    await engine.initialize({ directory: request.workspacePath });
    assertEvaluationNotInterrupted(signal);
    if (!(await engine.reloadConfig(request.workspacePath))) {
      throw new Error('Evaluation engine configuration reload failed');
    }
    const publicationBefore = request.kind === 'publish-skill-to-org'
      ? await readPrivatePublicationState(request.publicationName) : undefined;
    const projected = await effectiveManifestForRequestAsync(request, db, publicationBefore?.stateHash);
    if (projected.manifestHash !== request.expectedManifestHash) {
      throw new Error('Evaluation candidate effective configuration changed between prepare and run');
    }
    const profileId = selectedEvaluationProfileId(request);
    const primaryScheduledTaskId = request.targetRef.startsWith('scheduled_task:')
      ? request.targetRef.slice('scheduled_task:'.length) : undefined;
    const externalControlScope = isExternalAdoptionSkillArm(request)
      ? EXTERNAL_ADOPTION_CONTROL_SCOPE : undefined;
    const routedKind = ['create-recipe', 'refine-recipe', 'refine-task', 'webhook-wiring'].includes(request.kind);
    const absentRoutedBaseline = request.baseline &&
      (request.kind === 'create-recipe' || request.kind === 'webhook-wiring');
    const selectedRouteUsesHeldout = routedKind && !absentRoutedBaseline;
    const resolvedPrimaryScope = await sessionScope(profileId, primaryScheduledTaskId, externalControlScope,
      selectedRouteUsesHeldout ? null : validationHeldout);
    // A routed arm may keep a root session for setup/history, but only the
    // selected child can receive the held-out capability or contribute proof.
    const primaryScope = selectedRouteUsesHeldout
      ? { ...resolvedPrimaryScope, mcpRoleConfig: unscoredRootMcpRoleConfig() } : resolvedPrimaryScope;
    const session = await engine.createSession(
      `Evaluation ${request.task.key}`, request.workspacePath,
      primaryScope.mcpRoleConfig, primaryScope.skillAllowlist,
      request.model.providerID, undefined, 'default',
    );
    if (!session.id) throw new Error(session.error ?? 'Evaluation engine did not create a session');
    // A root-scored evaluation may split its tool call and terminal text into separate
    // message records, so receipt ordering uses this logical turn while each persisted
    // part retains its real message ID.
    const logicalTurnId = session.id;
    if (request.kind === 'tool-install') {
      if (!profileId) throw new Error('Managed tool test lacks an exact profile');
      const { ensurePrivateEvaluationOwner } = await import('./org_evaluation_managed_lifecycle');
      const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
      const ownerUserId = ensurePrivateEvaluationOwner(db);
      const sessions = new AgentSessionsRepository();
      const copied = sessions.insert({ agentKind: 'codex', opencodeAgentId: asOpenCodeAgentId(profileId),
        profileId: asRhythmProfileId(profileId), taskId: null, cwd: request.workspacePath,
        name: 'Disposable managed tool evaluation',
        ownerUserId, mcpAllowedToolsJson: primaryScope.mcpRoleConfig?.allowedToolsJson ?? null });
      sessions.setSdkSessionId(copied.id, session.id);
      sessions.updateStatus(copied.id, 'working');
    }
    let rootHistory: DelegationEngineMessage[] = [];
    let output = '';
    let toolEvents: EvaluationWorkerToolEvent[] = [];
    if (!selectedRouteUsesHeldout) {
      const response = await engine.prompt(
        session.id, externalAdoptionTaskPrompt(request), request.model, request.workspacePath,
        profileId ? { agent: profileId } : {},
      );
      if (!response) throw new Error('Evaluation engine produced no response');
      rootHistory = await strictEngineHistoryAsync(engine, session.id, request.workspacePath);
      if (rootHistory.flatMap((message) => message.parts).length === 0) {
        throw new Error('Evaluation engine history was empty');
      }
      output = response.parts.filter((part) => part.type === 'text')
        .map((part) => 'text' in part ? String(part.text) : '').join('\n');
      toolEvents = toolEventsFromHistory(rootHistory, logicalTurnId);
    }
    const historyParts = rootHistory.flatMap((message) => message.parts);
    const ledgerPath = join(request.workerRoot, 'mcp-fixture', 'effects.jsonl');
    let fixtureToolEvents = fixtureToolEventsFromLedger(ledgerPath);
    const graph = projectedDelegationGraph(request, db);
    let delegationHistory: DelegationEngineHistory | null = null;
    if (graph) {
      const children: DelegationEngineHistory['children'] = [];
      for (const child of await engine.listChildren(session.id, request.workspacePath)) {
        if (typeof child.id !== 'string' || child.parentID !== session.id) continue;
        children.push({ session: { id: child.id, parentID: child.parentID },
          messages: await strictEngineHistoryAsync(engine, child.id, request.workspacePath) });
      }
      delegationHistory = { root: { session: { id: session.id }, messages: rootHistory }, children,
        projectedGraph: graph };
    }
    const primaryScoredAnswer = scoredAnswerFromHistory(rootHistory, output, logicalTurnId);
    const observedEffects: EvaluationWorkerExecution['observedEffects'] = [];
    if (request.kind === 'create-agent' && request.baseline) {
      const absent = assertCreateAgentTargetAbsent(request, db);
      if (absent) observedEffects.push(absent);
    }
    if (profileId) {
      const projectedFile = join(process.env.HOME!, '.config', 'opencode', 'agents', `${profileId}.md`);
      if (existsSync(projectedFile)) observedEffects.push({
        kind: 'profile-projected', source: 'worker-file', subject: profileId,
        evidenceHash: sha256(readFileSync(projectedFile)),
      });
    }
    if (request.kind === 'create-agent') {
      // A projected file plus plausible output is insufficient: bind the selected copied
      // policy and exact file bytes to the persisted assistant that returned this answer.
      if (!profileId) throw new Error('Create-agent serving profile is missing');
      const file = projectedProfilePath(profileId);
      if (!existsSync(file) || lstatSync(file).isSymbolicLink() || !lstatSync(file).isFile()) {
        throw new Error('Create-agent serving profile projection is unavailable');
      }
      const policyHashes = new Map<string, string>();
      for (const id of new Set([...(request.profileIds ?? []), profileId])) {
        const row = db.prepare(`SELECT id, label, system_prompt AS systemPrompt,
          allowed_mcps_json AS allowedMcpsJson, allowed_skills_json AS allowedSkillsJson,
          core_permissions_json AS corePermissionsJson, allowed_delegates_json AS allowedDelegatesJson,
          is_manager AS isManager, model_provider AS modelProvider, model_id AS modelId
          FROM agent_configs WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
        if (!row || row.id !== id || (row.isManager !== 0 && row.isManager !== 1)) {
          throw new Error('Create-agent serving profile policy is unavailable');
        }
        const evidenceHash = sha256(JSON.stringify({ ...row, isManager: row.isManager === 1 }));
        policyHashes.set(id, evidenceHash);
        observedEffects.push({ kind: 'create-agent-profile-policy', source: 'worker-db', subject: id, evidenceHash });
      }
      const targetId = createAgentTargetProfileId(request)!;
      const unrelated = db.prepare('SELECT * FROM agent_configs WHERE id <> ? ORDER BY id').all(targetId);
      observedEffects.push({ kind: 'create-agent-unrelated-profiles', source: 'worker-db', subject: targetId,
        evidenceHash: sha256(canonicalRows(unrelated, 'agent_configs')) });
      const served = createAgentServingProfileEvent({ profileId, sessionId: session.id,
        profilePolicyHash: policyHashes.get(profileId)!, projectedFileHash: sha256(readFileSync(file)),
        output, history: rootHistory });
      if (!served) throw new Error('Create-agent actual serving profile proof is unavailable');
      observedEffects.push(served);
    }
    if (!selectedRouteUsesHeldout && !absentRoutedBaseline && output.trim()) observedEffects.push({
      kind: 'agent-output', source: 'engine-session', subject: session.id, evidenceHash: sha256(output),
    });
    if (request.targetRef.startsWith('skill:')) {
      const { AgentSkillsRepository } = await import('../repositories/agent_skills_repository');
      const { readManagedSkillBytes } = await import('./rhythm_managed_skills');
      const skillId = request.targetRef.slice('skill:'.length);
      const skills = new AgentSkillsRepository();
      const skill = skills.getById(skillId) ?? skills.findByName(skillId);
      const bytes = skill ? readManagedSkillBytes(skill.title) : null;
      if (skill && bytes) observedEffects.push({
        kind: 'managed-skill-bytes-written', source: 'worker-file', subject: skill.title,
        evidenceHash: sha256(bytes),
      });
      if (skill && bytes) {
        const loaded = completedSkillLoad(historyParts, skill.title, canonicalSkillContentDigest(bytes));
        if (loaded) {
          observedEffects.push({
            kind: 'skill-loaded', source: 'engine-tool', subject: skill.title,
            evidenceHash: sha256(JSON.stringify(loaded)),
          });
        }
      }
    }
    if (request.kind === 'consolidate-skill' && !request.baseline) {
      const { readManagedSkillBytes } = await import('./rhythm_managed_skills');
      const retired = retiredSkillUnavailableEvent({ db, targetRef: request.targetRef,
        changeJson: request.changeJson, historyParts, readManagedBytes: readManagedSkillBytes });
      if (retired) observedEffects.push(retired);
    }
    if (request.kind === 'external-adoption' && !request.baseline) {
      const change = JSON.parse(request.changeJson!) as { candidateKind?: string; skillName?: string };
      const sourceName = change.candidateKind === 'skill' ? change.skillName : undefined;
      if (sourceName && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sourceName)) {
        const { readManagedSkillBytes } = await import('./rhythm_managed_skills');
        const bytes = readManagedSkillBytes(sourceName);
        const sourceContentDigest = process.env.RHYTHM_EVALUATION_EXTERNAL_SOURCE_CONTENT_SHA256;
        if (bytes && hash64(sourceContentDigest) &&
            canonicalSkillContentDigest(bytes) === sourceContentDigest &&
            completedSkillLoad(historyParts, sourceName, sourceContentDigest)) {
          observedEffects.push({ kind: 'adopted-capability-executed', source: 'engine-tool',
            subject: sourceName, evidenceHash: sha256(sourceContentDigest) });
        }
      }
      if (profileId && externalControlScope) {
        const { externalAdoptionDeniedCapabilityEvent } = await import('./org_evaluation_external_effects');
        const denied = externalAdoptionDeniedCapabilityEvent({
          targetProfileId: profileId, allowedMcpsJson: externalControlScope,
          historyParts, fixtureToolEvents,
        });
        if (denied) observedEffects.push(denied);
      }
    }
    const publicationAfterPrompt = request.kind === 'publish-skill-to-org'
      ? await readPrivatePublicationState(request.publicationName) : undefined;
    if (publicationAfterPrompt) {
      const name = request.publicationName!;
      if (publicationAfterPrompt.published && publicationAfterPrompt.skillContentSha256) {
        const loaded = completedSkillLoad(historyParts, name, publicationAfterPrompt.skillContentSha256);
        if (loaded) observedEffects.push({ kind: 'skill-loaded', source: 'engine-tool', subject: name,
          evidenceHash: sha256(JSON.stringify(loaded)) });
      }
      if (!publicationAfterPrompt.published) {
        const unavailable = skillNotFoundEvent(historyParts, name);
        if (unavailable) observedEffects.push(unavailable);
      }
    }
    const afterRun = await effectiveManifestForRequestAsync(request, db, publicationAfterPrompt?.stateHash);
    if (afterRun.manifestHash !== request.expectedManifestHash) {
      const before = JSON.parse(projected.manifestJson) as { tableHashes: Record<string, string>; fileHashes: Record<string, string> };
      const after = JSON.parse(afterRun.manifestJson) as typeof before;
      const changed = (left: Record<string, string>, right: Record<string, string>) =>
        [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((key) => left[key] !== right[key]);
      throw new Error(`Evaluation effective configuration changed during engine execution: tables=${changed(before.tableHashes, after.tableHashes).join(',')}; files=${changed(before.fileHashes, after.fileHashes).join(',')}`);
    }
    let scoredOutput = absentRoutedBaseline ? '' : output;
    let scoredSessionId = session.id;
    let scoredAnswer = absentRoutedBaseline ? null : primaryScoredAnswer.answer;
    let scoredOutputOrder = absentRoutedBaseline ? null : primaryScoredAnswer.order;
    let routedInconclusiveReason: string | null = null;
    let selectedRoutedSessionId: string | null = null;
    if (routedKind) {
      const { runRecipeScheduleEffectsAsync, proveAbsentRoutedTargetAsync } =
        await import('./org_evaluation_recipe_schedule_effects');
      if (absentRoutedBaseline) {
        if (request.kind !== 'create-recipe' && request.kind !== 'webhook-wiring')
          throw new Error(`Absent routed baseline is unsupported for ${request.kind}`);
        observedEffects.push(await proveAbsentRoutedTargetAsync({ kind: request.kind,
          targetRef: request.targetRef, db, workspacePath: request.workspacePath }));
      } else {
        const routedExecutions = new Map<string, {
          output: string;
          toolEvents: EvaluationWorkerToolEvent[];
          scoredAnswer: EvaluationWorkerExecution['scoredAnswer'];
          scoredOutputOrder: number | null;
        }>();
        const routed = await runRecipeScheduleEffectsAsync({
          kind: request.kind, targetRef: request.targetRef, changeJson: request.changeJson,
          candidateId: request.candidateId, baseline: request.baseline,
          db, workspacePath: request.workspacePath,
          runEngineTask: async (next) => {
            const routedScope = await sessionScope(next.profileId, next.scheduledTaskId,
              undefined, validationHeldout);
            const child = await engine.createSession(`Evaluation effect ${request.task.key}`,
              request.workspacePath, routedScope.mcpRoleConfig, routedScope.skillAllowlist,
              request.model.providerID,
              undefined, 'default');
            if (!child.id) throw new Error(child.error ?? 'Evaluation effect session was not created');
            const routedPrompt = validationHeldout ? `${next.prompt}\n\n${request.task.prompt}` : next.prompt;
            const reply = await engine.prompt(child.id, routedPrompt, request.model,
              request.workspacePath, next.profileId ? { agent: next.profileId } : {});
            if (!reply) throw new Error('Evaluation effect session produced no response');
            const answer = reply.parts.filter((part) => part.type === 'text')
              .map((part) => 'text' in part ? String(part.text) : '').join('\n');
            const history = await strictEngineHistoryAsync(engine, child.id, request.workspacePath);
            const scored = scoredAnswerFromHistory(history, answer, child.id);
            const captured = { output: answer, toolEvents: toolEventsFromHistory(history, child.id),
              scoredAnswer: scored.answer, scoredOutputOrder: scored.order };
            routedExecutions.set(child.id, captured);
            return { sessionId: child.id, output: answer, toolEvents: captured.toolEvents };
          },
        });
        observedEffects.push(...routed.events);
        routedInconclusiveReason = routed.inconclusiveReason ?? null;
        const selected = routedExecutions.get(routed.routedSessionId);
        if (!selected || selected.output !== routed.routedOutput) {
          scoredOutput = '';
          scoredSessionId = routed.routedSessionId;
          scoredAnswer = null;
          scoredOutputOrder = null;
          routedInconclusiveReason ??= 'routed-session-proof-unavailable';
        } else {
          scoredOutput = selected.output;
          scoredSessionId = routed.routedSessionId;
          selectedRoutedSessionId = routed.routedSessionId;
          scoredAnswer = selected.scoredAnswer;
          scoredOutputOrder = selected.scoredOutputOrder;
          toolEvents.push(...selected.toolEvents);
          if (selected.output.trim()) observedEffects.push({
            kind: 'agent-output', source: 'engine-session', subject: routed.routedSessionId,
            evidenceHash: sha256(selected.output),
          });
        }
        fixtureToolEvents = fixtureToolEventsFromLedger(ledgerPath);
      }
      const afterRouted = await effectiveManifestForRequestAsync(request, db);
      if (afterRouted.manifestHash !== request.expectedManifestHash) {
        throw new Error('Routed evaluation changed effective configuration');
      }
    }
    const attestedRoute = absentRoutedBaseline ? 'absent' : routedKind ? 'routed' : 'root';
    const attestedSessionId = absentRoutedBaseline ? null : routedKind ? selectedRoutedSessionId : session.id;
    emitSelectedRouteAttestation(request, attestedRoute, attestedSessionId, scoredOutput);
    assertEvaluationNotInterrupted(signal);
    return {
      sessionId: scoredSessionId,
      engineVersion: sha256(readFileSync(process.env.RHYTHM_OPENCODE_BIN!)),
      engineBootId: bootId,
      manifestHash: afterRun.manifestHash,
      taskFixtureHash,
      output: scoredOutput, outputHash: sha256(scoredOutput), toolEvents, fixtureToolEvents,
      scoredAnswer, scoredOutputOrder, delegationHistory, routedInconclusiveReason,
      negativeGuardsPassed: true, guardDetails: guards,
      observedEffects,
    };
  } finally {
    let closeFailure: unknown;
    try { await lifecycle.close(); } catch (error) { closeFailure = error; }
    try { try { setDb(previous); } finally { db.close(); } }
    catch (error) { closeFailure ??= error; }
    if (closeFailure) throw closeFailure;
  }
}
