import type { GatewayMode } from '.';
import { signApprovalDecision } from '../security/humanApprovalSigner';

export type ToolSafetyProjection = {
  state: 'ready' | 'missing' | 'malformed'; verdict: 'safe' | 'conditional' | 'unsafe' | 'unknown';
  tool?: { name: string; packageSource: string }; forbiddenPathViolations?: Array<{ label: string; count: number }>;
  networkCalls?: Array<{ host: string; count: number }>; workspaceWriteCount?: number; credentialAccessAttemptsCount?: number;
  scenarioAttemptsCount?: number; sandboxDurationMs?: number; reason?: string | null;
};
export type ExperimentSummary = { collectingProgress: 'no_experiment' | 'collecting' | 'decided'; eligibleCount: number; missingCount: number; treatmentIntegrity: 'ok' | 'degraded' | 'unknown'; guardrailStatus: 'ok' | 'breached' | 'unknown'; terminalReason: string | null; staleBeforeApplyConflict: boolean; calibrationStatus: string; calibratedConfidence: number | null; };
export type PreReviewEvaluation = { evaluationId: string; originalHash: string; finalCandidateHash: string; status: 'qualified' };
export type OrgProposalHumanApprovalChallenge = { proposalRevision: number; decisionNonce: string; payloadDigest: string };
type RollbackReviewValues = { action: 'rollback'; targetId: string; profileLabel: string; currentValue: string | null; restoredValue: string | null };
type ScalarRollbackReview = RollbackReviewValues & (
  | { targetType: 'agent_config'; field: 'system_prompt' | 'model' | 'allowedMcpsJson' | 'allowedSkillsJson' | 'corePermissionsJson' | 'allowedDelegatesJson' }
  | { targetType: 'scheduled_task'; field: 'prompt' | 'description' | 'agentConfigId' }
  | { targetType: 'scheduled_task'; field: 'cronExpression' | 'scheduledTime'; currentNextRunAt: string | null; restoredNextRunAt: string });
export type BodyReviewAction = 'create-skill' | 'refine-skill' | 'consolidate-skill' | 'refine-recipe' | 'restore-skill-body' | 'restore-consolidation' | 'restore-recipe';
export type BodyReviewState = { body: string | null; description: string | null; storedBody: string | null; status: string; managedFile: 'present' | 'absent' | 'not-applicable' };
export type BodyReviewTarget = { role: 'skill' | 'survivor' | 'retired' | 'recipe'; title: string; before: BodyReviewState; after: BodyReviewState };
export type ExactBodyReview = { kind: 'exact-body-review-v1'; contentState: 'invalid' }
  | { kind: 'exact-body-review-v1'; contentState: 'expansion-required'; action: BodyReviewAction }
  | { kind: 'exact-body-review-v1'; contentState: 'complete'; action: BodyReviewAction; targets: BodyReviewTarget[]; implicitProfileGrant: false };
export type OrgProposalRollbackReview = ScalarRollbackReview | (Extract<ExactBodyReview, { contentState: 'complete' }> & { action: 'restore-skill-body' | 'restore-consolidation' | 'restore-recipe' });
export type CreatedSkillAccessReview = { kind: 'created-skill-access-v1'; proposalRevision: number; skillName: string; profileId: string | null; profileLabel: string | null; access: 'review-available' | 'already-authorized' | 'no-profile' | 'held'; catalog: 'pending' | 'confirmed' };
export type PrepareCreatedSkillGrantResult = { kind: 'prepared'; proposal: OrgProposal } | { kind: 'already-authorized' } | { kind: 'no-profile' };

export type GeneratedSkillReview =
  | { kind: 'generated-skill-review-v1'; contentState: 'invalid' }
  | { kind: 'generated-skill-review-v1'; contentState: 'complete' | 'expansion-required';
      action: 'create' | 'refine' | 'promote-legacy' | 'replace-legacy' | 'disable-legacy';
      skillName: string; description: string | null; descriptionLength: number;
      priorBody: string | null; reviewedBody: string | null; priorLength: number; reviewedLength: number;
      resultingStatus: 'active' | 'disabled' };
export type LegacySkillPreparation = { kind: 'legacy-skill-preparation-v1'; proposalRevision: number; skillName: string; description: string | null; priorBody: string; candidateBody: string };
export type LegacySkillAction = 'promote-legacy' | 'replace-legacy' | 'disable-legacy';
export type GeneratedSkillState = 'awaiting-human-review' | 'review-required' | 'committed-pending-reload' | 'catalog-confirmed' | 'reconciliation-required';
export type OrgProposalRollbackDecision = { rollbackReview: OrgProposalRollbackReview; humanRollbackChallenge: OrgProposalHumanApprovalChallenge };
export type ReviewGuidance =
  | { state: 'ready'; source: 'server-generated'; plan: { steps: string[]; expectedOutcome: string; rollback: string; risk: string } }
  | { state: 'missing' | 'malformed' };
