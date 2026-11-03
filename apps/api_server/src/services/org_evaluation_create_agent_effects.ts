import { createHash } from 'node:crypto';
import type { OrgEvaluationEffectProof } from '../models/org_evaluation';
import type { DelegationEngineMessage } from './org_evaluation_delegation_effects';

/** Bind the selected copied profile and projection to the assistant that actually answered. */
export function createAgentServingProfileEvent(input: {
  profileId: string; sessionId: string; profilePolicyHash: string;
  projectedFileHash: string; output: string; history: DelegationEngineMessage[];
}): Omit<OrgEvaluationEffectProof['events'][number], 'observedAt'> | null {
  const identifier = /^[A-Za-z0-9._:-]{1,256}$/;
  if (!identifier.test(input.profileId) || !identifier.test(input.sessionId) ||
      !/^[a-f0-9]{64}$/.test(input.profilePolicyHash) ||
      !/^[a-f0-9]{64}$/.test(input.projectedFileHash) || !input.output.trim()) return null;
  const matches = input.history.filter(message => message.info.role === 'assistant' &&
    message.parts.filter(part => part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n') === input.output);
  if (matches.length !== 1) return null;
  const message = matches[0]!;
  if (!identifier.test(message.info.id) || message.info.agent !== input.profileId) return null;
  const textParts = message.parts.filter(part => part.type === 'text');
  if (!textParts.length || textParts.some(part => typeof part.id !== 'string' ||
      !identifier.test(part.id) || part.sessionID !== input.sessionId ||
      part.messageID !== message.info.id)) return null;
  const outputHash = createHash('sha256').update(input.output).digest('hex');
  return { kind: 'create-agent-profile-served', source: 'engine-session', subject: message.info.id,
    evidenceHash: createHash('sha256').update(JSON.stringify({ schemaVersion: 1,
      profileId: input.profileId, sessionId: input.sessionId, messageId: message.info.id,
      profilePolicyHash: input.profilePolicyHash, projectedFileHash: input.projectedFileHash,
      outputHash })).digest('hex') };
}
