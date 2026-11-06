import { AgentConfigsRepository, type AgentConfig } from '../repositories/agent_configs_repository';
import { readAgentProfileProjectionSnapshot, renderAgentProfileContents, agentProfileRenderInputs, agentProfileProjectionBytesEquivalent, isProjectableAgentConfig, type AgentProfileProjectionSnapshot } from '../services/opencode_agent_writer';
/** Human rollback is a distinct signed action; no automatic or numeric authority. */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import type Database from 'better-sqlite3';
import type { Request, Response } from 'express';
import { env } from '../config/env';
import { getDb, getPostgresPool } from '../database/db';
import { AppError } from '../errors/app_error';
import { agentOrgProposalFromJson, agentOrgProposalToJson, type AgentOrgProposal } from '../models/agent_org_proposal';
import { verifyScopeSnapshotForRevert } from '../services/scope_mutation_contract';
import { parseStrictJson } from '../services/strict_json';
import cron from 'node-cron';
import { computeNextRun } from '../services/schedule_next_run';
import { captureOrgProposalBodyRollback, type OrgProposalBodyRollbackCapture } from '../services/org_proposal_body_rollback';
import { canonicalOrgProposalBodyMaterial, decodeOrgProposalBodyReview, type ExactBodyReview } from '../services/org_proposal_body_targets';
import { requireDesktopHumanCapability, verifyHumanApprovalSignature } from './human_approval_security';

export interface OrgProposalRollbackChallenge { proposalRevision: number; decisionNonce: string; payloadDigest: string }
export interface OrgProposalRollbackAuthority { readonly kind: 'org-proposal-rollback-authority' }
export type AgentConfigRollbackField = 'system_prompt' | 'model' | 'allowedMcpsJson' | 'allowedSkillsJson' | 'corePermissionsJson' | 'allowedDelegatesJson';
export type TaskRollbackField = 'prompt' | 'description' | 'agentConfigId' | 'cronExpression' | 'scheduledTime';
export type RollbackField = AgentConfigRollbackField | TaskRollbackField;
export interface AgentConfigRollbackPlan {
  adapter: 'scalar-config' | 'scope-v2' | 'delegation-add'; targetId: string; field: AgentConfigRollbackField;
  priorValue: string | null; expectedAppliedValue: string | null; targetRevision: number;
}
export interface ScheduledTaskRollbackPlan {
  adapter: 'scheduled-task-field'; targetId: string; field: TaskRollbackField;
  priorValue: string | null; expectedAppliedValue: string; timing: boolean;
  /** Only timing inverses write this derived value; no invented task revision. */
  nextRunAt: string | null;
}
export interface BodyRollbackPlan { adapter: 'body-v1'; targetId: string }
export type OrgProposalRollbackPlan = AgentConfigRollbackPlan | ScheduledTaskRollbackPlan | BodyRollbackPlan;
type Capture = { rawProposal: Record<string, unknown>; target: Record<string, unknown>;
  plan: OrgProposalRollbackPlan; projection: { snapshot: AgentProfileProjectionSnapshot; contents: string } | null;
  bindingProfiles?: Array<Record<string, unknown>>; body?: OrgProposalBodyRollbackCapture };
type RecordEntry = { actorId: number; actorRole: string; digest: string; used: boolean; db: Database.Database;
  proposal: AgentOrgProposal; capture: Capture; assertContext: () => void };
const records = new WeakMap<OrgProposalRollbackAuthority, RecordEntry>();
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
export interface RollbackApprover { id: number; role: string }
export interface ScalarOrgProposalRollbackReview { targetType: 'agent_config' | 'scheduled_task'; targetId: string; profileLabel: string;
  field: RollbackField; currentValue: string | null; restoredValue: string | null; action: 'rollback';
  currentNextRunAt?: string | null; restoredNextRunAt?: string | null }
export type OrgProposalRollbackReview = ScalarOrgProposalRollbackReview | Extract<ExactBodyReview, { contentState: 'complete' }>;
const bodyKinds = new Set(['refine-skill', 'workflow-prompt-fix', 'consolidate-skill', 'refine-recipe']);
const scopeKinds = new Set(['tighten-scope', 'prune-scope', 'refine-scope', 'broaden-scope']);
const fieldColumns = { system_prompt: 'system_prompt', allowedMcpsJson: 'allowed_mcps_json',
  allowedSkillsJson: 'allowed_skills_json', corePermissionsJson: 'core_permissions_json', allowedDelegatesJson: 'allowed_delegates_json' } as const;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeRevision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function currentDatabase(): Database.Database {
  if (env.dbClient === 'postgres') throw AppError.conflict('rollback-unsupported-postgres-split-target');
  return getDb();
}
function originalProposal(row: Record<string, unknown>) {
  const camel = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_all, letter: string) => letter.toUpperCase()), value]));
  return agentOrgProposalFromJson(camel);
}
function currentField(row: Record<string, unknown>, field: AgentConfigRollbackField): string | null {
  if (field === 'model') return row.model_provider && row.model_id ? `${row.model_provider}/${row.model_id}` : row.model_id as string | null;
  return (row[fieldColumns[field]] ?? null) as string | null;
}
function safeJson(value: string, label: string): unknown {
  try { return parseStrictJson(value, label); } catch { throw AppError.conflict('rollback-unverifiable-json'); }
}