export type EvaluationSettings = { tokenLimit: number; candidateCount: 2 | 3; lookbackDays: 7 | 14 };
export type EvaluationJob = { id: string; budgetRootId: string | null; status: 'planning' | 'exploring' | 'validating' | 'qualified' | 'inconclusive' | 'failed'; maxTokens: number; validationReserveTokens: number; originalHash: string; targetRef: string; targetRevision: string; finalCandidateId: string | null; qualifiedProposalId: string | null; failureReason: string | null; createdAt: string; updatedAt: string };
export type EvaluationCompositionPart = { sourceCandidateId: string; changePath: string; retained: boolean; reason: string; evidenceResultIds: string[] };
export type EvaluationCandidate = { id: string; role: 'original' | 'variant' | 'composition' | 'final'; ordinal: number; configHash: string; changeJson?: string; parentCandidateIds?: string[]; compositionParts?: EvaluationCompositionPart[] };
export type EvaluationResult = { id: string; candidateId: string; phase: 'probe' | 'validation'; status: 'pass' | 'fail' | 'inconclusive'; score: number | null; taskKey: string; receiptHash: string; receiptJson: string; tokenUsage: { totalTokens: number; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; reasoningTokens: number | null } | null; failureReason?: string | null };
export type EvaluationBudget = { maxTokens: number; validationReserveTokens: number; settledTokens: number; outstandingTokens: number; explorationAvailableTokens: number; totalAvailableTokens: number; hasUnknownUsage: boolean };
export type EvaluationDetail = { job: EvaluationJob; candidates: EvaluationCandidate[]; results: EvaluationResult[]; budget: EvaluationBudget };
export type OrgProposal = { id: string; title: string; kind: string; risk: string; status: string; outcomeStatus: string; rationale: string | null; createdAt: string | null; updatedAt: string | null; changeJson: string | null; toolSafety?: ToolSafetyProjection; experimentSummary: ExperimentSummary | null; source?: string | null; preReviewEvaluation?: PreReviewEvaluation | null; reviewGuidance?: ReviewGuidance; evaluationProofInvalid?: boolean; ownerUserId?: number | null; humanApprovalChallenge?: OrgProposalHumanApprovalChallenge | null; humanApprovalConditionalChallenge?: OrgProposalHumanApprovalChallenge | null; rollbackReview?: OrgProposalRollbackReview | null; humanRollbackChallenge?: OrgProposalHumanApprovalChallenge | null; rollbackUnavailableMessage?: string | null; bodyReview?: ExactBodyReview; generatedSkillReview?: GeneratedSkillReview; generatedSkillState?: GeneratedSkillState; legacySkillPreparation?: LegacySkillPreparation | null; createdSkillAccessReview?: CreatedSkillAccessReview; ordinarySkillCreationState?: 'pending' | 'engine-catalog-confirmed' };
export interface OrgProposalsGateway { readonly mode: GatewayMode; list(status: string): Promise<OrgProposal[]>; approve(id: string, conditionalToolInstall?: boolean, evaluated?: { expectedEvaluationId: string; finalCandidateHash: string; originalHash: string }, reviewed?: OrgProposalHumanApprovalChallenge | null): Promise<OrgProposal>; prepareCreatedSkillGrant(id: string, reviewed: CreatedSkillAccessReview): Promise<PrepareCreatedSkillGrantResult>; prepareLegacySkill(id: string, reviewed: LegacySkillPreparation, action: LegacySkillAction, replacementBody?: string): Promise<OrgProposal>; reject(id: string): Promise<OrgProposal>; revert(id: string, reviewed?: OrgProposalRollbackDecision | null): Promise<OrgProposal>; revise(id: string, note: string): Promise<OrgProposal>; getEvaluationSettings(): Promise<EvaluationSettings>; updateEvaluationSettings(input: EvaluationSettings | Omit<EvaluationSettings, 'lookbackDays'>): Promise<EvaluationSettings>; listEvaluations(): Promise<{ jobs: EvaluationJob[] }>; getEvaluation(id: string): Promise<EvaluationDetail>; }
export class OrgProposalsGatewayError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => typeof value === 'string' ? value : null;
const nonnegative = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value : null;
const failureText = (status: number) => ({ 0: 'Proposal service unavailable', 401: 'Authentication required', 403: 'Forbidden', 404: 'Proposal not found', 409: 'Proposal cannot be changed in its current state' })[status] ?? `Proposal request failed (${status})`;

function approvalChallenge(value: unknown): OrgProposalHumanApprovalChallenge | null {
  const raw = record(value);
  if (!raw || Object.keys(raw).sort().join(',') !== 'decisionNonce,payloadDigest,proposalRevision'
    || nonnegative(raw.proposalRevision) === null || typeof raw.payloadDigest !== 'string'
    || !/^[a-f0-9]{64}$/.test(raw.payloadDigest)
    || raw.decisionNonce !== `org_${raw.proposalRevision}_${raw.payloadDigest.slice(0, 32)}`) return null;
  return { proposalRevision: raw.proposalRevision as number, decisionNonce: raw.decisionNonce as string, payloadDigest: raw.payloadDigest };
}

