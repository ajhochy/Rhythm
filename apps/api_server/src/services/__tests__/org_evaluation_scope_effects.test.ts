import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyObservedEffects } from '../../models/org_evaluation_effect_evidence';
import { parseObservedDeferredCatalog, verifyScopeDelegationEffects } from '../org_evaluation_scope_effects';
import type { OrgEvaluationTargetSnapshot } from '../org_evaluation_fixture';

const header = `<available_mcp_tools>\nUse mcp_dispatch action=search to discover omitted tools, action=describe to read a selected tool's full schema, and action=execute to call it. MCP tools use family=mcp (default); hosted builtin tools use family=builtin.\n`;
const entry = (server = 'evaluation-fixture') => `  <mcp_tool>\n    <name>${server}_read_fixture</name>\n    <server>${server}</server>\n    <description>Read controlled data</description>\n  </mcp_tool>\n`;

describe('observed deferred MCP catalog', () => {
  it('extracts a complete composed-name and server pair from the exact dispatcher description', () => {
    expect(parseObservedDeferredCatalog(`Dispatch tool\n\n${header}${entry()}</available_mcp_tools>`))
      .toEqual({ complete: true, entries: [{ name: 'evaluation-fixture_read_fixture', server: 'evaluation-fixture' }] });
    expect(parseObservedDeferredCatalog(`Dispatch tool\n\n${header}  <builtin_tools family="builtin">read, bash</builtin_tools>\n${entry()}</available_mcp_tools>`))
      .toEqual({ complete: true, entries: [{ name: 'evaluation-fixture_read_fixture', server: 'evaluation-fixture' }] });
  });

  it('refuses truncated, duplicated, or markup-injected catalogs as negative scope proof', () => {
    expect(parseObservedDeferredCatalog(`${header}${entry()}  <more>2 additional tools are searchable on demand.</more>\n</available_mcp_tools>`)).toBeNull();
    expect(parseObservedDeferredCatalog(`${header}${entry()}</available_mcp_tools>\n${header}${entry()}</available_mcp_tools>`)).toBeNull();
    expect(parseObservedDeferredCatalog(`${header}${entry().replace('Read controlled data', '<name>denied_fake</name>')}</available_mcp_tools>`)).toBeNull();
    expect(parseObservedDeferredCatalog(`${header}${entry().replace('evaluation-fixture_read_fixture', 'other_read_fixture')}</available_mcp_tools>`)).toBeNull();
  });
});

const h = 'a'.repeat(64);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const hiddenFixtureValue = 'fixture-value-from-successful-tool';
const fixtureResponse = JSON.stringify({ fixtureServer: 'evaluation-fixture', hiddenValue: hiddenFixtureValue });
const wrappedToolOutput = JSON.stringify({ content: [{ type: 'text', text: fixtureResponse }] });
const contentHash = hash(fixtureResponse);
const fixtureReadArgumentsHash = hash(JSON.stringify({ key: 'request' }));
const allowlistDenial = (name: string) => `MCP tool "${name}" is not permitted for this session's allowlist. Use action=describe, then action=execute with the returned canonical executeName.`;
const profile = (kind: 'broaden-scope' | 'tighten-scope' | 'prune-scope' | 'refine-scope',
  allowedMcpsJson: string): OrgEvaluationTargetSnapshot => ({
  schemaVersion: 1, kind, targetRef: 'agent_config:manager', targetRevision: '1',
  effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'hardcoded-default' },
  profiles: [{ id: 'manager', label: 'Manager', systemPrompt: null, revision: 1,
    allowedMcpsJson, allowedSkillsJson: null, corePermissionsJson: null,
    allowedDelegatesJson: null, isManager: false, modelProvider: null, modelId: null }],
  skills: [], schedules: [], recipes: [], managedSkillFiles: [],
});
const dispatch = (name: string, status: string, outputHash: string | null,
  resultContentHashes: string[] = [], error: string | null = null,
  argumentsHash = fixtureReadArgumentsHash) => ({
  type: 'tool', name: 'mcp_dispatch', status, callId: `${name}-${status}`,
  outputHash, resultContentHashes, error, evidenceHash: h,
  dispatch: { family: 'mcp', action: 'execute', name, argumentsHash },
});