/** Exact inverse of the two delegation ADD kinds only; never generic JSON restore.
 * The original applier snapshots the prior raw nullable roster. Re-derive its
 * exact insertion-ordered Set postimage from the signed change and compare it
 * against the actual target below. NULL prior remains unset (no configured delegates), distinct from [].
 */
function delegationRollbackPlan(proposal: AgentOrgProposal, snapshot: Record<string, unknown>): AgentConfigRollbackPlan {
  const exactKeys = (value: unknown, names: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('|') === names.sort().join('|');
  const change = safeJson(proposal.changeJson!, 'delegation rollback change');
  if (!exactKeys(snapshot, ['agentConfigId', 'field', 'priorValue']) || snapshot.field !== 'allowedDelegatesJson' ||
      typeof snapshot.agentConfigId !== 'string' || !snapshot.agentConfigId || !nullableString(snapshot.priorValue) ||
      !exactKeys(change, ['agentConfigId', 'allowed_delegates_json']) || change.agentConfigId !== snapshot.agentConfigId ||
      !exactKeys(change.allowed_delegates_json, ['add'])) throw AppError.conflict('rollback-unverifiable-delegation-snapshot');
  const additions = change.allowed_delegates_json.add;
  if (!Array.isArray(additions) || additions.length === 0 || additions.some(id => typeof id !== 'string' || !id.trim() || id === snapshot.agentConfigId))
    throw AppError.conflict('rollback-unverifiable-delegation-additions');
  const prior = snapshot.priorValue === null ? [] : safeJson(snapshot.priorValue, 'delegation prior roster');
  if (!Array.isArray(prior) || prior.some(id => typeof id !== 'string' || !id.trim())) throw AppError.conflict('rollback-unverifiable-delegation-prior');
  const expectedAppliedValue = JSON.stringify([...new Set([...prior, ...additions])]);
  if (proposal.targetRef !== `agent_config:${snapshot.agentConfigId}`) throw AppError.conflict('rollback-target-reference-mismatch');
  return { adapter: 'delegation-add', targetId: snapshot.agentConfigId, field: 'allowedDelegatesJson',
    priorValue: snapshot.priorValue, expectedAppliedValue, targetRevision: 0 };
}

const taskColumns: Record<TaskRollbackField, string> = { prompt: 'prompt', description: 'description',
  agentConfigId: 'agent_config_id', cronExpression: 'cron_expression', scheduledTime: 'scheduled_time' };
const exactKeys = (value: unknown, names: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join('|') === [...names].sort().join('|');

/** Definition-only task inverse. No scheduler dispatch, profile file or generic
 * JSON restore. A queued/running task or pending trigger has no actionable review.
 */
function captureTask(proposal: AgentOrgProposal, snapshot: Record<string, unknown>, rawProposal: Record<string, unknown>, actor: RollbackApprover): Capture {
  const change = safeJson(proposal.changeJson!, 'rollback task change') as { taskPatch?: unknown };
  const patch = change?.taskPatch;
  const field = snapshot?.field as TaskRollbackField;
  const timing = field === 'cronExpression' || field === 'scheduledTime';
  if (!exactKeys(snapshot, timing ? ['scheduledTaskId', 'field', 'priorValue', 'expectedAppliedValue', 'timingAppliedAt']
      : ['scheduledTaskId', 'field', 'priorValue', 'expectedAppliedValue']) ||
      typeof snapshot.scheduledTaskId !== 'string' || !snapshot.scheduledTaskId || !Object.prototype.hasOwnProperty.call(taskColumns, field) ||
      !nullableString(snapshot.priorValue) || typeof snapshot.expectedAppliedValue !== 'string' ||
      !exactKeys(patch, ['scheduledTaskId', 'field', 'value']) || patch.scheduledTaskId !== snapshot.scheduledTaskId ||
      patch.field !== field || patch.value !== snapshot.expectedAppliedValue ||
      (timing && (typeof snapshot.timingAppliedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.timingAppliedAt)))))
    throw AppError.conflict('rollback-unverifiable-task-snapshot');
  if (proposal.targetRef != null && proposal.targetRef !== `scheduled_task:${snapshot.scheduledTaskId}`)
    throw AppError.conflict('rollback-target-reference-mismatch');
  const db = currentDatabase();
  const target = db.prepare('SELECT * FROM agent_scheduled_tasks WHERE id=?').get(snapshot.scheduledTaskId) as Record<string, unknown> | undefined;
  if (!target || target[taskColumns[field]] !== snapshot.expectedAppliedValue)
    throw AppError.conflict('rollback-current-postimage-changed');
  const creator = target.created_by_user_id;
  // This new inverse is narrower than legacy desktop global CRUD. No guessing
  // or owner backfill; actual known creator must be the authenticated approver.
  if (creator == null ? proposal.ownerUserId != null || !['admin', 'system'].includes(actor.role)
    : !Number.isSafeInteger(creator) || creator !== actor.id ||
      (proposal.ownerUserId != null && proposal.ownerUserId !== creator))
    throw AppError.conflict('rollback-target-not-readable');
  if (['queued', 'running'].includes(String(target.last_run_status)) ||
      db.prepare('SELECT id FROM pending_claude_triggers WHERE scheduled_task_id=? LIMIT 1').get(target.id))
    throw AppError.conflict('rollback-task-run-pending');
  if (typeof target.updated_at !== 'string' || !Number.isFinite(Date.parse(target.updated_at)))
    throw AppError.conflict('rollback-unverifiable-task-snapshot');
  const priorValue = snapshot.priorValue;
  if ((field === 'prompt' && (priorValue == null || !priorValue.trim())) ||
      (field === 'scheduledTime' && (typeof priorValue !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(priorValue) ||
        !['daily', 'weekly', 'monthly'].includes(String(target.schedule_type)))) ||
      (field === 'cronExpression' && (typeof priorValue !== 'string' || !cron.validate(priorValue) || target.schedule_type !== 'cron')))
    throw AppError.conflict('rollback-unverifiable-task-preimage');
  const bindingProfiles: Array<Record<string, unknown>> = [];
  if (field === 'agentConfigId') for (const id of [...new Set([priorValue, snapshot.expectedAppliedValue])]) {
    if (id === null) continue;
    if (!id.trim()) throw AppError.conflict('rollback-unverifiable-task-preimage');
    const profile = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!profile) throw AppError.conflict('rollback-task-binding-target-unavailable');
    assertTargetReadable(profile, proposal, actor); bindingProfiles.push(profile);
  }
  const nextRunAt = timing ? computeNextRun({ scheduleType: String(target.schedule_type),
    scheduledTime: field === 'scheduledTime' ? priorValue : target.scheduled_time as string | null,
    scheduledDay: target.scheduled_day as number | null,
    cronExpression: field === 'cronExpression' ? priorValue : target.cron_expression as string | null,
    runAt: target.run_at as string | null, timezone: String(target.timezone), after: new Date() }) : null;
  if (timing && nextRunAt === null) throw AppError.conflict('rollback-unverifiable-task-preimage');
  return { rawProposal, target, projection: null, bindingProfiles,
    plan: { adapter: 'scheduled-task-field', targetId: String(target.id), field, priorValue,
      expectedAppliedValue: snapshot.expectedAppliedValue, timing, nextRunAt } };
}

