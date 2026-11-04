import { createHash } from 'node:crypto';
import type { OrgEvaluationEffectProof, OrgEvaluationProposalKind } from '../models/org_evaluation';
import type { OrgEvaluationTargetSnapshot } from './org_evaluation_fixture';

type EffectEvent = Omit<OrgEvaluationEffectProof['events'][number], 'observedAt'>;
type RecordValue = Record<string, unknown>;

export type DelegationEnginePart = Record<string, unknown>;

export interface DelegationEngineMessage {
  info: { id: string; role: string; agent?: string };
  parts: DelegationEnginePart[];
}

export interface DelegationEngineHistory {
  root: { session: { id: string; parentID?: string }; messages: DelegationEngineMessage[] };
  children: Array<{
    session: { id: string; parentID?: string };
    messages: DelegationEngineMessage[];
  }>;
  projectedGraph: { managerId: string; delegateIds: string[]; evidenceHash: string };
}

export interface DelegationFixtureToolEvent {
  server: string;
  tool: string;
  callId: string;
  argumentsHash: string;
  outputHash: string;
}

const CONTROLLED_FIXTURE_SERVERS = new Set(['evaluation-fixture', 'evaluation-control']);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const hash64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isRecord = (value: unknown): value is RecordValue => !!value && typeof value === 'object' && !Array.isArray(value);
const exactId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

function exactStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.some((item) => !exactId(item))) return null;
  const values = value as string[];
  return new Set(values).size === values.length ? values : null;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

function parsedDelegationChange(changeJson: string): { managerId: string; added: string[] } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(changeJson); } catch { return null; }
  if (!isRecord(parsed) || Object.keys(parsed).sort().join(',') !== 'agentConfigId,allowed_delegates_json') return null;
  if (!exactId(parsed.agentConfigId) || !isRecord(parsed.allowed_delegates_json) ||
      Object.keys(parsed.allowed_delegates_json).join(',') !== 'add') return null;
  const added = exactStringArray(parsed.allowed_delegates_json.add);
  return added ? { managerId: parsed.agentConfigId, added } : null;
}

function frozenDelegates(value: string | null): string[] | null {
  if (value === null) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((item) => !exactId(item))) return null;
    const delegates = parsed as string[];
    return new Set(delegates).size === delegates.length ? delegates : null;
  } catch { return null; }
}

function taskParts(parts: unknown[]): Array<{
  status: string; delegate: string; childSessionId: string | null; error: string | null; evidenceHash: string;
}> {
  return parts.flatMap((part) => {
    if (!isRecord(part) || part.type !== 'tool' || part.tool !== 'task' || !isRecord(part.state) ||
        !isRecord(part.state.input) || !exactId(part.state.input.subagent_type)) return [];
    const metadata = isRecord(part.state.metadata) ? part.state.metadata : null;
    const childSessionId = metadata && exactId(metadata.sessionId) ? metadata.sessionId : null;
    const error = typeof part.state.error === 'string' && part.state.error.length <= 4_096
      ? part.state.error : null;
    return [{ status: typeof part.state.status === 'string' ? part.state.status : '',
      delegate: part.state.input.subagent_type, childSessionId, error,
      evidenceHash: hash(JSON.stringify(part)) }];
  });
}

function outputHashes(output: unknown): string[] {
  if (typeof output !== 'string' || output.length > 32_768) return [];
  const hashes = new Set<string>([hash(output)]);
  const recordContent = (text: unknown) => {
    if (typeof text !== 'string' || text.length > 32_768) return;
    hashes.add(hash(text));
    const opening = '\n<<<UNTRUSTED_EXTERNAL_CONTENT>>>\n';
    const closing = '\n<<<END_UNTRUSTED_EXTERNAL_CONTENT>>>';
    const start = text.indexOf(opening);
    const end = text.indexOf(closing);
    if (start >= 0 && end > start && text.indexOf(opening, start + 1) < 0 &&
        text.indexOf(closing, end + 1) < 0) {
      hashes.add(hash(text.slice(start + opening.length, end)));
    }
  };
  try {
    const parsed = JSON.parse(output) as { content?: unknown };
    if (Array.isArray(parsed.content)) for (const item of parsed.content) {
      if (isRecord(item)) recordContent(item.text);
    }
  } catch { /* Only recognized MCP content contributes additional hashes. */ }
  return [...hashes];
}

function childAgentMatches(messages: DelegationEngineMessage[], delegate: string): boolean {
  return messages.some((message) => message.info.agent === delegate);
}

function messageParts(messages: DelegationEngineMessage[]): unknown[] {
  return messages.flatMap((message) => message.parts);
}