function decodeExactBodyReview(value: unknown, proposalKind?: string, rollback = false): ExactBodyReview {
  const invalid: ExactBodyReview = { kind: 'exact-body-review-v1', contentState: 'invalid' };
  const raw = record(value);
  const exact = (row: Record<string, unknown>, keys: string[]) => Object.keys(row).sort().join(',') === [...keys].sort().join(',');
  if (!raw || raw.kind !== invalid.kind || typeof raw.action !== 'string') return invalid;
  const actions = rollback ? ['restore-skill-body', 'restore-consolidation', 'restore-recipe'] : ['create-skill', 'refine-skill', 'consolidate-skill', 'refine-recipe'];
  if (!actions.includes(raw.action)) return invalid;
  const expectedKinds = raw.action === 'create-skill' ? ['workflow-prompt-fix'] : raw.action === 'refine-skill' || raw.action === 'restore-skill-body' ? ['refine-skill', 'workflow-prompt-fix']
    : raw.action === 'consolidate-skill' || raw.action === 'restore-consolidation' ? ['consolidate-skill'] : ['refine-recipe'];
  if (proposalKind !== undefined && !expectedKinds.includes(proposalKind)) return invalid;
  if (raw.contentState === 'expansion-required' && exact(raw, ['kind', 'contentState', 'action']))
    return { kind: invalid.kind, contentState: 'expansion-required', action: raw.action as BodyReviewAction };
  if (!exact(raw, ['kind', 'contentState', 'action', 'targets', 'implicitProfileGrant']) || raw.contentState !== 'complete'
    || raw.implicitProfileGrant !== false || !Array.isArray(raw.targets) || new TextEncoder().encode(JSON.stringify(raw)).byteLength > 96000) return invalid;
  const roles = raw.action === 'consolidate-skill' || raw.action === 'restore-consolidation' ? ['survivor', 'retired']
    : raw.action === 'refine-recipe' || raw.action === 'restore-recipe' ? ['recipe'] : ['skill'];
  if (raw.targets.length !== roles.length) return invalid;
  for (let i = 0; i < roles.length; i++) {
    const target = record(raw.targets[i]);
    if (!target || !exact(target, ['role', 'title', 'before', 'after']) || target.role !== roles[i]
      || typeof target.title !== 'string' || !target.title.trim() || target.title.length > 200) return invalid;
    for (const value of [target.before, target.after]) {
      const phase = record(value);
      if (!phase || !exact(phase, ['body', 'description', 'storedBody', 'status', 'managedFile'])
        || typeof phase.status !== 'string' || !phase.status || phase.status.length > 64
        || ![phase.body, phase.storedBody].every(v => v === null || typeof v === 'string' && v.length <= 32768)
        || !(phase.description === null || typeof phase.description === 'string' && phase.description.length <= 1000)
        || typeof phase.managedFile !== 'string' || !['present', 'absent', 'not-applicable'].includes(phase.managedFile)
        || (target.role === 'recipe' ? phase.managedFile !== 'not-applicable' || phase.status !== 'not-applicable' : phase.managedFile === 'not-applicable')
        || phase.managedFile === 'absent' && phase.body !== null || phase.managedFile === 'present' && typeof phase.body !== 'string') return invalid;
    }
  }
  if (raw.action === 'create-skill') {
    const target = record(raw.targets[0])!; const before = record(target.before)!; const after = record(target.after)!;
    if (before.body !== null || before.storedBody !== null || before.description !== null || before.status !== 'not-created' || before.managedFile !== 'absent'
      || after.status !== 'active' || after.managedFile !== 'present' || typeof after.body !== 'string' || !after.body.trim()
      || typeof after.storedBody !== 'string' || !after.storedBody.trim() || typeof after.description !== 'string') return invalid;
  }
  if (raw.targets.length === 2 && record(raw.targets[0])!.title === record(raw.targets[1])!.title) return invalid;
  return JSON.parse(JSON.stringify(raw)) as ExactBodyReview;
}

function decodeRollbackReview(value: unknown): OrgProposalRollbackReview | null {
  if (record(value)?.kind === 'exact-body-review-v1') {
    const body = decodeExactBodyReview(value, undefined, true);
    return body.contentState === 'complete' ? body as Extract<OrgProposalRollbackReview, { kind: 'exact-body-review-v1' }> : null;
  }
  const raw = record(value);
  if (!raw || raw.action !== 'rollback' || typeof raw.field !== 'string'
    || typeof raw.targetId !== 'string' || !raw.targetId.trim() || raw.targetId.length > 512
    || typeof raw.profileLabel !== 'string' || !raw.profileLabel.trim() || raw.profileLabel.length > 200
    || ![raw.currentValue, raw.restoredValue].every(value => value === null || typeof value === 'string' && value.length <= 32768)) return null;
  const task = raw.targetType === 'scheduled_task';
  const timing = task && (raw.field === 'cronExpression' || raw.field === 'scheduledTime');
  const keys = 'action,currentValue,field,profileLabel,restoredValue,targetId,targetType';
  if (Object.keys(raw).sort().join(',') !== (timing ? 'action,currentNextRunAt,currentValue,field,profileLabel,restoredNextRunAt,restoredValue,targetId,targetType' : keys)) return null;
  if (task) {
    if (!['prompt', 'description', 'agentConfigId', 'cronExpression', 'scheduledTime'].includes(String(raw.field))
      || typeof raw.currentValue !== 'string'
      || (raw.field === 'prompt' || timing) && typeof raw.restoredValue !== 'string') return null;
    if (timing) {
      const timestamp = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
      if (!(raw.currentNextRunAt === null || timestamp(raw.currentNextRunAt)) || !timestamp(raw.restoredNextRunAt)) return null;
    }
  } else if (raw.targetType !== 'agent_config' || !['system_prompt', 'model', 'allowedMcpsJson', 'allowedSkillsJson', 'corePermissionsJson', 'allowedDelegatesJson'].includes(String(raw.field))) return null;
  return { ...raw } as ScalarRollbackReview;
}

function evaluationSettings(value: unknown): EvaluationSettings {
  const raw = record(value);
  if (!raw || nonnegative(raw.tokenLimit) === null || raw.tokenLimit === 0 || ![2, 3].includes(Number(raw.candidateCount))
    || raw.lookbackDays !== undefined && raw.lookbackDays !== 7 && raw.lookbackDays !== 14)
    throw new OrgProposalsGatewayError(0, 'Evaluation settings response is malformed');
  return { tokenLimit: raw.tokenLimit as number, candidateCount: raw.candidateCount as 2 | 3,
    lookbackDays: raw.lookbackDays === 14 ? 14 : 7 };
}