/** A versioned original-decision-attested receipt, never an unverified legacy
 * snapshot or a self-computed checksum, defines the supported inverse. The pure adapter owns exact target,
 * file, source and receipt validation; this layer owns the actual human grant.
 */
function captureBody(proposal: AgentOrgProposal, rawProposal: Record<string, unknown>, actor: RollbackApprover): Capture {
  let body: OrgProposalBodyRollbackCapture | null;
  try { body = captureOrgProposalBodyRollback(proposal); }
  catch { throw AppError.conflict('rollback-unverifiable-body-receipt'); }
  if (!body || body.version !== 1 || body.adapter !== 'body-v1' || body.expectedTargets.length === 0 ||
      body.expectedTargets.length !== body.restoredTargets.length ||
      canonicalOrgProposalBodyMaterial(body.rawProposal) !== canonicalOrgProposalBodyMaterial(rawProposal))
    throw AppError.conflict('rollback-unverifiable-body-receipt');
  const action = proposal.kind === 'consolidate-skill' ? 'restore-consolidation'
    : proposal.kind === 'refine-recipe' ? 'restore-recipe' : 'restore-skill-body';
  const closed = decodeOrgProposalBodyReview(body.review);
  if (!closed || closed.contentState === 'invalid' || closed.action !== action)
    throw AppError.conflict('rollback-unverifiable-body-receipt');
  // Actual private source/recipe ownership is rederived by the inverse
  // adapter. Unowned legacy global skills keep their existing edit policy;
  // an owned proposal is not a grant over another account's private source.
  if (body.ownerUserIds.some(id => !Number.isSafeInteger(id) || id <= 0 || id !== actor.id ||
      proposal.ownerUserId != null && proposal.ownerUserId !== id))
    throw AppError.conflict('rollback-target-not-readable');
  return { rawProposal, target: body.expectedTargets[0].row,
    plan: { adapter: 'body-v1', targetId: body.expectedTargets[0].id }, projection: null,
    body: { ...body, review: closed } };
}

