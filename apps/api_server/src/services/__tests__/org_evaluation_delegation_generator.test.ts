import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '../../repositories/agent_configs_repository';
import { generateDelegationProposals } from '../generators/delegation_generator';

const config = (overrides: Partial<AgentConfig>): AgentConfig => ({
  id: 'profile',
  label: 'Profile',
  icon: 'agent',
  enabled: true,
  isAgent: true,
  isManager: false,
  systemPrompt: null,
  allowedMcpsJson: null,
  allowedSkillsJson: null,
  corePermissionsJson: null,
  allowedDelegatesJson: null,
  presetId: null,
  sortOrder: 0,
  createdAt: '2026-10-23T00:00:00.000Z',
  updatedAt: '2026-10-23T00:00:00.000Z',
  modelProvider: null,
  modelId: null,
  ocAgent: null,
  sessionSelectable: true,
  modelTierHint: null,
  defaultAnthropicAccountId: null,
  ...overrides,
});

describe('delegation proposal generation', () => {
  it('does not emit an addition that already exists in the manager graph', () => {
    // Bug: expand-delegation re-added an existing target, producing an unqualifiable no-op proposal.
    const proposals = generateDelegationProposals([{
      managerConfigId: 'manager',
      specialistConfigId: 'specialist',
      occurrences: 3,
      evidence: 'redo-session-1,redo-session-2,redo-session-3',
    }], [
      config({
        id: 'manager',
        label: 'Manager',
        isManager: true,
        allowedDelegatesJson: JSON.stringify(['specialist']),
      }),
      config({ id: 'specialist', label: 'Specialist' }),
    ]);

    expect(proposals).toEqual([]);
  });
});
