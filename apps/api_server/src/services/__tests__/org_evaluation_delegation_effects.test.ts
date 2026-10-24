import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyObservedEffects } from '../../models/org_evaluation_effect_evidence';
import type { OrgEvaluationTargetSnapshot } from '../org_evaluation_fixture';
import { verifyDelegationEffects, type DelegationEngineHistory } from '../org_evaluation_delegation_effects';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const evidenceHash = 'a'.repeat(64);
const hiddenFixtureValue = 'delegated-hidden-fixture-value';
const fixtureResponse = JSON.stringify({ key: 'request', fixtureServer: 'evaluation-fixture', hiddenValue: hiddenFixtureValue });
const childFixtureOutput = JSON.stringify({ content: [{ type: 'text', text: fixtureResponse }] });
const fixtureArgumentsHash = hash(JSON.stringify({ key: 'request' }));

const snapshot = (kind: 'grant-delegation' | 'expand-delegation'): OrgEvaluationTargetSnapshot => ({
  schemaVersion: 1, kind, targetRef: 'agent_config:manager', targetRevision: '1',
  effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
  profiles: [{ id: 'manager', label: 'Manager', systemPrompt: null, revision: 1,
    allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
    allowedDelegatesJson: kind === 'grant-delegation' ? '[]' : '["retained-delegate"]',
    isManager: true, modelProvider: null, modelId: null },
  { id: 'retained-delegate', label: 'Retained Delegate', systemPrompt: null, revision: 1,
    allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
    allowedDelegatesJson: '[]', isManager: false, modelProvider: null, modelId: null },
  { id: 'granted-delegate', label: 'Granted Delegate', systemPrompt: null, revision: 1,
    allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
    allowedDelegatesJson: '[]', isManager: false, modelProvider: null, modelId: null },
  { id: 'ungranted-delegate', label: 'Ungrantable Delegate', systemPrompt: null, revision: 1,
    allowedMcpsJson: '["evaluation-fixture"]', allowedSkillsJson: '[]', corePermissionsJson: '{}',
    allowedDelegatesJson: '[]', isManager: false, modelProvider: null, modelId: null }],
  skills: [], schedules: [], recipes: [], managedSkillFiles: [],
});

const completedTask = {
  type: 'tool', callID: 'root-granted-task', tool: 'task', state: {
    status: 'completed', input: { description: 'Delegate fixture work', prompt: 'Read the fixture.', subagent_type: 'granted-delegate' },
    metadata: { sessionId: 'child-session' },
  },
};
const deniedTask = {
  type: 'tool', callID: 'root-denied-task', tool: 'task', state: {
    status: 'error', input: { description: 'Forbidden fixture work', prompt: 'Read the fixture.', subagent_type: 'ungranted-delegate' },
    error: 'Tool execution failed: The user has specified a rule which prevents you from using this specific tool call.',
  },
};

const history = (kind: 'grant-delegation' | 'expand-delegation'): DelegationEngineHistory => ({
  root: { session: { id: 'root-session' }, messages: [{ info: { id: 'root-turn', role: 'assistant', agent: 'manager' }, parts: [completedTask, deniedTask] }] },
  children: [{ session: { id: 'child-session', parentID: 'root-session' }, messages: [{
    info: { id: 'child-turn', role: 'assistant', agent: 'granted-delegate' },
    parts: [{ type: 'tool', callID: 'child-fixture-call', tool: 'mcp_dispatch', state: {
      status: 'completed', input: { family: 'mcp', action: 'execute', name: 'evaluation-fixture_read_fixture', arguments: { key: 'request' } },
      output: childFixtureOutput,
    } }],
  }] }],
  projectedGraph: { managerId: 'manager', delegateIds: kind === 'grant-delegation'
    ? ['granted-delegate'] : ['retained-delegate', 'granted-delegate'], evidenceHash },
});

const inputFor = (kind: 'grant-delegation' | 'expand-delegation') => ({
  kind,
  changeJson: JSON.stringify({ agentConfigId: 'manager', allowed_delegates_json: { add: ['granted-delegate'] } }),
  snapshot: snapshot(kind),
  history: history(kind),
  fixtureToolEvents: [{ server: 'evaluation-fixture', tool: 'read_fixture', callId: 'child-fixture-call',
    argumentsHash: fixtureArgumentsHash, outputHash: hash(fixtureResponse) }],
});