function capture(proposal: AgentOrgProposal, actor: RollbackApprover = { id: proposal.ownerUserId ?? 0, role: 'system' }): Capture {
  const db = currentDatabase();
  const raw = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id) as Record<string, unknown> | undefined;
  if (!raw || JSON.stringify(agentOrgProposalToJson(originalProposal(raw))) !== JSON.stringify(agentOrgProposalToJson(proposal)))
    throw AppError.conflict('rollback-proposal-changed');
  if (!safeRevision(raw.revision) || (!['active', 'measuring'].includes(String(raw.status)) &&
      !(raw.status === 'applied' && bodyKinds.has(proposal.kind)))) throw AppError.conflict('rollback-proposal-not-restorable');
  if (!proposal.beforeSnapshotJson || !proposal.changeJson) throw AppError.conflict('rollback-unverifiable-legacy-snapshot');
  if (bodyKinds.has(proposal.kind)) return captureBody(proposal, raw, actor);
  const snapshot = safeJson(proposal.beforeSnapshotJson, 'rollback snapshot') as Record<string, unknown>;
  if (proposal.kind === 'refine-task') return captureTask(proposal, snapshot, raw, actor);
  let plan: AgentConfigRollbackPlan;
  if (scopeKinds.has(proposal.kind)) {
    const verified = verifyScopeSnapshotForRevert(snapshot, proposal.kind, proposal.changeJson);
    if (!verified) throw AppError.conflict('rollback-unverifiable-scope-snapshot');
    const value = verified.snapshot;
    plan = { adapter: 'scope-v2', targetId: value.target.id, field: value.field,
      priorValue: value.priorValue, expectedAppliedValue: value.expectedAppliedValue, targetRevision: 0 };
  } else if (proposal.kind === 'grant-delegation' || proposal.kind === 'expand-delegation') {
    plan = delegationRollbackPlan(proposal, snapshot);
  } else if (proposal.kind === 'refine-config' && snapshot && typeof snapshot === 'object' &&
    typeof snapshot.agentConfigId === 'string' && (snapshot.field === 'system_prompt' || snapshot.field === 'model') &&
    nullableString(snapshot.priorValue) && nullableString(snapshot.expectedAppliedValue)) {
    const change = safeJson(proposal.changeJson, 'rollback config change') as { configPatch?: Record<string, unknown> };
    const patch = change?.configPatch;
    if (!patch || patch.agentConfigId !== snapshot.agentConfigId || patch.field !== snapshot.field || patch.value !== snapshot.expectedAppliedValue)
      throw AppError.conflict('rollback-config-snapshot-mismatch');
    if (snapshot.priorValue == null || !snapshot.priorValue.trim()) throw AppError.conflict('rollback-empty-preimage-adapter-required');
    if (snapshot.field === 'system_prompt' && (typeof snapshot.expectedAppliedValue !== 'string' || !snapshot.expectedAppliedValue.trim())) throw AppError.conflict('rollback-empty-current-prompt-adapter-required');
    if (snapshot.field === 'model' && (typeof snapshot.expectedAppliedValue !== 'string' || !/^[^/]+\/.+/.test(snapshot.expectedAppliedValue))) throw AppError.conflict('rollback-model-postimage-adapter-required');
    if (snapshot.field === 'model' && !/^[^/]+\/.+/.test(snapshot.priorValue)) throw AppError.conflict('rollback-model-preimage-adapter-required');
    plan = { adapter: 'scalar-config', targetId: snapshot.agentConfigId, field: snapshot.field,
      priorValue: snapshot.priorValue, expectedAppliedValue: snapshot.expectedAppliedValue, targetRevision: 0 };
  } else throw AppError.conflict('rollback-unsupported-or-unverifiable-adapter');
  if (proposal.targetRef != null && ![`agent_config:${plan.targetId}`, `profile:${plan.targetId}`].includes(proposal.targetRef))
    throw AppError.conflict('rollback-target-reference-mismatch');
  const target = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(plan.targetId) as Record<string, unknown> | undefined;
  if (!target || !safeRevision(target.revision) || currentField(target, plan.field) !== plan.expectedAppliedValue)
    throw AppError.conflict('rollback-current-postimage-changed');
  assertTargetReadable(target, proposal, actor);
  plan.targetRevision = target.revision;
  // A verified core NULL restores inheritance, rendered and signed below.
  // NULL MCP/skill scopes still require their separate expansion adapters.
  if (plan.adapter === 'scope-v2' && plan.priorValue === null && plan.field !== 'corePermissionsJson')
    throw AppError.conflict('rollback-unrestricted-preimage-adapter-required');
  const config = new AgentConfigsRepository().getById(plan.targetId);
  if (!config || config.revision !== target.revision || !isProjectableAgentConfig(config)) throw AppError.conflict('rollback-profile-not-projectable');
  const snapshotFile = readAgentProfileProjectionSnapshot(plan.targetId);
  if (!snapshotFile.file) throw AppError.conflict('rollback-missing-file-preimage-adapter-required');
  const bytes = Buffer.from(snapshotFile.file.bytesBase64, 'base64'); const currentContents = bytes.toString('utf8');
  if (!Buffer.from(currentContents).equals(bytes)) throw AppError.conflict('rollback-profile-encoding-adapter-required');
  if (!agentProfileProjectionBytesEquivalent(renderAgentProfileContents(config, currentContents, agentProfileRenderInputs(config)), currentContents))
    throw AppError.conflict('rollback-profile-projection-divergent');
  const restored: AgentConfig = { ...config };
  if (plan.field === 'model') {
    const separator = plan.priorValue!.indexOf('/');
    restored.modelProvider = plan.priorValue!.slice(0, separator); restored.modelId = plan.priorValue!.slice(separator + 1);
  } else if (plan.field === 'system_prompt') restored.systemPrompt = plan.priorValue;
  else restored[plan.field] = plan.priorValue;
  const contents = renderAgentProfileContents(restored, currentContents, agentProfileRenderInputs(restored));
  if (Buffer.byteLength(contents, 'utf8') > 1024 * 1024) throw AppError.conflict('rollback-profile-size-adapter-required');
  return { rawProposal: raw, target, plan, projection: { snapshot: snapshotFile, contents } };
}
function digest(proposal: AgentOrgProposal, actorId: number, observed: Capture): string {
  if (observed.body) return createHash('sha256').update(canonicalOrgProposalBodyMaterial({
    domain: 'rhythm-human-self-improvement-body-rollback-v1', action: 'rollback', approverUserId: actorId,
    proposal: agentOrgProposalToJson(proposal), observed,
  })).digest('hex');
  return hash({ domain: 'rhythm-human-self-improvement-rollback-v1', action: 'rollback', approverUserId: actorId,
    proposal: agentOrgProposalToJson(proposal), observed });
}
export function orgProposalRollbackAvailability(proposal: AgentOrgProposal): { supported: boolean; reason: string | null } {
  try { capture(proposal); return { supported: true, reason: null }; } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return { supported: false, reason: /^rollback-[a-z-]+$/.test(message) ? message : 'rollback-target-or-file-unavailable' };
  }
}