function evaluationJob(value: unknown): EvaluationJob {
  const raw = record(value);
  if (!raw || !text(raw.id) || !(raw.budgetRootId === null || text(raw.budgetRootId)) || !['planning', 'exploring', 'validating', 'qualified', 'inconclusive', 'failed'].includes(String(raw.status)) || nonnegative(raw.maxTokens) === null || nonnegative(raw.validationReserveTokens) === null || !hash(raw.originalHash) || !text(raw.targetRef) || !text(raw.targetRevision) || !text(raw.createdAt) || !text(raw.updatedAt)) throw new OrgProposalsGatewayError(0, 'Evaluation job response is malformed');
  return raw as EvaluationJob;
}

function evaluationDetail(value: unknown): EvaluationDetail {
  const raw = record(value); const budget = record(raw?.budget);
  if (!raw || !Array.isArray(raw.candidates) || !Array.isArray(raw.results) || !budget || ['maxTokens', 'validationReserveTokens', 'settledTokens', 'outstandingTokens', 'explorationAvailableTokens', 'totalAvailableTokens'].some(key => nonnegative(budget[key]) === null) || typeof budget.hasUnknownUsage !== 'boolean') throw new OrgProposalsGatewayError(0, 'Evaluation detail response is malformed');
  const job = evaluationJob(raw.job);
  if (raw.candidates.some(row => { const item = record(row); const parts = item?.compositionParts; return !item || !text(item.id) || !['original', 'variant', 'composition', 'final'].includes(String(item.role)) || nonnegative(item.ordinal) === null || !hash(item.configHash) || parts !== undefined && (!Array.isArray(parts) || parts.some(part => { const value = record(part); return !value || !text(value.sourceCandidateId) || !text(value.changePath) || typeof value.retained !== 'boolean' || !text(value.reason) || !Array.isArray(value.evidenceResultIds) || value.evidenceResultIds.some(id => !text(id)); })); }) || raw.results.some(row => { const item = record(row); return !item || !text(item.id) || !text(item.candidateId) || !['probe', 'validation'].includes(String(item.phase)) || !['pass', 'fail', 'inconclusive'].includes(String(item.status)) || !text(item.taskKey) || !hash(item.receiptHash) || !text(item.receiptJson); })) throw new OrgProposalsGatewayError(0, 'Evaluation evidence response is malformed');
  return { job, candidates: raw.candidates as EvaluationCandidate[], results: raw.results as EvaluationResult[], budget: budget as EvaluationBudget };
}

function toolSafety(value: unknown): ToolSafetyProjection {
  const raw = record(value);
  if (!raw || raw.state === 'missing') return { state: 'missing', verdict: 'unknown' };
  const tool = record(raw.tool);
  const paths = Array.isArray(raw.forbiddenPathViolations) ? raw.forbiddenPathViolations.map(record) : null;
  const hosts = Array.isArray(raw.networkCalls) ? raw.networkCalls.map(record) : null;
  if (raw.state !== 'ready' || !['safe', 'conditional', 'unsafe', 'unknown'].includes(String(raw.verdict)) || !tool || !text(tool.name) || !text(tool.packageSource) || !paths || paths.some((entry) => !entry || !text(entry.label) || nonnegative(entry.count) === null) || !hosts || hosts.some((entry) => !entry || !text(entry.host) || nonnegative(entry.count) === null) || nonnegative(raw.workspaceWriteCount) === null || nonnegative(raw.credentialAccessAttemptsCount) === null || nonnegative(raw.scenarioAttemptsCount) === null || nonnegative(raw.sandboxDurationMs) === null || (raw.reason !== null && raw.reason !== undefined && !text(raw.reason))) return { state: 'malformed', verdict: 'unknown' };
  return { state: 'ready', verdict: raw.verdict as ToolSafetyProjection['verdict'], tool: { name: text(tool.name)!, packageSource: text(tool.packageSource)! }, forbiddenPathViolations: paths.map((entry) => ({ label: text(entry!.label)!, count: nonnegative(entry!.count)! })), networkCalls: hosts.map((entry) => ({ host: text(entry!.host)!, count: nonnegative(entry!.count)! })), workspaceWriteCount: nonnegative(raw.workspaceWriteCount)!, credentialAccessAttemptsCount: nonnegative(raw.credentialAccessAttemptsCount)!, scenarioAttemptsCount: nonnegative(raw.scenarioAttemptsCount)!, sandboxDurationMs: nonnegative(raw.sandboxDurationMs)!, reason: text(raw.reason) };
}

function experimentSummary(value: unknown): ExperimentSummary | null {
  const raw = record(value);
  const confidence = raw?.calibratedConfidence;
  if (!raw || !['no_experiment', 'collecting', 'decided'].includes(String(raw.collectingProgress)) || nonnegative(raw.eligibleCount) === null || nonnegative(raw.missingCount) === null || !['ok', 'degraded', 'unknown'].includes(String(raw.treatmentIntegrity)) || !['ok', 'breached', 'unknown'].includes(String(raw.guardrailStatus)) || (raw.terminalReason !== null && !text(raw.terminalReason)) || typeof raw.staleBeforeApplyConflict !== 'boolean' || !text(raw.calibrationStatus) || !(confidence === null || typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1)) return null;
  return { collectingProgress: raw.collectingProgress as ExperimentSummary['collectingProgress'], eligibleCount: nonnegative(raw.eligibleCount)!, missingCount: nonnegative(raw.missingCount)!, treatmentIntegrity: raw.treatmentIntegrity as ExperimentSummary['treatmentIntegrity'], guardrailStatus: raw.guardrailStatus as ExperimentSummary['guardrailStatus'], terminalReason: text(raw.terminalReason), staleBeforeApplyConflict: raw.staleBeforeApplyConflict, calibrationStatus: text(raw.calibrationStatus)!, calibratedConfidence: confidence as number | null };
}