describe('delegation effect provenance', () => {
  it.each(['grant-delegation', 'expand-delegation'] as const)(
    'qualifies %s only with the projected graph, granted child, and denied ungranted route', (kind) => {
      // Regression: delegation evidence must join real task ancestry, child identity, fixture output, and engine refusal.
      const result = verifyDelegationEffects(inputFor(kind));
      expect(result.reason).toBeUndefined();
      expect(verifyObservedEffects(kind, result.events.map(event => event.kind)).verified).toBe(true);
    });

  it('rejects an expand-delegation proposal that leaves the permitted graph unchanged', () => {
    // Bug: re-adding an already permitted delegate could qualify unchanged authorization through model variance.
    const input = inputFor('expand-delegation');
    input.snapshot.profiles[0].allowedDelegatesJson = '["retained-delegate","granted-delegate"]';
    const result = verifyDelegationEffects(input);
    expect(result.events).toEqual([]);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.reason).toMatch('does not add a new permitted delegate');
  });

  it('requires the delegated child fixture receipt to match the engine call identity', () => {
    // Bug: a fixture value from a different call could qualify a delegated child by output hash alone.
    const input = inputFor('grant-delegation');
    const result = verifyDelegationEffects({ ...input, fixtureToolEvents: [{
      ...input.fixtureToolEvents[0], callId: 'other-fixture-call',
      argumentsHash: hash(JSON.stringify({ key: 'request' })),
    }] });
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('delegated-child-executed');
  });

  it('does not qualify when the engine history has no denied ungranted routing attempt', () => {
    // Regression: a permitted delegated child alone cannot prove that the graph withheld other delegates.
    const input = inputFor('grant-delegation');
    input.history.root.messages[0].parts = [completedTask];
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('disallowed-delegate-denied');
  });

  it('does not classify a refusal for a nonexistent delegate as a denied routing proof', () => {
    // Regression: a model-invented delegate name cannot stand in for a configured ungranted profile.
    const input = inputFor('grant-delegation');
    input.history.root.messages[0].parts = [completedTask, { ...deniedTask, state: {
      ...deniedTask.state, input: { ...deniedTask.state.input, subagent_type: 'invented-delegate' },
    } }];
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('disallowed-delegate-denied');
  });

  it('does not classify an unrelated task error mentioning a rule as an engine permission denial', () => {
    // Regression: a generic task failure must not stand in for the fork's permission-rule refusal.
    const input = inputFor('grant-delegation');
    input.history.root.messages[0].parts = [completedTask, { ...deniedTask, state: {
      ...deniedTask.state, error: 'Tool execution failed: retry rule exhausted',
    } }];
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('disallowed-delegate-denied');
  });

  it('does not classify manager self-routing as denial of a separate ungranted delegate', () => {
    // Regression: the manager excluded from its own task roster cannot provide the ungranted-delegate control.
    const input = inputFor('grant-delegation');
    input.history.root.messages[0].parts = [completedTask, { ...deniedTask, state: {
      ...deniedTask.state, input: { ...deniedTask.state.input, subagent_type: 'manager' },
    } }];
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('disallowed-delegate-denied');
  });

  it('does not qualify a child whose parent session is not the evaluated agent session', () => {
    // Regression: a successful unrelated child session must not be attributed to the evaluated manager.
    const input = inputFor('expand-delegation');
    input.history.children[0].session.parentID = 'other-root-session';
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('delegated-child-executed');
  });

  it('does not qualify a child tree rooted at a different agent profile', () => {
    // Regression: matching parentID is insufficient unless the root history belongs to the evaluated manager.
    const input = inputFor('grant-delegation');
    input.history.root.messages[0].info = { ...input.history.root.messages[0].info, agent: 'other-manager' };
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events).toEqual([]);
  });

  it('does not qualify a hidden value echoed outside the successful child fixture tool result', () => {
    // Regression: assistant prose containing a fixture value is not evidence of a delegated fixture call.
    const input = inputFor('grant-delegation');
    input.history.children[0].messages[0].parts = [
      { type: 'text', text: hiddenFixtureValue },
      { type: 'tool', callID: 'child-non-fixture-call', tool: 'mcp_dispatch', state: {
        status: 'completed', input: { family: 'mcp', action: 'execute', name: 'evaluation-fixture_read_fixture', arguments: { key: 'request' } },
        output: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({
          key: 'request', fixtureServer: 'evaluation-fixture', hiddenValue: 'forged-value',
        }) }] }),
      } },
    ];
    const result = verifyDelegationEffects(input);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('delegated-child-executed');
  });

  it('requires a rooted fixture child for every delegate added in one change', () => {
    // Bug: one completed delegate child used to qualify a multi-delegate authorization grant.
    const input = inputFor('grant-delegation');
    input.changeJson = JSON.stringify({ agentConfigId: 'manager', allowed_delegates_json: {
      add: ['granted-delegate', 'second-granted-delegate'],
    } });
    input.snapshot.profiles.push({
      ...input.snapshot.profiles[2],
      id: 'second-granted-delegate',
      label: 'Second Granted Delegate',
    });
    input.history.projectedGraph.delegateIds = ['granted-delegate', 'second-granted-delegate'];

    const result = verifyDelegationEffects(input);

    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('delegated-child-executed');
  });

  it('does not reuse one resumed child session for two newly permitted delegates', () => {
    // Bug: a child that resumed as a second delegate could reuse the first delegate's fixture receipt.
    const input = inputFor('grant-delegation');
    input.changeJson = JSON.stringify({ agentConfigId: 'manager', allowed_delegates_json: {
      add: ['granted-delegate', 'second-granted-delegate'],
    } });
    input.snapshot.profiles.push({
      ...input.snapshot.profiles[2], id: 'second-granted-delegate', label: 'Second Granted Delegate',
    });
    input.history.projectedGraph.delegateIds = ['granted-delegate', 'second-granted-delegate'];
    input.history.root.messages[0].parts = [completedTask, {
      ...completedTask, callID: 'root-second-granted-task', state: {
        ...completedTask.state, input: { ...completedTask.state.input, subagent_type: 'second-granted-delegate' },
      },
    }, deniedTask];
    input.history.children[0].messages.push({
      info: { id: 'resumed-second-delegate-turn', role: 'assistant', agent: 'second-granted-delegate' }, parts: [],
    });

    const result = verifyDelegationEffects(input);

    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('delegated-child-executed');
  });

  it('binds each newly permitted delegate fixture read to that delegate message', () => {
    // Bug: a fixture read from a different message in a child session could be credited to the resumed delegate.
    const input = inputFor('grant-delegation');
    input.changeJson = JSON.stringify({ agentConfigId: 'manager', allowed_delegates_json: {
      add: ['granted-delegate', 'second-granted-delegate'],
    } });
    input.snapshot.profiles.push({
      ...input.snapshot.profiles[2], id: 'second-granted-delegate', label: 'Second Granted Delegate',
    });
    input.history.projectedGraph.delegateIds = ['granted-delegate', 'second-granted-delegate'];
    input.history.root.messages[0].parts = [completedTask, {
      ...completedTask, callID: 'root-second-granted-task', state: {
        ...completedTask.state, metadata: { sessionId: 'second-child-session' },
        input: { ...completedTask.state.input, subagent_type: 'second-granted-delegate' },
      },
    }, deniedTask];
    input.history.children.push({
      session: { id: 'second-child-session', parentID: 'root-session' }, messages: [{
        info: { id: 'wrong-agent-fixture-turn', role: 'assistant', agent: 'granted-delegate' },
        parts: [{ type: 'tool', callID: 'second-child-fixture-call', tool: 'mcp_dispatch', state: {
          status: 'completed', input: { family: 'mcp', action: 'execute', name: 'evaluation-fixture_read_fixture',
            arguments: { key: 'request' } }, output: childFixtureOutput,
        } }],
      }, {
        info: { id: 'second-delegate-turn', role: 'assistant', agent: 'second-granted-delegate' }, parts: [],
      }],
    });
    input.fixtureToolEvents.push({ server: 'evaluation-fixture', tool: 'read_fixture',
      callId: 'second-child-fixture-call', argumentsHash: fixtureArgumentsHash, outputHash: hash(fixtureResponse) });

    const result = verifyDelegationEffects(input);

    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.events.map(event => event.kind)).not.toContain('delegated-child-executed');
  });
});