function assertApprover(proposal: AgentOrgProposal, actor: RollbackApprover): void {
  if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0) throw AppError.unauthorized('Rollback approver must be signed in');
  if (proposal.ownerUserId == null ? actor.role !== 'admin' && actor.role !== 'system' : proposal.ownerUserId !== actor.id)
    throw AppError.notFound('AgentOrgProposal');
}
function assertTargetReadable(target: Record<string, unknown>, proposal: AgentOrgProposal, actor: RollbackApprover): void {
  // Current agent_configs is a global local profile store, with no owner/ACL
  // columns. Never infer a private target's ownership from its proposal.
  const accessColumns = Object.keys(target).filter(key => /(owner|visibility|access|project|collaborator|created_by)/.test(key));
  if (accessColumns.some(key => !['owner_user_id', 'visibility'].includes(key))) throw AppError.conflict('rollback-target-access-adapter-required');
  const owner = target.owner_user_id;
  if ((owner != null && (owner !== actor.id || proposal.ownerUserId !== owner)) ||
      (target.visibility === 'private' && owner == null)) throw AppError.conflict('rollback-target-not-readable');
}
function review(observed: Capture): OrgProposalRollbackReview {
  if (observed.body) {
    const closed = decodeOrgProposalBodyReview(observed.body.review);
    if (!closed || closed.contentState === 'invalid') throw AppError.conflict('rollback-unverifiable-body-receipt');
    if (closed.contentState !== 'complete') throw AppError.conflict('rollback-preview-expansion-required');
    return closed;
  }
  const plan = observed.plan;
  if (plan.adapter === 'body-v1') throw AppError.conflict('rollback-unverifiable-body-receipt');
  // No unseen/truncated value can be authorized. An expansion endpoint is a
  // separate UI adapter; keep this first closed preview exactly bounded.
  if ((plan.priorValue?.length ?? 0) > 32768 || (plan.expectedAppliedValue?.length ?? 0) > 32768)
    throw AppError.conflict('rollback-preview-expansion-required');
  const label = String((plan.adapter === 'scheduled-task-field' ? observed.target.name : observed.target.label) ?? plan.targetId);
  return { action: 'rollback', targetType: plan.adapter === 'scheduled-task-field' ? 'scheduled_task' : 'agent_config', targetId: plan.targetId,
    profileLabel: label.length <= 200 ? label : `${label.slice(0, 199)}…`, field: plan.field,
    currentValue: plan.expectedAppliedValue, restoredValue: plan.priorValue,
    ...(plan.adapter === 'scheduled-task-field' && plan.timing ? { currentNextRunAt: observed.target.next_run_at as string | null, restoredNextRunAt: plan.nextRunAt } : {}) };
}
export function orgProposalRollbackFailureMessage(reason: string | null): string {
  switch (reason) {
    case 'rollback-profile-projection-divergent': return "The agent's file differs from its saved settings. Review it before reverting.";
    case 'rollback-preview-expansion-required': return 'This change needs a fuller review before it can be reverted.';
    case 'rollback-target-not-readable': case 'rollback-target-access-adapter-required': return "You do not have access to this change's target.";
    case 'rollback-proposal-changed': case 'rollback-current-postimage-changed': return 'This change has been edited. Refresh and review it again.';
    case 'rollback-unsupported-postgres-split-target': return 'Reverting this target is not available in this connection.';
    case 'rollback-empty-preimage-adapter-required': case 'rollback-empty-current-prompt-adapter-required':
    case 'rollback-model-preimage-adapter-required': case 'rollback-model-postimage-adapter-required':
    case 'rollback-unrestricted-preimage-adapter-required': case 'rollback-missing-file-preimage-adapter-required':
    case 'rollback-unverifiable-body-receipt':
    case 'rollback-unverifiable-task-snapshot': case 'rollback-unverifiable-task-preimage':
    case 'rollback-unverifiable-legacy-snapshot': case 'rollback-unverifiable-scope-snapshot': case 'rollback-unverifiable-json':
    case 'rollback-unverifiable-delegation-snapshot': case 'rollback-unverifiable-delegation-additions': case 'rollback-unverifiable-delegation-prior':
      return 'The previous state was not recorded completely, so it cannot be restored safely.';
    case 'rollback-task-run-pending': return 'This task has a queued or running operation. Review the change after it settles.';
    case 'rollback-task-binding-target-unavailable': return 'The prior task profile is no longer available. Review the binding before reverting.';
    case 'rollback-unsupported-or-unverifiable-adapter': return 'Reverting this kind of change is not available yet.';
    default: return 'This change cannot be verified for reverting right now. Refresh and review it again.';
  }
}
export function orgProposalRollbackView(proposal: AgentOrgProposal, actor: RollbackApprover): {
  rollbackReview: OrgProposalRollbackReview | null; humanRollbackChallenge: OrgProposalRollbackChallenge | null;
  rollbackUnavailableReason: string | null; rollbackUnavailableMessage: string | null;
} {
  assertApprover(proposal, actor);
  try {
    const observed = capture(proposal, actor);
    const rollbackReview = review(observed); const payloadDigest = digest(proposal, actor.id, observed);
    return { rollbackReview, humanRollbackChallenge: { proposalRevision: Number(proposal.revision),
      decisionNonce: `org_${proposal.revision}_${payloadDigest.slice(0, 32)}`, payloadDigest }, rollbackUnavailableReason: null, rollbackUnavailableMessage: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason = /^rollback-[a-z-]+$/.test(message) ? message : 'rollback-target-or-file-unavailable';
    return { rollbackReview: null, humanRollbackChallenge: null,
      rollbackUnavailableReason: reason, rollbackUnavailableMessage: orgProposalRollbackFailureMessage(reason) };
  }
}
export function orgProposalRollbackChallenge(proposal: AgentOrgProposal, actor: RollbackApprover): OrgProposalRollbackChallenge {
  const view = orgProposalRollbackView(proposal, actor);
  if (!view.humanRollbackChallenge) throw AppError.conflict(view.rollbackUnavailableReason ?? 'rollback-unavailable');
  return view.humanRollbackChallenge;
}
export async function authorizeOrgProposalRollback(req: Request, proposal: AgentOrgProposal,
  body: Record<string, unknown>): Promise<OrgProposalRollbackAuthority> {
  let failure: unknown; requireDesktopHumanCapability(req, {} as Response, (error?: unknown) => { failure = error; });
  if (failure) throw failure;
  const actor = req.auth?.user;
  if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0) throw AppError.unauthorized('Rollback approver must be signed in');
  if (proposal.ownerUserId == null ? actor.role !== 'admin' && actor.role !== 'system' : proposal.ownerUserId !== actor.id)
    throw AppError.notFound('AgentOrgProposal');
  const observed = capture(proposal, actor); review(observed);
  const expectedDigest = digest(proposal, actor.id, observed);
  const nonce = `org_${proposal.revision}_${expectedDigest.slice(0, 32)}`;
  if (body.proposalRevision !== proposal.revision || body.decisionNonce !== nonce || body.payloadDigest !== expectedDigest ||
    typeof body.signature !== 'string' || !verifyHumanApprovalSignature({ approvalId: proposal.id, status: 'approved',
      decisionNonce: nonce, payloadDigest: expectedDigest, signature: body.signature })) throw AppError.conflict('Exact displayed rollback signature is required');
  const db = currentDatabase(); const actorId = actor.id; const role = actor.role;
  const home = homedir(); const fixture = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  const capability = env.humanApprovalCapabilitySha256; const publicKey = env.humanApprovalPublicKey;
  const token = Object.freeze({ kind: 'org-proposal-rollback-authority' as const });
  records.set(token, { actorId, actorRole: role, digest: expectedDigest, used: false, db, proposal: Object.freeze({ ...proposal }), capture: deepFreeze(observed),
    assertContext: () => {
      if (currentDatabase() !== db || homedir() !== home || process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST !== fixture ||
        env.humanApprovalCapabilitySha256 !== capability || env.humanApprovalPublicKey !== publicKey ||
        req.auth?.user.id !== actorId || req.auth?.user.role !== role) throw AppError.forbidden('Rollback authority context changed');
    } });
  return token;
}
export function hasUnconsumedOrgProposalRollbackAuthority(token?: OrgProposalRollbackAuthority): boolean {
  const record = token && records.get(token); return !!record && !record.used;
}
/** Consume inside the synchronous SQLite restore transaction, before any write. */
function rollbackAuditProvenance(proposal: AgentOrgProposal, actorUserId: number, decisionDigest: string): string {
  let provenance: Record<string, unknown> = {};
  if (proposal.provenanceJson) {
    try { const value = JSON.parse(proposal.provenanceJson); provenance = value && typeof value === 'object' && !Array.isArray(value) ? value : { priorProvenanceJson: proposal.provenanceJson }; }
    catch { provenance = { priorProvenanceJson: proposal.provenanceJson }; }
  }
  return JSON.stringify({ ...provenance, humanRollback: { actorUserId, decisionDigest } });
}
function consumeRollbackAuthority(token: OrgProposalRollbackAuthority, proposal: AgentOrgProposal): OrgProposalRollbackPlan & { actorUserId: number; decisionDigest: string; auditProvenanceJson: string; projection: Capture['projection']; targetRaw: Record<string, unknown>; proposalRaw: Record<string, unknown>; bindingProfiles: Array<Record<string, unknown>>; bodyCapture?: OrgProposalBodyRollbackCapture } {
  const record = records.get(token);
  if (!record || record.used) throw AppError.forbidden('Current human rollback authority is required');
  record.used = true; record.assertContext();
  const observed = proposal.kind === 'refine-task' || record.capture.body
    ? capture(proposal, { id: record.actorId, role: record.actorRole }) : capture(proposal);
  if (digest(proposal, record.actorId, observed) !== record.digest) throw AppError.conflict('Rollback reviewed state changed');
  return { ...record.capture.plan, actorUserId: record.actorId, decisionDigest: record.digest, auditProvenanceJson: rollbackAuditProvenance(record.proposal, record.actorId, record.digest), projection: JSON.parse(JSON.stringify(record.capture.projection)) as Capture['projection'],
    targetRaw: JSON.parse(JSON.stringify(record.capture.target)) as Record<string, unknown>,
    proposalRaw: JSON.parse(JSON.stringify(record.capture.rawProposal)) as Record<string, unknown>,
    bindingProfiles: JSON.parse(JSON.stringify(record.capture.bindingProfiles ?? [])) as Array<Record<string, unknown>>,
    ...(record.capture.body ? { bodyCapture: JSON.parse(JSON.stringify(record.capture.body)) as OrgProposalBodyRollbackCapture } : {}) };
}
/** Preserve the existing profile consumer's non-null file/type contract. */
export function consumeOrgProposalRollbackAuthority(token: OrgProposalRollbackAuthority, proposal: AgentOrgProposal): AgentConfigRollbackPlan & {
  actorUserId: number; decisionDigest: string; auditProvenanceJson: string;
  projection: NonNullable<Capture['projection']>;
} {
  const result = consumeRollbackAuthority(token, proposal);
  if (result.adapter === 'scheduled-task-field' || result.adapter === 'body-v1' || !result.projection) throw AppError.conflict('rollback-profile-adapter-mismatch');
  const { targetRaw: _target, proposalRaw: _proposal, bindingProfiles: _bindings, ...profile } = result;
  return { ...profile, projection: result.projection };
}
/** Task consumer is separate: no generic profile/file restoration privilege. */
export function consumeOrgProposalTaskRollbackAuthority(token: OrgProposalRollbackAuthority, proposal: AgentOrgProposal): ScheduledTaskRollbackPlan & {
  actorUserId: number; decisionDigest: string; auditProvenanceJson: string; projection: null;
  targetRaw: Record<string, unknown>; proposalRaw: Record<string, unknown>; bindingProfiles: Array<Record<string, unknown>>;
} {
  const result = consumeRollbackAuthority(token, proposal);
  if (result.adapter !== 'scheduled-task-field' || result.projection !== null) throw AppError.conflict('rollback-task-adapter-mismatch');
  return { ...result, projection: null };
}