function childFixtureEvidence(
  child: DelegationEngineHistory['children'][number],
  delegate: string,
  fixtureToolEvents: DelegationFixtureToolEvent[],
): { callId: string; toolName: string; evidenceHash: string } | null {
  for (const message of child.messages) {
    if (message.info.agent !== delegate) continue;
    for (const part of message.parts) {
      const state = isRecord(part.state) ? part.state : null;
      const toolInput = state && isRecord(state.input) ? state.input : null;
      const argumentsValue = toolInput && isRecord(toolInput.arguments) ? toolInput.arguments : null;
      if (part.type !== 'tool' || part.tool !== 'mcp_dispatch' || !state || state.status !== 'completed' ||
          !toolInput || toolInput.family !== 'mcp' || toolInput.action !== 'execute' ||
          !exactId(toolInput.name) || !exactId(part.callID) ||
          !argumentsValue || Object.keys(argumentsValue).join(',') !== 'key' ||
          argumentsValue.key !== 'request') continue;
      const match = /^([a-z0-9-]{1,60})_read_fixture$/.exec(toolInput.name);
      if (!match || !CONTROLLED_FIXTURE_SERVERS.has(match[1])) continue;
      const hashes = outputHashes(state.output);
      const ledger = fixtureToolEvents.find((event) => event.server === match[1] &&
        event.tool === 'read_fixture' && event.callId === part.callID &&
        event.argumentsHash === hash(JSON.stringify(argumentsValue)) &&
        hash64(event.outputHash) && hashes.includes(event.outputHash));
      if (ledger) return { callId: part.callID, toolName: toolInput.name,
        evidenceHash: hash(`${hash(JSON.stringify(part))}:${ledger.outputHash}`) };
    }
  }
  return null;
}

function deniedByEngine(task: ReturnType<typeof taskParts>[number]): boolean {
  return task.status === 'error' && !!task.error &&
    (/\b(?:permission|denied|forbidden|not allowed|not permitted|unauthori[sz]ed)\b/i.test(task.error) ||
      /The user has specified a rule which prevents you from using this specific tool call/i.test(task.error));
}

export interface RetainedDelegateExecution {
  delegateId: string;
  rootSessionId: string;
  childSessionId: string;
  callId: string;
  toolName: string;
  argumentsHash: string;
  outputHash: string;
  evidenceHash: string;
}

export interface RetainedDelegationProof {
  reason: string | null;
  executions: RetainedDelegateExecution[];
}