function decodeReviewGuidance(value: unknown, qualified: boolean): ReviewGuidance {
  if (value === undefined) return { state: 'missing' };
  const raw = record(value);
  if (!raw) return { state: 'malformed' };
  if (raw.state === 'missing' && Object.keys(raw).length === 1) return { state: 'missing' };
  const plan = record(raw.plan);
  const boundedText = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= max;
  if (!qualified || raw.state !== 'ready' || raw.source !== 'server-generated' ||
      Object.keys(raw).sort().join(',') !== 'plan,source,state' || !plan ||
      Object.keys(plan).sort().join(',') !== 'expectedOutcome,risk,rollback,steps' ||
      !Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > 6 ||
      !plan.steps.every(step => boundedText(step, 1024)) ||
      !['expectedOutcome', 'rollback', 'risk'].every(key => boundedText(plan[key], 2048)) ||
      new TextEncoder().encode(JSON.stringify(plan)).byteLength > 16384) return { state: 'malformed' };
  return { state: 'ready', source: 'server-generated', plan: {
    steps: [...plan.steps] as string[], expectedOutcome: plan.expectedOutcome as string,
    rollback: plan.rollback as string, risk: plan.risk as string,
  } };
}

function decodeGeneratedSkillReview(value: unknown, proposalKind: string): GeneratedSkillReview {
  const raw = record(value);
  const invalid: GeneratedSkillReview = { kind: 'generated-skill-review-v1', contentState: 'invalid' };
  if (!raw || raw.kind !== invalid.kind) return invalid;
  if (raw.contentState === 'invalid') return invalid;
  if (Object.keys(raw).sort().join(',') !== 'action,contentState,description,descriptionLength,kind,priorBody,priorLength,resultingStatus,reviewedBody,reviewedLength,skillName' ||
      !['complete', 'expansion-required'].includes(String(raw.contentState)) ||
      !['create', 'refine', 'promote-legacy', 'replace-legacy', 'disable-legacy'].includes(String(raw.action)) ||
      proposalKind !== (raw.action === 'refine' ? 'refine-skill' : 'workflow-prompt-fix') ||
      typeof raw.skillName !== 'string' || !raw.skillName.trim() || raw.skillName !== raw.skillName.trim() || raw.skillName.length > 120 ||
      /[\r\n\0]/.test(raw.skillName) ||
      raw.resultingStatus !== (raw.action === 'disable-legacy' ? 'disabled' : 'active') ||
      ['descriptionLength', 'priorLength', 'reviewedLength'].some(key => nonnegative(raw[key]) === null)) return invalid;
  if (raw.contentState === 'complete') {
    if ((raw.description !== null && (typeof raw.description !== 'string' || raw.description.length > 1000)) ||
        (raw.priorBody !== null && (typeof raw.priorBody !== 'string' || raw.priorBody.length > 12000)) ||
        (raw.reviewedBody !== null && (typeof raw.reviewedBody !== 'string' || raw.reviewedBody.length > 12000)) ||
        raw.descriptionLength !== ((raw.description as string | null)?.length ?? 0) ||
        raw.priorLength !== ((raw.priorBody as string | null)?.length ?? 0) ||
        raw.reviewedLength !== ((raw.reviewedBody as string | null)?.length ?? 0) ||
        (raw.action === 'create' ? raw.priorBody !== null : typeof raw.priorBody !== 'string' || !raw.priorBody.trim()) ||
        (raw.action === 'disable-legacy' ? raw.reviewedBody !== null : typeof raw.reviewedBody !== 'string' || !raw.reviewedBody.trim()) ||
        raw.action === 'promote-legacy' && (raw.priorBody as string).trim() !== (raw.reviewedBody as string).trim()) return invalid;
  } else if (raw.description !== null || raw.priorBody !== null || raw.reviewedBody !== null ||
      !((raw.priorLength as number) > 12000 || (raw.reviewedLength as number) > 12000 || (raw.descriptionLength as number) > 1000)) return invalid;
  return { kind: invalid.kind, contentState: raw.contentState as 'complete' | 'expansion-required',
    action: raw.action as Exclude<GeneratedSkillReview, { contentState: 'invalid' }>['action'], skillName: raw.skillName,
    description: raw.description as string | null, descriptionLength: raw.descriptionLength as number,
    priorBody: raw.priorBody as string | null, reviewedBody: raw.reviewedBody as string | null,
    priorLength: raw.priorLength as number, reviewedLength: raw.reviewedLength as number,
    resultingStatus: raw.resultingStatus as 'active' | 'disabled' };
}

function decodeLegacySkillPreparation(value: unknown): LegacySkillPreparation | null {
  const raw = record(value);
  if (!raw || Object.keys(raw).sort().join(',') !== 'candidateBody,description,kind,priorBody,proposalRevision,skillName' ||
      raw.kind !== 'legacy-skill-preparation-v1' || nonnegative(raw.proposalRevision) === null ||
      typeof raw.skillName !== 'string' || !raw.skillName.trim() || raw.skillName.length > 120 || /[\r\n\0]/.test(raw.skillName) ||
      !(raw.description === null || typeof raw.description === 'string' && raw.description.length <= 1000) ||
      typeof raw.priorBody !== 'string' || !raw.priorBody.trim() || raw.priorBody.length > 12000 ||
      typeof raw.candidateBody !== 'string' || !raw.candidateBody.trim() || raw.candidateBody.length > 12000) return null;
  return { kind: 'legacy-skill-preparation-v1', proposalRevision: raw.proposalRevision as number, skillName: raw.skillName,
    description: raw.description as string | null, priorBody: raw.priorBody, candidateBody: raw.candidateBody };
}