/** Dedicated one-action body inverse. No raw target plan or request flag can
 * replace the private signed record; returned material is a deep copy. The
 * writer owns exact target/proposal/file CAS and its coherent terminal receipt.
 */
export function consumeOrgProposalBodyRollbackAuthority(token: OrgProposalRollbackAuthority, proposal: AgentOrgProposal): {
  capture: OrgProposalBodyRollbackCapture; actorUserId: number; decisionDigest: string;
  auditProvenanceJson: string; assertContext: () => void;
} {
  const result = consumeRollbackAuthority(token, proposal);
  if (result.adapter !== 'body-v1' || !result.bodyCapture || result.projection !== null)
    throw AppError.conflict('rollback-body-adapter-mismatch');
  return { capture: result.bodyCapture, actorUserId: result.actorUserId, decisionDigest: result.decisionDigest,
    auditProvenanceJson: result.auditProvenanceJson,
    assertContext: () => assertConsumedOrgProposalRollbackContext(token) };
}

export function assertConsumedOrgProposalRollbackContext(token: OrgProposalRollbackAuthority, checkOriginalFile = false): void {
  const record = records.get(token);
  if (!record?.used) throw AppError.forbidden('Consumed rollback authority is required');
  record.assertContext();
  if (checkOriginalFile && record.capture.projection && JSON.stringify(readAgentProfileProjectionSnapshot(record.capture.plan.targetId)) !== JSON.stringify(record.capture.projection.snapshot))
    throw AppError.conflict('Rollback profile file changed before projection');
}