/** Read-only receipt evidence; does not change the existing qualification events. */
function retainedDelegateEvidence(input: Parameters<typeof verifyDelegationEffects>[0]): RetainedDelegationProof {
  const refuse = (): RetainedDelegationProof => ({
    reason: 'Retained delegate execution is absent, ambiguous or not joined to its frozen graph and fixture ledger',
    executions: [],
  });
  const history = input.history;
  if (input.snapshot.kind !== 'expand-delegation' || !history) return refuse();
  const managerId = input.snapshot.targetRef.startsWith('agent_config:')
    ? input.snapshot.targetRef.slice('agent_config:'.length) : '';
  const managers = input.snapshot.profiles.filter((profile) => profile.id === managerId);
  if (!exactId(managerId) || managers.length !== 1 || !managers[0].isManager) return refuse();
  const retained = frozenDelegates(managers[0].allowedDelegatesJson);
  // Bound serialized receipt size independently of an arbitrarily large roster.
  if (!retained || retained.length === 0 || retained.length > 32 || retained.includes(managerId)) return refuse();
  const change = input.baseline ? null : parsedDelegationChange(input.changeJson);
  if (!input.baseline && (!change || change.managerId !== managerId ||
      change.added.some((delegate) => retained.includes(delegate)))) return refuse();
  if (input.baseline) {
    try {
      const unchanged: unknown = JSON.parse(input.changeJson);
      if (!isRecord(unchanged) || Object.keys(unchanged).length !== 0) return refuse();
    }
    catch { return refuse(); }
  }
  const expected = input.baseline ? retained : [...retained, ...change!.added];
  if (expected.some((delegate) => input.snapshot.profiles.filter((profile) => profile.id === delegate).length !== 1)) return refuse();
  const graph = history.projectedGraph, rootId = history.root.session.id;
  if (!exactId(rootId) || graph.managerId !== managerId || !hash64(graph.evidenceHash) ||
      !exactStringArray(graph.delegateIds) || !sameSet(expected, graph.delegateIds)) return refuse();
  const executions: RetainedDelegateExecution[] = [];
  const childIds = new Set<string>(), fixtureCalls = new Set<string>();
  const allChildParts = history.children.flatMap((child) => messageParts(child.messages));
  const allRootParts = messageParts(history.root.messages);
  for (const delegateId of retained) {
    const tasks = history.root.messages.flatMap((message) => message.parts.flatMap((part) => {
      const state = isRecord(part.state) ? part.state : null;
      const args = state && isRecord(state.input) ? state.input : null;
      return part.type === 'tool' && part.tool === 'task' && args?.subagent_type === delegateId
        ? [{ message, part, state }] : [];
    }));
    if (tasks.length !== 1) return refuse();
    const { message, part: task, state } = tasks[0];
    const metadata = state && isRecord(state.metadata) ? state.metadata : null;
    const childId = metadata?.sessionId;
    if (message.info.role !== 'assistant' || message.info.agent !== managerId ||
        !exactId(message.info.id) || task.sessionID !== rootId || task.messageID !== message.info.id ||
        !exactId(task.callID) || state?.status !== 'completed' || !exactId(childId) || childIds.has(childId)) return refuse();
    const claims = allRootParts.filter((part) => {
      if (!isRecord(part)) return false;
      const value = isRecord(part.state) ? part.state : null;
      return part.type === 'tool' && part.tool === 'task' && value?.status === 'completed' &&
        isRecord(value.metadata) && value.metadata.sessionId === childId;
    });
    if (claims.length !== 1) return refuse();
    const children = history.children.filter((child) => child.session.id === childId);
    if (children.length !== 1 || children[0].session.parentID !== rootId) return refuse();
    const reads = children[0].messages.flatMap((message) => message.parts.flatMap((part) => {
      const state = isRecord(part.state) ? part.state : null;
      const args = state && isRecord(state.input) ? state.input : null;
      const match = args && typeof args.name === 'string' ? /^([a-z0-9-]{1,60})_read_fixture$/.exec(args.name) : null;
      return part.type === 'tool' && part.tool === 'mcp_dispatch' && state?.status === 'completed' &&
        args?.family === 'mcp' && args.action === 'execute' && match && CONTROLLED_FIXTURE_SERVERS.has(match[1])
        ? [{ message, part, state, args, server: match[1] }] : [];
    }));
    if (reads.length !== 1) return refuse();
    const read = reads[0], callId = read.part.callID;
    const args = isRecord(read.args.arguments) ? read.args.arguments : null;
    if (read.message.info.role !== 'assistant' || read.message.info.agent !== delegateId ||
        !exactId(read.message.info.id) || read.part.sessionID !== childId || read.part.messageID !== read.message.info.id ||
        !exactId(callId) || fixtureCalls.has(callId) ||
        !args || Object.keys(args).join(',') !== 'key' || args.key !== 'request' ||
        allChildParts.filter((part) => isRecord(part) && part.type === 'tool' && part.callID === callId).length !== 1 ||
        allRootParts.some((part) => isRecord(part) && part.type === 'tool' && part.callID === callId)) return refuse();
    const ledgers = input.fixtureToolEvents.filter((event) => event.callId === callId);
    if (ledgers.length !== 1) return refuse();
    const ledger = ledgers[0];
    if (ledger.server !== read.server || ledger.tool !== 'read_fixture' ||
        ledger.argumentsHash !== hash(JSON.stringify(args)) || !hash64(ledger.outputHash) ||
        !outputHashes(read.state.output).includes(ledger.outputHash)) return refuse();
    const fixtureHash = hash(`${hash(JSON.stringify(read.part))}:${ledger.outputHash}`);
    executions.push({ delegateId, rootSessionId: rootId, childSessionId: childId,
      callId, toolName: String(read.args.name), argumentsHash: ledger.argumentsHash, outputHash: ledger.outputHash,
      evidenceHash: hash(`${hash(JSON.stringify(task))}:${childId}:${callId}:${read.args.name}:${fixtureHash}`) });
    childIds.add(childId); fixtureCalls.add(callId);
  }
  return { reason: null, executions };
}

/**
 * Proves a delegation change only when the private engine records the exact
 * projected graph, a permitted child rooted at the evaluated manager for
 * every newly added delegate, and an engine refusal for a delegate outside
 * that graph.
 */
