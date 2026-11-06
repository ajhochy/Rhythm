import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { Request } from 'express';
import type { RevisionedAgentOrgProposal } from '../../models/agent_org_proposal';

/** Unit-service fixture: real ephemeral P-256 proof, never a verifier bypass.
 * HTTP suites must continue signing their actual authenticated GET projection.
 * Resolve modules after a caller's vi.resetModules(), just like the route helper.
 */
export async function createOrgProposalApplicationHuman(actorId: number, role: 'user' | 'admin' = 'admin') {
  const { env } = await import('../../config/env');
  const { canonicalHumanApprovalDecision, HUMAN_APPROVAL_CAPABILITY_HEADER } = await import('../../security/human_approval_security');
  const { authorizeOrgProposalHumanApplication, orgProposalHumanApprovalChallenge } = await import('../../security/org_proposal_human_authority');
  const { ToolSafetyReportsRepository } = await import('../../repositories/tool_safety_reports_repository');
  const { CONDITIONAL_TOOL_INSTALL_CONFIRMATION } = await import('../../services/tool_install_safety_policy');
  if (!Number.isSafeInteger(actorId) || actorId <= 0) throw new Error('Fixture requires an explicit positive human actor');
  const previous = { humanApprovalCapabilitySha256: env.humanApprovalCapabilitySha256,
    humanApprovalPublicKey: env.humanApprovalPublicKey };
  const capability = randomBytes(32).toString('base64url');
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = key.publicKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
  Object.assign(env, { humanApprovalCapabilitySha256: createHash('sha256').update(capability).digest('hex'),
    humanApprovalPublicKey: publicKey });
  async function approvalRequest(proposal: RevisionedAgentOrgProposal, conditional = false): Promise<Request> {
    const toolSafetyConfirmation = conditional ? CONDITIONAL_TOOL_INSTALL_CONFIRMATION : undefined;
    const toolSafetyReport = proposal.kind === 'tool-install'
      ? await new ToolSafetyReportsRepository().findByProposalIdAsync(proposal.id) : null;
    const challenge = orgProposalHumanApprovalChallenge(proposal, {
      approverUserId: actorId, toolSafetyConfirmation, toolSafetyReport,
    });
    const signature = sign('sha256', Buffer.from(canonicalHumanApprovalDecision({
      approvalId: proposal.id, status: 'approved', decisionNonce: challenge.decisionNonce,
      payloadDigest: challenge.payloadDigest,
    })), key.privateKey).toString('base64');
    return { params: { id: proposal.id }, auth: { user: { id: actorId, role } },
      header: (name: string) => name === HUMAN_APPROVAL_CAPABILITY_HEADER ? capability : undefined,
      body: { ...challenge, signature, ...(toolSafetyConfirmation ? { toolSafetyConfirmation } : {}) },
    } as unknown as Request;
  }
  return {
    actorId,
    restore() { Object.assign(env, previous); },
    approvalRequest,
    async authority(proposal: RevisionedAgentOrgProposal, conditional = false) {
      const req = await approvalRequest(proposal, conditional);
      return authorizeOrgProposalHumanApplication(req, proposal, req.body);
    },
    async rollbackAuthority(proposal: RevisionedAgentOrgProposal) {
      const { orgProposalRollbackChallenge, authorizeOrgProposalRollback } = await import('../../security/org_proposal_rollback_authority');
      // Real current fixture review/signature. UI suites must instead retain
      // the challenge actually displayed to the user until confirmation.
      const challenge = orgProposalRollbackChallenge(proposal, { id: actorId, role });
      const signature = sign('sha256', Buffer.from(canonicalHumanApprovalDecision({
        approvalId: proposal.id, status: 'approved', decisionNonce: challenge.decisionNonce,
        payloadDigest: challenge.payloadDigest,
      })), key.privateKey).toString('base64');
      const req = { auth: { user: { id: actorId, role } },
        header: (name: string) => name === HUMAN_APPROVAL_CAPABILITY_HEADER ? capability : undefined,
      } as unknown as Request;
      return authorizeOrgProposalRollback(req, proposal, { ...challenge, signature });
    },
  };
}

export type OrgProposalApplicationHuman = Awaited<ReturnType<typeof createOrgProposalApplicationHuman>>;