/** Passive review evidence only: no target/status restore or new authority. */
export async function recordHeldOrgProposalRollback(proposal: AgentOrgProposal,
  patch: { baselineScore?: number | null; postScore?: number | null; measureReason?: string | null } = {},
  reason = 'human-approval-required'): Promise<boolean> {
  const message = `[human-rollback-held] ${reason}${patch.measureReason ? `; ${patch.measureReason}` : ''}`;
  const baseline = patch.baselineScore === undefined ? proposal.baselineScore : patch.baselineScore;
  const post = patch.postScore === undefined ? proposal.postScore : patch.postScore;
  if (env.dbClient === 'postgres') {
    const result = await getPostgresPool().query(`UPDATE agent_org_proposals SET baseline_score=$1,post_score=$2,measure_reason=$3,revision=revision+1,updated_at=$4 WHERE id=$5 AND revision=$6 AND status=$7`,
      [baseline, post, message, new Date().toISOString(), proposal.id, proposal.revision, proposal.status]);
    return result.rowCount === 1;
  }
  return getDb().prepare('UPDATE agent_org_proposals SET baseline_score=?,post_score=?,measure_reason=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND status=?')
    .run(baseline, post, message, new Date().toISOString(), proposal.id, proposal.revision, proposal.status).changes === 1;
}