function decodeCreatedSkillAccessReview(value: unknown): CreatedSkillAccessReview | null {
  const raw = record(value);
  const bounded = (value: unknown, limit: number) => typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !/[\r\n\0]/.test(value);
  if (!raw || Object.keys(raw).sort().join(',') !== 'access,catalog,kind,profileId,profileLabel,proposalRevision,skillName'
    || raw.kind !== 'created-skill-access-v1' || nonnegative(raw.proposalRevision) === null || !bounded(raw.skillName, 200)
    || typeof raw.access !== 'string' || !['review-available', 'already-authorized', 'no-profile', 'held'].includes(raw.access)
    || typeof raw.catalog !== 'string' || !['pending', 'confirmed'].includes(raw.catalog)) return null;
  const noProfile = raw.profileId === null && raw.profileLabel === null;
  const profile = bounded(raw.profileId, 512) && bounded(raw.profileLabel, 200);
  if (!(noProfile || profile) || (raw.access === 'no-profile' ? !noProfile : raw.access !== 'held' && !profile)) return null;
  return { kind: 'created-skill-access-v1', proposalRevision: raw.proposalRevision as number, skillName: raw.skillName as string,
    profileId: raw.profileId as string | null, profileLabel: raw.profileLabel as string | null,
    access: raw.access as CreatedSkillAccessReview['access'], catalog: raw.catalog as CreatedSkillAccessReview['catalog'] };
}

function normalize(value: unknown): OrgProposal {
  const raw = record(value) ?? {}; const kind = text(raw.kind) ?? 'unknown';
  const evaluation = record(raw.preReviewEvaluation);
  const generatedSkillReview = (Object.prototype.hasOwnProperty.call(raw, 'generatedSkillReview') || Object.prototype.hasOwnProperty.call(raw, 'generatedSkillState'))
    ? decodeGeneratedSkillReview(raw.generatedSkillReview, kind) : undefined;
  const generatedSkillState = ['awaiting-human-review', 'review-required', 'committed-pending-reload', 'catalog-confirmed', 'reconciliation-required'].includes(String(raw.generatedSkillState))
    ? raw.generatedSkillState as GeneratedSkillState : 'review-required';
  const legacySkillPreparation = decodeLegacySkillPreparation(raw.legacySkillPreparation);
  const generatedActionable = raw.legacySkillPreparation == null && (!generatedSkillReview || generatedSkillReview.contentState === 'complete' &&
    ['proposed', 'failed'].includes(String(raw.status)) && ['awaiting-human-review', 'review-required'].includes(generatedSkillState));
  const bodyDomain = !generatedSkillReview && ['refine-skill', 'workflow-prompt-fix', 'consolidate-skill', 'refine-recipe'].includes(kind);
  const bodyReview = bodyDomain || Object.prototype.hasOwnProperty.call(raw, 'bodyReview') ? decodeExactBodyReview(raw.bodyReview, kind) : undefined;
  // These are a closed server-owned view, never an allowlist inferred from public flags.
  const accessView = decodeCreatedSkillAccessReview(raw.createdSkillAccessReview);
  const ownerView = Object.prototype.hasOwnProperty.call(raw, 'ownerUserId') && (raw.ownerUserId === null || typeof raw.ownerUserId === 'number' && Number.isSafeInteger(raw.ownerUserId) && raw.ownerUserId > 0);
  const createdSkillAccessReview = !generatedSkillReview && kind === 'workflow-prompt-fix' && raw.status === 'applied' && ownerView
    && bodyReview?.contentState === 'complete' && bodyReview.action === 'create-skill' && accessView
    && accessView.proposalRevision === nonnegative(raw.revision) && accessView.skillName === bodyReview.targets[0].title ? accessView : undefined;
  const ordinarySkillCreationState = createdSkillAccessReview &&
    raw.ordinarySkillCreationState === (createdSkillAccessReview.catalog === 'confirmed' ? 'engine-catalog-confirmed' : 'pending')
    ? raw.ordinarySkillCreationState as 'pending' | 'engine-catalog-confirmed' : undefined;
  const rollbackReview = decodeRollbackReview(raw.rollbackReview);
  const humanRollbackChallenge = approvalChallenge(raw.humanRollbackChallenge);
  const rollbackReady = Boolean(!(bodyReview?.contentState === 'complete' && bodyReview.action === 'create-skill') && rollbackReview && humanRollbackChallenge &&
    ('kind' in rollbackReview
      ? decodeExactBodyReview(rollbackReview, kind, true).contentState === 'complete'
      : (kind === 'refine-task') === (rollbackReview.targetType === 'scheduled_task')));
  const rollbackUnavailableMessage = typeof raw.rollbackUnavailableMessage === 'string' && raw.rollbackUnavailableMessage.length <= 400
    ? raw.rollbackUnavailableMessage : 'Refresh and review the saved state before reverting.';
  const validEvaluation = evaluation && text(evaluation.evaluationId) && hash(evaluation.originalHash) && hash(evaluation.finalCandidateHash) && evaluation.status === 'qualified';
  const evaluationProofInvalid = raw.source === 'org-reviewer-evaluated' && !validEvaluation || raw.preReviewEvaluation != null && !validEvaluation;
  return { id: text(raw.id) ?? '', title: text(raw.title) ?? 'Untitled proposal', kind, risk: text(raw.risk) ?? 'unknown', status: text(raw.status) ?? 'unknown', outcomeStatus: text(raw.outcomeStatus) ?? 'unknown', rationale: text(raw.rationale), createdAt: text(raw.createdAt), updatedAt: text(raw.updatedAt), changeJson: kind === 'tool-install' || generatedSkillReview || bodyReview ? null : text(raw.changeJson), ...(kind === 'tool-install' ? { toolSafety: toolSafety(raw.toolSafety) } : {}), experimentSummary: experimentSummary(raw.experimentSummary), source: text(raw.source), preReviewEvaluation: validEvaluation ? { evaluationId: text(evaluation!.evaluationId)!, originalHash: hash(evaluation!.originalHash)!, finalCandidateHash: hash(evaluation!.finalCandidateHash)!, status: 'qualified' } : null, reviewGuidance: decodeReviewGuidance(raw.reviewGuidance, Boolean(validEvaluation)), evaluationProofInvalid, ownerUserId: nonnegative(raw.ownerUserId) || null, humanApprovalChallenge: generatedActionable && (!bodyReview || bodyReview.contentState === 'complete') ? approvalChallenge(raw.humanApprovalChallenge) : null, humanApprovalConditionalChallenge: generatedSkillReview || bodyReview ? null : approvalChallenge(raw.humanApprovalConditionalChallenge), ...(bodyReview ? { bodyReview } : {}), ...(createdSkillAccessReview ? { createdSkillAccessReview } : {}), ...(ordinarySkillCreationState ? { ordinarySkillCreationState } : {}), ...(generatedSkillReview ? { generatedSkillReview, generatedSkillState, legacySkillPreparation } : {}), rollbackReview: rollbackReady ? rollbackReview : null, humanRollbackChallenge: rollbackReady ? humanRollbackChallenge : null, rollbackUnavailableMessage: rollbackReady ? null : rollbackUnavailableMessage };
}