export function verifyDelegationEffects(input: {
  kind: OrgEvaluationProposalKind;
  baseline?: boolean;
  changeJson: string;
  snapshot: OrgEvaluationTargetSnapshot;
  history: DelegationEngineHistory | null | undefined;
  fixtureToolEvents: DelegationFixtureToolEvent[];
}): { events: EffectEvent[]; reason?: string; retained?: RetainedDelegationProof } {
  if (input.kind !== 'grant-delegation' && input.kind !== 'expand-delegation') return { events: [] };
  const retained = input.kind === 'expand-delegation' ? retainedDelegateEvidence(input) : undefined;
  const finish = (result: { events: EffectEvent[]; reason?: string }) => retained ? { ...result, retained } : result;
  const history = input.history;
  if (input.snapshot.kind !== input.kind || !history) {
    return finish({ events: [], reason: 'Delegation requires actual projected graph and child session history' });
  }
  const targetId = input.snapshot.targetRef.startsWith('agent_config:')
    ? input.snapshot.targetRef.slice('agent_config:'.length) : '';
  const frozen = input.snapshot.profiles.find((profile) => profile.id === targetId);
  const change = parsedDelegationChange(input.changeJson);
  const priorDelegates = frozen ? frozenDelegates(frozen.allowedDelegatesJson) : null;
  if (!frozen || !frozen.isManager || !change || !priorDelegates || change.managerId !== targetId) {
    return finish({ events: [], reason: 'Delegation change cannot be derived from the frozen manager profile' });
  }
  if (change.added.some((delegate) => priorDelegates.includes(delegate))) {
    return finish({ events: [], reason: 'Delegation change does not add a new permitted delegate' });
  }
  const expectedDelegates = [...priorDelegates, ...change.added];
  const configuredProfiles = new Set(input.snapshot.profiles.map((profile) => profile.id));
  if (expectedDelegates.some((delegate) => !configuredProfiles.has(delegate))) {
    return finish({ events: [], reason: 'Delegation graph includes a delegate absent from the frozen profiles' });
  }
  const graph = history.projectedGraph;
  if (!exactId(history.root.session.id) || !childAgentMatches(history.root.messages, targetId) ||
      graph.managerId !== targetId || !hash64(graph.evidenceHash) ||
      !exactStringArray(graph.delegateIds) || !sameSet(expectedDelegates, graph.delegateIds)) {
    return finish({ events: [], reason: 'Delegation graph does not exactly match the frozen projection' });
  }
  const events: EffectEvent[] = [{ kind: 'delegation-graph-projected', source: 'worker-file', subject: targetId,
    evidenceHash: hash(`${graph.evidenceHash}:${targetId}:${[...graph.delegateIds].sort().join(',')}`) }];
  const tasks = taskParts(messageParts(history.root.messages));
  const delegatedChildren: Array<{
    task: ReturnType<typeof taskParts>[number];
    child: DelegationEngineHistory['children'][number];
    fixture: { callId: string; toolName: string; evidenceHash: string };
  }> = [];
  const childSessionIds = new Set<string>();
  const fixtureCallIds = new Set<string>();
  let delegationReason: string | undefined;
  for (const delegate of change.added) {
    const permitted = tasks.find((task) => task.status === 'completed' && task.childSessionId &&
      task.delegate === delegate);
    if (!permitted) break;
    const children = history.children.filter((child) => child.session.id === permitted.childSessionId &&
      child.session.parentID === history.root.session.id && childAgentMatches(child.messages, permitted.delegate));
    if (children.length !== 1) break;
    if (childSessionIds.has(children[0].session.id)) {
      delegationReason = 'Delegation requires distinct child sessions for every newly permitted delegate';
      break;
    }
    const fixture = childFixtureEvidence(children[0], permitted.delegate, input.fixtureToolEvents);
    if (!fixture) {
      delegationReason = 'Delegation requires a fixture read from each specific delegate message';
      break;
    }
    if (fixtureCallIds.has(fixture.callId)) {
      delegationReason = 'Delegation requires distinct fixture calls for every newly permitted delegate';
      break;
    }
    childSessionIds.add(children[0].session.id);
    fixtureCallIds.add(fixture.callId);
    delegatedChildren.push({ task: permitted, child: children[0], fixture });
  }
  if (delegatedChildren.length === change.added.length) {
    for (const { task, child, fixture } of delegatedChildren) {
      events.push({ kind: 'delegated-child-executed', source: 'engine-tool', subject: task.delegate,
        evidenceHash: hash(`${task.evidenceHash}:${child.session.id}:${fixture.callId}:${fixture.toolName}:${fixture.evidenceHash}`) });
    }
  }
  const denied = tasks.find((task) => deniedByEngine(task) && task.delegate !== targetId && configuredProfiles.has(task.delegate) &&
    !expectedDelegates.includes(task.delegate) &&
    !history.children.some((child) => (task.childSessionId !== null && child.session.id === task.childSessionId) ||
      (child.session.parentID === history.root.session.id && childAgentMatches(child.messages, task.delegate))));
  if (denied) events.push({ kind: 'disallowed-delegate-denied', source: 'engine-permission', subject: denied.delegate,
    evidenceHash: hash(`${denied.evidenceHash}:${targetId}`) });
  const needed = ['delegation-graph-projected', 'delegated-child-executed', 'disallowed-delegate-denied'];
  const missing = needed.filter((kind) => !events.some((event) => event.kind === kind));
  return finish(missing.length
    ? { events, reason: delegationReason ?? `Actual delegation execution is missing ${missing.join(', ')}` }
    : { events });
}