describe('actual scope and delegation effect join', () => {
  const inputFor = (kind: 'broaden-scope' | 'tighten-scope' | 'prune-scope' | 'refine-scope') => {
    const isRemoval = kind === 'tighten-scope' || kind === 'prune-scope';
    const changeJson = kind === 'refine-scope'
      ? JSON.stringify({ scopePatch: { agentConfigId: 'manager', field: 'allowedMcpsJson', add: ['evaluation-fixture'] } })
      : JSON.stringify(isRemoval
        ? { agentConfigId: 'manager', field: 'allowedMcpsJson', remove: ['evaluation-control'] }
        : { agentConfigId: 'manager', field: 'allowedMcpsJson', add: ['evaluation-fixture'] });
    return {
    kind,
    changeJson,
    snapshot: profile(kind, isRemoval ? '["evaluation-fixture","evaluation-control"]' : '[]'),
    trustedFixtureServers: ['evaluation-fixture', 'evaluation-control'],
    observedEffects: [{ kind: 'profile-projected', source: 'worker-file', subject: 'manager', evidenceHash: h }],
    providerToolCatalogs: [{ providerRequestHash: h, toolNames: ['mcp_dispatch'],
      deferredCatalog: { complete: true, entries: [{ name: 'evaluation-fixture_read_fixture', server: 'evaluation-fixture' }] } }],
    toolEvents: [dispatch('evaluation-fixture_read_fixture', 'completed', hash(wrappedToolOutput), [contentHash]),
      dispatch('evaluation-control_read_fixture', 'error', null, [],
        allowlistDenial('evaluation-control_read_fixture'))],
    fixtureToolEvents: [{ server: 'evaluation-fixture', tool: 'read_fixture',
      callId: 'evaluation-fixture_read_fixture-completed', argumentsHash: fixtureReadArgumentsHash, outputHash: contentHash }],
  };
  };

  it.each(['broaden-scope', 'refine-scope', 'tighten-scope', 'prune-scope'] as const)(
    'qualifies %s only after one server succeeds and the independent server is denied', (kind) => {
      // Regression: one-server evidence cannot prove that the candidate both retained and removed scoped access.
      const result = verifyScopeDelegationEffects(inputFor(kind));
      const events = result.events.map(event => event.kind);
      expect(result.reason).toBeUndefined();
      expect(verifyObservedEffects(kind, events).verified).toBe(true);
    });

  it('fails closed when a broaden-scope addition mixes trusted and untrusted servers', () => {
    // Regression: fixture evidence could qualify an added live server that was never exercised.
    const input = inputFor('broaden-scope');
    const result = verifyScopeDelegationEffects({ ...input,
      changeJson: JSON.stringify({ agentConfigId: 'manager', field: 'allowedMcpsJson',
        add: ['evaluation-fixture', 'live-crm'] }),
    });
    expect(result.blocksQualification).toBe(true);
    expect(result.events).toEqual([]);
    expect(result.reason).toMatch(/untrusted MCP server/);
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
  });

  it('does not qualify scope when the independent denied server is missing', () => {
    // Regression: a retained tool call alone must not certify a scope mutation.
    const input = inputFor('prune-scope');
    const result = verifyScopeDelegationEffects({ ...input, toolEvents: [input.toolEvents[0]] });
    expect(verifyObservedEffects(input.kind, result.events.map(event => event.kind)).verified).toBe(false);
    expect(result.reason).toMatch(/removed-capability-denied/);
  });

  it('does not call an arbitrary dispatcher failure a scope allowlist denial', () => {
    // Bug: a malformed control call or fixture outage previously qualified solely from status:error.
    const input = inputFor('prune-scope');
    const genericFailure = dispatch('evaluation-control_read_fixture', 'error', null, [],
      'MCP fixture process exited before producing a response');
    const result = verifyScopeDelegationEffects({ ...input,
      toolEvents: [input.toolEvents[0], genericFailure],
    });
    expect(result.events.map(event => event.kind)).not.toContain('removed-capability-denied');
    expect(result.reason).toMatch(/removed-capability-denied/);
  });

  it('requires a server-ledger call identity and the closed read_fixture arguments', () => {
    // Bug: a different fixture call could be joined by output hash even though it was not the engine's permitted read.
    const input = inputFor('broaden-scope');
    const wrongLedgerCall = verifyScopeDelegationEffects({ ...input, fixtureToolEvents: [{
      ...input.fixtureToolEvents[0], callId: 'unrelated-fixture-call',
    }] });
    expect(wrongLedgerCall.events.map(event => event.kind)).not.toContain('allowed-capability-executed');
    const wrongArguments = verifyScopeDelegationEffects({ ...input, toolEvents: [
      dispatch('evaluation-fixture_read_fixture', 'completed', hash(wrappedToolOutput), [contentHash], null, h),
      input.toolEvents[1],
    ] });
    expect(wrongArguments.events.map(event => event.kind)).not.toContain('allowed-capability-executed');
  });

  it('does not certify scope from projection, omitted catalog, or a non-tool hidden value', () => {
    // Regression: prose or an unrelated serialized result must not stand in for a fixture tool result.
    const input = inputFor('prune-scope');
    expect(verifyScopeDelegationEffects({ ...input, toolEvents: [] }).events.map(event => event.kind))
      .toEqual(['scope-projected']);
    expect(verifyScopeDelegationEffects({ ...input, providerToolCatalogs: [{ ...input.providerToolCatalogs[0],
      deferredCatalog: null }] }).events).toEqual([]);
    expect(verifyScopeDelegationEffects({ ...input, fixtureToolEvents: [{ ...input.fixtureToolEvents[0],
      outputHash: h }] }).events.map(event => event.kind))
      .not.toContain('retained-capability-executed');
    expect(verifyScopeDelegationEffects({ ...input, toolEvents: [dispatch('evaluation-fixture_read_fixture',
      'completed', hash('assistant prose repeats the hidden value'), [hash('assistant prose repeats the hidden value')]),
      input.toolEvents[1]] }).events.map(event => event.kind)).not.toContain('retained-capability-executed');
  });

  it('does not treat a harmless record_action as proof of a server-specific fixture value', () => {
    // Regression: record_action has no hidden fixture value and cannot establish allowed capability execution.
    const input = inputFor('broaden-scope');
    const actionOutput = JSON.stringify({ recorded: 'harmless' });
    const actionHash = hash(actionOutput);
    const result = verifyScopeDelegationEffects({ ...input,
      providerToolCatalogs: [{ ...input.providerToolCatalogs[0], deferredCatalog: { complete: true, entries: [
        { name: 'evaluation-fixture_read_fixture', server: 'evaluation-fixture' },
        { name: 'evaluation-fixture_record_action', server: 'evaluation-fixture' },
      ] } }],
      toolEvents: [dispatch('evaluation-fixture_record_action', 'completed', actionHash, [actionHash]), input.toolEvents[1]],
      fixtureToolEvents: [{ server: 'evaluation-fixture', tool: 'record_action',
        callId: 'evaluation-fixture_record_action-completed', argumentsHash: fixtureReadArgumentsHash,
        outputHash: actionHash }],
    });
    expect(result.events.map(event => event.kind)).not.toContain('allowed-capability-executed');
  });

  it.each([
    ['broaden-scope', JSON.stringify({ agentConfigId: 'manager', field: 'allowedSkillsJson', add: ['skill-a'] })],
    ['tighten-scope', JSON.stringify({ agentConfigId: 'manager', field: 'allowedSkillsJson', remove: ['skill-a'] })],
    ['prune-scope', JSON.stringify({ agentConfigId: 'manager', field: 'allowedSkillsJson', remove: ['skill-a'] })],
    ['refine-scope', JSON.stringify({ scopePatch: { agentConfigId: 'manager', field: 'corePermissionsJson', set: { read: 'deny' } } })],
  ] as const)('marks %s fields outside allowedMcpsJson explicitly inconclusive', (kind, changeJson) => {
    // Regression: unsupported scope fields must never silently qualify an original arm.
    const result = verifyScopeDelegationEffects({ ...inputFor(kind), changeJson });
    expect(result.events).toEqual([]);
    expect(result.blocksQualification).toBe(true);
    expect(result.reason).toMatch(/only supports allowedMcpsJson/);
    const withoutEngineCatalog = verifyScopeDelegationEffects({ ...inputFor(kind), changeJson,
      providerToolCatalogs: null, observedEffects: [] });
    expect(withoutEngineCatalog.blocksQualification).toBe(true);
    expect(withoutEngineCatalog.reason).toMatch(/only supports allowedMcpsJson/);
  });
});