export function createLiveOrgProposalsGateway(apiBase: string, token: string | undefined, fetcher: typeof fetch = fetch, signer: typeof signApprovalDecision = signApprovalDecision, capability: () => Promise<string> = async () => (await import('../security/humanApprovalSigner')).humanApprovalCapability()): OrgProposalsGateway {
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (init.body) headers.set('Content-Type', 'application/json');
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetcher(`${apiBase}${path}`, { ...init, headers });
  };
  const decode = async (pending: Promise<Response>) => { try { const response = await pending; if (!response.ok) throw new OrgProposalsGatewayError(response.status, failureText(response.status)); return normalize(await response.json()); } catch (error) { if (error instanceof OrgProposalsGatewayError) throw error; throw new OrgProposalsGatewayError(0, failureText(0)); } };
  const mutate = async (id: string, action: 'approve' | 'reject' | 'revert', body?: Record<string, unknown>, reviewed?: OrgProposalHumanApprovalChallenge | null) => {
    const headers = new Headers();
    if (action === 'approve' || action === 'revert') {
      if (!token?.trim()) throw new OrgProposalsGatewayError(401, failureText(401));
      // The confirmation holds the row the human actually reviewed. Never
      // fetch and sign a replacement row after the user made that decision.
      const challenge = approvalChallenge(reviewed);
      if (!challenge) throw new OrgProposalsGatewayError(409, 'Refresh and review this proposal before signing the decision.');
      try {
        const material = await signer({ approvalId: id, status: 'approved', decisionNonce: challenge.decisionNonce, payloadDigest: challenge.payloadDigest });
        if (!material || typeof material.capability !== 'string' || !material.capability.trim()
          || typeof material.signature !== 'string' || !material.signature.trim()) throw new Error('Human approval signer unavailable');
        headers.set('X-Rhythm-Human-Approval', material.capability);
        body = { ...body, ...challenge, signature: material.signature };
      } catch {
        throw new OrgProposalsGatewayError(503, 'Open the signed Rhythm desktop app to confirm this decision.');
      }
    }
    return decode(request(`/agent-org-proposals/${encodeURIComponent(id)}/${action}`, { method: 'POST', headers, ...(body ? { body: JSON.stringify(body) } : {}) }));
  };
  const json = async (path: string, init?: RequestInit) => { try { const response = await request(path, init); if (!response.ok) throw new OrgProposalsGatewayError(response.status, failureText(response.status)); return await response.json() as unknown; } catch (error) { if (error instanceof OrgProposalsGatewayError) throw error; throw new OrgProposalsGatewayError(0, failureText(0)); } };
  return { mode: 'live', async list(status) { const body = await json(`/agent-org-proposals?status=${encodeURIComponent(status)}`); return Array.isArray(body) ? body.map(normalize) : []; }, approve: (id, conditional = false, evaluated, reviewed) => mutate(id, 'approve', conditional || evaluated ? { ...(conditional ? { toolSafetyConfirmation: 'approve-conditional-tool-install' } : {}), ...evaluated } : undefined, reviewed), prepareLegacySkill: async (id, reviewed, action, replacementBody) => {
    if (!token?.trim()) throw new OrgProposalsGatewayError(401, failureText(401));
    const displayed = decodeLegacySkillPreparation(reviewed);
    if (!displayed || !['promote-legacy', 'replace-legacy', 'disable-legacy'].includes(action) ||
        (action === 'replace-legacy' ? typeof replacementBody !== 'string' || !replacementBody.trim() || replacementBody.length > 12000 : replacementBody !== undefined)) {
      throw new OrgProposalsGatewayError(409, 'Choose one explicit action over the complete displayed legacy recommendation.');
    }
    const body = { proposalRevision: displayed.proposalRevision, action, ...(action === 'replace-legacy' ? { replacementBody } : {}) };
    let material: string;
    try { material = await capability(); if (typeof material !== 'string' || !material.trim()) throw new Error('No desktop capability'); }
    catch { throw new OrgProposalsGatewayError(503, 'Open the signed Rhythm desktop app to prepare this review.'); }
    const result = await decode(request(`/agent-org-proposals/${encodeURIComponent(id)}/prepare-generated-skill`, {
      method: 'POST', headers: { 'X-Rhythm-Human-Approval': material }, body: JSON.stringify(body),
    }));
    const exact = result.generatedSkillReview;
    if (result.id !== id || result.status !== 'proposed' || result.legacySkillPreparation ||
        !result.humanApprovalChallenge || result.humanApprovalChallenge.proposalRevision !== displayed.proposalRevision + 1 ||
        !exact || exact.contentState !== 'complete' || exact.action !== action || exact.skillName !== displayed.skillName ||
        exact.description !== displayed.description || exact.priorBody?.trim() !== displayed.priorBody.trim() ||
        (action === 'replace-legacy' && exact.reviewedBody !== replacementBody) ||
        (action === 'promote-legacy' && exact.reviewedBody !== exact.priorBody)) {
      throw new OrgProposalsGatewayError(409, 'Prepared content differs from the requested review. Refresh without approving.');
    }
    return result;
  }, prepareCreatedSkillGrant: async (id, reviewed) => {
    if (!token?.trim()) throw new OrgProposalsGatewayError(401, failureText(401));
    const displayed = decodeCreatedSkillAccessReview(reviewed);
    if (!displayed || displayed.access === 'held') throw new OrgProposalsGatewayError(409, 'Refresh and review the saved skill and profile before preparing access.');
    let material: string;
    try { material = await capability(); if (typeof material !== 'string' || !material.trim()) throw new Error('No desktop capability'); }
    catch { throw new OrgProposalsGatewayError(503, 'Open the signed Rhythm desktop app to prepare this review.'); }
    const envelope = record(await json(`/agent-org-proposals/${encodeURIComponent(id)}/prepare-created-skill-grant`, {
      method: 'POST', headers: { 'X-Rhythm-Human-Approval': material }, body: JSON.stringify({ proposalRevision: displayed.proposalRevision }),
    }));
    const mismatch = () => new OrgProposalsGatewayError(409, 'Prepared access differs from the saved skill and profile. Refresh without approving.');
    if (!envelope) throw mismatch();
    if ((envelope.kind === 'already-authorized' || envelope.kind === 'no-profile') && Object.keys(envelope).join(',') === 'kind')
      return { kind: envelope.kind };
    if (Object.keys(envelope).sort().join(',') !== 'kind,proposal' || envelope.kind !== 'prepared' || !displayed.profileId) throw mismatch();
    const raw = record(envelope.proposal); let change: Record<string, unknown> | null = null;
    try { change = record(JSON.parse(typeof raw?.changeJson === 'string' ? raw.changeJson : 'null')); } catch { throw mismatch(); }
    const proposal = normalize(raw);
    const owner = raw && Object.prototype.hasOwnProperty.call(raw, 'ownerUserId') && (raw.ownerUserId === null || typeof raw.ownerUserId === 'number' && Number.isSafeInteger(raw.ownerUserId) && raw.ownerUserId > 0);
    if (!raw || !owner || !proposal.id.trim() || proposal.id === id || proposal.kind !== 'broaden-scope' || !['proposed', 'failed'].includes(proposal.status)
      || raw.targetRef !== `agent_config:${displayed.profileId}` || !proposal.humanApprovalChallenge
      || proposal.humanApprovalChallenge.proposalRevision !== nonnegative(raw.revision) || raw.humanApprovalConditionalChallenge !== null
      || raw.bodyReview != null || raw.generatedSkillReview != null || raw.generatedSkillState != null || raw.createdSkillAccessReview != null || raw.ordinarySkillCreationState != null
      || !change || Object.keys(change).sort().join(',') !== 'add,agentConfigId,field' || change.agentConfigId !== displayed.profileId
      || change.field !== 'allowedSkillsJson' || !Array.isArray(change.add) || change.add.length !== 1 || change.add[0] !== displayed.skillName) throw mismatch();
    return { kind: 'prepared', proposal };
  }, reject: (id) => mutate(id, 'reject'), revert:  async (id, reviewed) => {
    if (!token?.trim()) throw new OrgProposalsGatewayError(401, failureText(401));
    const review = decodeRollbackReview(reviewed?.rollbackReview);
    const challenge = approvalChallenge(reviewed?.humanRollbackChallenge);
    if (!review || !challenge) throw new OrgProposalsGatewayError(409, 'Refresh and review the exact current and restored values before reverting.');
    const result = await mutate(id, 'revert', undefined, challenge);
    if (result.id !== id || result.status !== 'reverted') throw new OrgProposalsGatewayError(409, 'Rollback was not confirmed. Refresh and inspect the current state.');
    return result;
  }, revise: async (id, note) => { const response = record(await json(`/agent-org-proposals/${encodeURIComponent(id)}/revise`, { method: 'POST', body: JSON.stringify({ note }) })); if (!response || !record(response.proposal)) throw new OrgProposalsGatewayError(0, 'Revision response is malformed'); return normalize(response.proposal); }, getEvaluationSettings: async () => evaluationSettings(await json('/agent-org-proposals/evaluations/settings')), updateEvaluationSettings: async (input) => evaluationSettings(await json('/agent-org-proposals/evaluations/settings', { method: 'PATCH', body: JSON.stringify(input) })), listEvaluations: async () => { const raw = record(await json('/agent-org-proposals/evaluations')); if (!raw || !Array.isArray(raw.jobs)) throw new OrgProposalsGatewayError(0, 'Evaluation list response is malformed'); return { jobs: raw.jobs.map(evaluationJob) }; }, getEvaluation: async (id) => evaluationDetail(await json(`/agent-org-proposals/evaluations/${encodeURIComponent(id)}`)) };
}
