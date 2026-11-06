import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

type DisplayedChallenge = {
  proposalRevision: number;
  decisionNonce: string;
  payloadDigest: string;
};

/** Ephemeral fixture keys only. Resolve env after the caller's vi.resetModules(). */
export async function createOrgProposalRouteHuman() {
  const { env } = await import('../../config/env');
  const { canonicalHumanApprovalDecision } = await import('../../security/human_approval_security');
  const previous = {
    humanApprovalCapabilitySha256: env.humanApprovalCapabilitySha256,
    humanApprovalPublicKey: env.humanApprovalPublicKey,
  };
  const capability = randomBytes(32).toString('base64url');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  Object.assign(env, {
    humanApprovalCapabilitySha256: createHash('sha256').update(capability).digest('hex'),
    humanApprovalPublicKey: raw.toString('base64'),
  });

  return {
    capabilityHeader: { 'X-Rhythm-Human-Approval': capability },
    restore() { Object.assign(env, previous); },
    /** Capture the actual displayed server challenge once, before starting the action/race. */
    async displayedDecision(baseUrl: string, headers: Record<string, string>, proposalId: string,
      options: { status?: string; conditional?: boolean; rollback?: boolean } = {}): Promise<DisplayedChallenge & { signature: string }> {
      const response = await fetch(`${baseUrl}/agent-org-proposals?status=${encodeURIComponent(options.status ?? 'proposed')}`, { headers });
      if (response.status !== 200) throw new Error('Fixture could not display its authenticated proposal queue');
      const rows = await response.json() as Array<Record<string, unknown>>;
      const row = rows.find(item => item.id === proposalId);
      const field = options.rollback ? 'humanRollbackChallenge' : options.conditional ? 'humanApprovalConditionalChallenge' : 'humanApprovalChallenge';
      const challenge = row?.[field] as DisplayedChallenge | undefined;
      if (!challenge || !Number.isSafeInteger(challenge.proposalRevision) || challenge.proposalRevision < 0 ||
          !/^org_\d+_[a-f0-9]{32}$/.test(challenge.decisionNonce) || !/^[a-f0-9]{64}$/.test(challenge.payloadDigest)) {
        throw new Error('Fixture requires the exact displayed server human approval challenge');
      }
      const decision = {
        proposalRevision: challenge.proposalRevision,
        decisionNonce: challenge.decisionNonce,
        payloadDigest: challenge.payloadDigest,
      };
      return { ...decision, signature: sign('sha256', Buffer.from(canonicalHumanApprovalDecision({
        approvalId: proposalId, status: 'approved', decisionNonce: decision.decisionNonce,
        payloadDigest: decision.payloadDigest,
      })), privateKey).toString('base64') };
    },
  };
}

export type OrgProposalRouteHuman = Awaited<ReturnType<typeof createOrgProposalRouteHuman>>;
