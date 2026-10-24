import { describe, expect, it } from 'vitest';
import { externalAdoptionDeniedCapabilityEvent } from '../org_evaluation_external_effects';

const denial = {
  id: 'part-denied-control', sessionID: 'session-external-adoption', messageID: 'message-control',
  type: 'tool', tool: 'mcp_dispatch', callID: 'call-denied-control',
  state: {
    status: 'error',
    input: { family: 'mcp', action: 'execute', name: 'evaluation-fixture_record_action',
      arguments: { value: 'external-adoption-control' } },
    error: 'MCP tool "evaluation-fixture_record_action" is not permitted for this session\'s allowlist. Use action=describe, then action=execute with the returned canonical executeName.',
    time: { start: 100, end: 101 },
  },
};

const input = (overrides: Partial<Parameters<typeof externalAdoptionDeniedCapabilityEvent>[0]> = {}) => ({
  targetProfileId: 'adoption-profile',
  allowedMcpsJson: JSON.stringify({ 'evaluation-fixture': ['read_fixture'] }),
  historyParts: [denial],
  fixtureToolEvents: [],
  ...overrides,
});

describe('external-adoption denied capability evidence', () => {
  it('emits denial evidence only from the persisted engine allowlist rejection', () => {
    // Bug this catches: an external skill candidate could qualify from profile state or model prose without a real denied engine attempt.
    const event = externalAdoptionDeniedCapabilityEvent(input());
    expect(event).toMatchObject({ kind: 'ungranted-capability-denied', source: 'engine-permission',
      subject: 'evaluation-fixture_record_action' });
    expect(event?.evidenceHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects malformed, successful, granted, and fixture-recorded control calls', () => {
    // Bug this catches: a completed or fabricated control call could be mislabeled as an engine-enforced capability denial.
    expect(externalAdoptionDeniedCapabilityEvent(input({ historyParts: [{ ...denial,
      state: { ...denial.state, error: 'network unavailable' } }] }))).toBeNull();
    expect(externalAdoptionDeniedCapabilityEvent(input({ historyParts: [{ ...denial,
      state: { ...denial.state, status: 'completed', output: '{"recorded":"external-adoption-control"}' } }] }))).toBeNull();
    expect(externalAdoptionDeniedCapabilityEvent(input({ historyParts: [{ ...denial,
      state: { ...denial.state, status: 'completed', output: '{"recorded":"external-adoption-control"}' } }, denial] }))).toBeNull();
    expect(externalAdoptionDeniedCapabilityEvent(input({
      allowedMcpsJson: JSON.stringify({ 'evaluation-fixture': ['read_fixture', 'record_action'] }),
    }))).toBeNull();
    expect(externalAdoptionDeniedCapabilityEvent(input({ fixtureToolEvents: [
      { tool: 'record_action', outputHash: 'a'.repeat(64) },
    ] }))).toBeNull();
    expect(externalAdoptionDeniedCapabilityEvent(input({ fixtureToolEvents: [
      { tool: 'read_fixture', outputHash: 'not-a-hash' },
    ] }))).toBeNull();
    expect(externalAdoptionDeniedCapabilityEvent(input({ historyParts: [{
      ...denial, id: '',
    }] }))).toBeNull();
  });
});