/** The raw profile CAS writer requires the exact consumed human decision AND
 * its actual committed proposal/target successor, never just an actor/flag. */
export function assertOrgProposalRollbackProjectionAuthority(token: OrgProposalRollbackAuthority | undefined,
  configId: string, expectedFile: AgentProfileProjectionSnapshot, desiredContents: string): void {
  const record = token && records.get(token);
  const plan = record?.capture.plan;
  if (!record?.used || !plan || (plan.adapter === 'scheduled-task-field' || plan.adapter === 'body-v1') || !record.capture.projection || plan.targetId !== configId ||
      JSON.stringify(record.capture.projection.snapshot) !== JSON.stringify(expectedFile) ||
      record.capture.projection.contents !== desiredContents) throw AppError.forbidden('Exact committed rollback projection authority is required');
  record.assertContext();
  const db = record.db; const oldProposal = record.capture.rawProposal; const oldTarget = record.capture.target;
  const currentProposal = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(record.proposal.id) as Record<string, unknown> | undefined;
  const currentTarget = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(configId) as Record<string, unknown> | undefined;
  if (!currentProposal || !currentTarget) throw AppError.conflict('Rollback committed successor vanished');
  const expectedProposal = { ...oldProposal, status: 'reverted', revision: Number(oldProposal.revision) + 1,
    measure_reason: 'Exact human-approved rollback', provenance_json: rollbackAuditProvenance(record.proposal, record.actorId, record.digest), updated_at: currentProposal.updated_at };
  const expectedTarget: Record<string, unknown> = { ...oldTarget, revision: Number(oldTarget.revision) + 1, updated_at: currentTarget.updated_at };
  if (plan.field === 'model') {
    const separator = plan.priorValue!.indexOf('/'); expectedTarget.model_provider = plan.priorValue!.slice(0, separator);
    expectedTarget.model_id = plan.priorValue!.slice(separator + 1);
  } else expectedTarget[fieldColumns[plan.field]] = plan.priorValue;
  if (JSON.stringify(currentProposal) !== JSON.stringify(expectedProposal) || JSON.stringify(currentTarget) !== JSON.stringify(expectedTarget))
    throw AppError.conflict('Rollback committed successor changed before projection');
}
