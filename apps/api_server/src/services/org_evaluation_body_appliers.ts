import type { AgentOrgProposal } from '../models/agent_org_proposal';
import { AgentCookbookRepository } from '../repositories/agent_cookbook_repository';
import { scanContextContent } from '../security/context_scanner';
import { parseStrictJson } from './strict_json';
import { captureOrgProposalBodyTarget } from './org_proposal_body_targets';
import { applyExactOrgProposalBody, revertExactOrgProposalBody } from './org_proposal_body_writer';
import type { OrgProposalRollbackAuthority } from '../security/org_proposal_rollback_authority';
import { AppError } from '../errors/app_error';
import type { ProposalApplier, ProposalValidator, ProposalValidationResult } from './org_proposal_apply_service';

interface Registry {
  registerProposalApplier(kind: string, applier: ProposalApplier): void;
  registerProposalValidator(kind: string, validator: ProposalValidator): void;
}
interface RecipeChange { recipeId: string; priorStepsJson: string; revisedStepsJson: string }
function object(proposal: AgentOrgProposal, keys: string[]): Record<string, unknown> {
  const value: unknown = parseStrictJson(proposal.changeJson ?? '', `${proposal.kind} change`);
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) throw Error('Exact frozen body-change fields are required');
  return value as Record<string, unknown>;
}
function safeBody(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128000
    && !scanContextContent(value, 'evaluated body change').blocked;
}
function recipeChange(proposal: AgentOrgProposal): RecipeChange {
  const value = object(proposal, ['recipeId', 'priorStepsJson', 'revisedStepsJson']);
  if (typeof value.recipeId !== 'string' || proposal.targetRef !== `recipe:${value.recipeId}`
    || typeof value.priorStepsJson !== 'string' || !safeBody(value.revisedStepsJson)) throw Error('Recipe target or frozen steps are invalid');
  for (const source of [value.priorStepsJson, value.revisedStepsJson]) {
    const steps: unknown = parseStrictJson(source as string, 'recipe steps');
    if (!Array.isArray(steps) || steps.length > 64) throw Error('Recipe steps must be a bounded array');
  }
  if (value.priorStepsJson === value.revisedStepsJson) throw Error('Recipe revision makes no change');
  return value as unknown as RecipeChange;
}
async function validateRecipe(proposal: AgentOrgProposal): Promise<ProposalValidationResult> {
  try {
    const change = recipeChange(proposal);
    const current = await new AgentCookbookRepository().findByIdAsync(change.recipeId);
    if (!current || current.stepsJson !== change.priorStepsJson || current.definitionJson !== null)
      throw Error('Recipe changed or requires a workflow-aware revision');
    return { valid: true };
  } catch (error) { return { valid: false, reason: String(error instanceof Error ? error.message : error) }; }
}
function applyRecipe(proposal: AgentOrgProposal) {
  return applyExactOrgProposalBody(proposal);
}
function validateConsolidation(proposal: AgentOrgProposal): ProposalValidationResult {
  try {
    const capture = captureOrgProposalBodyTarget(proposal);
    if (!capture || capture.manifest.action !== 'consolidate-skill') throw Error('Exact two-target consolidation is required');
    return { valid: true };
  } catch (error) { return { valid: false, reason: String(error instanceof Error ? error.message : error) }; }
}
function applyConsolidation(proposal: AgentOrgProposal) {
  return applyExactOrgProposalBody(proposal);
}

/** The worker and human queue share these exact frozen-payload appliers. */
export function registerOrgEvaluationBodyAppliers(registry: Registry): void {
  registry.registerProposalValidator('refine-recipe', validateRecipe);
  registry.registerProposalApplier('refine-recipe', applyRecipe);
  registry.registerProposalValidator('consolidate-skill', validateConsolidation);
  registry.registerProposalApplier('consolidate-skill', applyConsolidation);
}

/** Compatibility entry only: raw serialized snapshots never grant a restore.
 * The real signed inverse owns the target transaction and terminal proposal. */
export async function revertOrgEvaluationBodyAsync(proposal: AgentOrgProposal,
  options: { rollbackAuthority?: OrgProposalRollbackAuthority } = {}): Promise<'not-applicable' | 'reverted' | 'conflict'> {
  if (!['refine-recipe', 'consolidate-skill'].includes(proposal.kind)) return 'not-applicable';
  const result = await revertExactOrgProposalBody(proposal, options);
  if (result.kind === 'reconciliation-required') throw AppError.reconciliationRequired(result.reason);
  return result.kind;
}
