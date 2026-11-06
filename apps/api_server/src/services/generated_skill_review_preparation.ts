import { load as loadYaml } from 'js-yaml';
import { env } from '../config/env';
import { getDb } from '../database/db';
import { AppError } from '../errors/app_error';
import type { AgentOrgProposal, RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { captureGeneratedSkillReview, projectGeneratedSkillReview } from './generated_skill_review';
import { stripFrontmatterBlock } from './skill_frontmatter';

type LegacyAction = 'promote-legacy' | 'replace-legacy' | 'disable-legacy';
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Pure stored recommendation, not an actionable publication review or fresh target read. */
export function projectLegacySkillPreparation(proposal: AgentOrgProposal) {
  try {
    const meta: unknown = JSON.parse(proposal.provenanceJson ?? 'null');
    const change: unknown = JSON.parse(proposal.changeJson ?? 'null');
    if (proposal.kind !== 'refine-skill' || proposal.status !== 'proposed' || proposal.beforeSnapshotJson !== null ||
        proposal.decidedByUserId !== null || !Number.isSafeInteger(proposal.revision) || (proposal.revision ?? -1) < 0 ||
        !Number.isSafeInteger(proposal.ownerUserId) || (proposal.ownerUserId ?? 0) <= 0 || !record(meta) || !record(change) ||
        meta.source !== 'automatic-skill-review' || meta.humanReviewRequired !== true ||
        !['legacy-harvest-review', 'harvested-rewrite', 'bounded-harvest-review'].includes(String(meta.generatedBy)) ||
        typeof meta.sourceSessionId !== 'string' || !meta.sourceSessionId.trim() ||
        Object.keys(change).sort().join(',') !== 'description,generatedSkillReview,priorBody,revisedBody,skillName' ||
        typeof change.skillName !== 'string' || !change.skillName.trim() || change.skillName.length > 120 ||
        proposal.targetRef !== `skill:${change.skillName}` || typeof change.priorBody !== 'string' || !change.priorBody.trim() || change.priorBody.length > 12000 ||
        typeof change.revisedBody !== 'string' || !change.revisedBody.trim() || change.revisedBody.length > 12000 ||
        !(change.description === null || typeof change.description === 'string' && change.description.length <= 1000)) return null;
    const marker = change.generatedSkillReview;
    if (!record(marker) || Object.keys(marker).sort().join(',') !== 'expectedPriorBody,intent,version' ||
        marker.version !== 1 || marker.intent !== 'refine' || marker.expectedPriorBody !== change.priorBody) return null;
    return { kind: 'legacy-skill-preparation-v1' as const, proposalRevision: proposal.revision!,
      skillName: change.skillName, description: change.description as string | null,
      priorBody: change.priorBody, candidateBody: change.revisedBody };
  } catch { return null; }
}

/** Capture and persist a new exact review only. The separate signed approval is mandatory. */
export async function prepareLegacyGeneratedSkillReview(id: string, ownerUserId: number, input: unknown) {
  if (env.dbClient !== 'sqlite') throw new AppError(503, 'GENERATED_SKILL_UNAVAILABLE', 'Generated local skill preparation requires the local workspace');
  if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0) throw AppError.unauthorized('Sign in to prepare this review');
  if (!record(input) || !Number.isSafeInteger(input.proposalRevision) || (input.proposalRevision as number) < 0 ||
      !['promote-legacy', 'replace-legacy', 'disable-legacy'].includes(String(input.action)) ||
      Object.keys(input).sort().join(',') !== (input.action === 'replace-legacy' ? 'action,proposalRevision,replacementBody' : 'action,proposalRevision') ||
      input.action === 'replace-legacy' && (typeof input.replacementBody !== 'string' || !input.replacementBody.trim() || input.replacementBody.length > 12000)) {
    throw AppError.badRequest('Choose one exact action and provide the complete replacement only for Replace');
  }
  const expectedRevision = input.proposalRevision as number;
  const action = input.action as LegacyAction;
  const replacementBody = typeof input.replacementBody === 'string' ? input.replacementBody : undefined;
  const db = getDb(); const repository = new AgentOrgProposalsRepository(db);
  const expected = await repository.findByIdForOwnerAsync(id, ownerUserId);
  if (!expected) throw AppError.notFound('AgentOrgProposal');
  if (env.dbClient !== 'sqlite' || getDb() !== db || expected.revision !== expectedRevision || !projectLegacySkillPreparation(expected)) {
    throw AppError.conflict('This recommendation changed or was already prepared. Refresh before preparing another review');
  }
  const prepared = repository.prepareGeneratedSkillReviewAtRevision({ expected, ownerUserId, build: current => {
    const shown = projectLegacySkillPreparation(current)!;
    const provenance = JSON.parse(current.provenanceJson!);
    // Capture uses canonical no-follow file custody, exact source owner, name and sidecar.
    const capture = (body: string) => captureGeneratedSkillReview({ intent: action, skillName: shown.skillName,
      sourceSessionId: provenance.sourceSessionId, sourceOwnerUserId: ownerUserId, body, description: shown.description });
    const first = capture(action === 'replace-legacy' ? replacementBody! : shown.priorBody);
    const raw = Buffer.from(first.expectedFile!.bytesBase64, 'base64').toString('utf8');
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
    const metadata = header && loadYaml(header[1]);
    if (!record(metadata) || !['draft', 'rewrite-needed'].includes(String(metadata.status)) || metadata.source_session !== provenance.sourceSessionId ||
        stripFrontmatterBlock(raw).trim() !== shown.priorBody.trim() || first.description !== shown.description) {
      throw AppError.conflict('The legacy draft or its source metadata changed. Review the current draft before preparing');
    }
    // Promotion preserves the complete actual body, including its whitespace.
    const body = action === 'replace-legacy' ? replacementBody! : stripFrontmatterBlock(raw);
    const exact = capture(body);
    if (JSON.stringify(exact.expectedFile) !== JSON.stringify(first.expectedFile) ||
        exact.expectedSidecarJson !== first.expectedSidecarJson || JSON.stringify(exact.root) !== JSON.stringify(first.root)) {
      throw AppError.conflict('The legacy target changed during preparation');
    }
    const changeJson = JSON.stringify({ rootCause: 'skill', skillName: shown.skillName,
      ...(action === 'disable-legacy' ? {} : { concreteFix: body }), generatedSkillReview: exact });
    const provenanceJson = JSON.stringify({ ...provenance, humanPrepared: { action, actorUserId: ownerUserId, previousRevision: current.revision } });
    const successor = { ...current, kind: 'workflow-prompt-fix', changeJson, provenanceJson } as RevisionedAgentOrgProposal;
    if (projectGeneratedSkillReview(successor).contentState !== 'complete') throw AppError.conflict('The complete prepared review cannot be displayed');
    return { title: `${action === 'promote-legacy' ? 'Promote' : action === 'replace-legacy' ? 'Replace' : 'Disable'} generated skill '${shown.skillName}'`, changeJson, provenanceJson,
      assertCurrent: () => {
        if (env.dbClient !== 'sqlite' || getDb() !== db) throw AppError.conflict('Generated review preparation context changed');
        // Re-read source ownership, exact file/sidecar and root after the SQL
        // handoff. Preparation never restores an independently changed file.
        if (JSON.stringify(capture(body)) !== JSON.stringify(exact)) {
          throw AppError.conflict('The legacy source or target changed before preparation committed');
        }
      } };
  } });
  if (!prepared) throw AppError.conflict('The recommendation changed before preparation committed');
  return prepared;
}
