/**
 * Org proposal apply service (#826 / org-optimizer-10).
 *
 * Approve on the human-gate review queue must run "the matching generator's
 * apply step (the same code the auto path would run, but only after explicit
 * human consent)" per the decision doc. As of this issue, none of the
 * per-kind generators (org-optimizer-06 through 09, 12, 13) exist yet — this
 * module provides the pluggable seam they will register into, plus the two
 * gate checks and re-validation step this issue's acceptance criteria require
 * today:
 *
 *   - `requiresSecurityNote(proposal)` — true for `external-adoption` (needs
 *     `provenanceJson`: source/stars/downloads/last-updated/maintainer/
 *     license/install-cmd) and `webhook-wiring` (needs `provenanceJson`
 *     carrying the security note: trigger source/event, target agent/recipe +
 *     scope, HMAC setup, SSRF/allowlist, fencing confirmation). Both gate
 *     approval on presence of a non-empty `provenanceJson` — the review UI is
 *     a UX aid; this predicate is the real gate (#827 safety note).
 *   - `validateProposalChange(proposal)` — kind-specific re-validation run at
 *     apply time, never at proposal time, so a change that was valid when
 *     proposed but has since drifted (e.g. references a name no longer live)
 *     is refused rather than silently applied. Fails CLOSED: an unknown kind
 *     with no registered validator is refused, not passed through.
 *   - `applyProposal(proposal)` — runs the registered apply step for the
 *     proposal's kind. Until a generator lands (org-optimizer-06..09,12,13),
 *     the default apply step is a no-op that only advances status — there is
 *     no bespoke privileged write here; those writes land inside each
 *     generator's own apply function per the decision doc's safety
 *     invariant #6 ("writes happen in the server-side apply step behind the
 *     queue, not from the agent's tool surface"). Kinds are registered via
 *     {@link registerProposalApplier} so future generator issues plug in
 *     without touching this file's control flow.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { env } from '../config/env';
import { getDb } from '../database/db';
import type {
  AgentOrgProposal,
  AgentOrgProposalInput,
  RevisionedAgentOrgProposal,
} from '../models/agent_org_proposal';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { containsScopeBearingPayload, parseScopeMutation } from './scope_mutation_contract';
import { parseStrictJson } from './strict_json';
import { CONFIG_PATCH_FIELDS } from './org_diagnosis_types';
import type { PostApplyTarget } from './post_apply_lifecycle';
import { carryOrgEvaluationApplyFence } from './org_evaluation_apply_fence';
import { validateToolInstallChange } from './tool_install_proposal_validator';
import {
  evaluateToolInstallSafetyAsync,
  readValidatedToolInstallInputs,
  type ToolInstallSafetyOptions,
} from './tool_install_safety_policy';
import { applyApprovedScopeProposal } from './org_proposal_scope_lifecycle';
import { approveVettedToolInstallProposalAsync } from './tool_install_proposal_lifecycle';
import { logger } from '../utils/logger';
import { AppError } from '../errors/app_error';
import { assertOrgProposalApplicationAuthority, consumeOrgProposalApplicationAuthority, assertConsumedOrgProposalApplicationContext, assertConsumedOrgProposalApplicationOwner, assertConsumedOrgProposalWriterClaim, assertConsumedOrgProposalBodyTarget, readConsumedOrgProposalBodyAttestation,
  type OrgProposalApplicationAuthority } from '../security/org_proposal_human_authority';

// Only the durable approval path below can arm the raw registered applier.
const authorizedApplierRows = new WeakMap<AgentOrgProposal, { authority: OrgProposalApplicationAuthority; rowBytes: string }>();

type ActiveProposalApplication = { authority: OrgProposalApplicationAuthority; proposal: AgentOrgProposal;
  rowBytes: string; active: boolean };
const applicationContext = new AsyncLocalStorage<ActiveProposalApplication>();

/** Read-only post-commit custody checks may outlive the applier's ALS span.
 * This closure cannot enter a writer or replace its exact approved-row check. */
export function captureActiveOrgProposalBodyCommitContext(proposal: AgentOrgProposal): () => void {
  assertActiveOrgProposalApplicationContext(proposal);
  const active = applicationContext.getStore()!;
  return () => {
    assertConsumedOrgProposalApplicationContext(active.authority);
    if (active.proposal !== proposal || JSON.stringify(proposal) !== active.rowBytes)
      throw AppError.reconciliationRequired('Committed body decision context changed');
  };
}

/** Only the private claimed-row entry below creates this asynchronous scope.
 * Recheck at real writer handoffs; a settled/detached operation has no authority. */
export function assertActiveOrgProposalApplicationContext(proposal?: AgentOrgProposal): void {
  const active = applicationContext.getStore();
  if (!active?.active || proposal && proposal !== active.proposal)
    throw AppError.forbidden('Active exact proposal application context is required');
  assertConsumedOrgProposalApplicationContext(active.authority);
  if (JSON.stringify(active.proposal) !== active.rowBytes)
    throw AppError.conflict('Active claimed proposal changed during application');
  assertConsumedOrgProposalWriterClaim(active.authority, active.proposal);
}

/** For established source/target owners only. Unowned global skills keep the
 * existing authenticated global-edit policy; this adds no new private ACL. */
export function assertActiveOrgProposalTargetOwner(proposal: AgentOrgProposal, ownerUserId: number): void {
  assertActiveOrgProposalApplicationContext(proposal);
  assertConsumedOrgProposalApplicationOwner(applicationContext.getStore()!.authority, ownerUserId);
}

/** No public grant: only the existing private consumed ALS claim can enter an
 * exact body write span. Capture objects/digests alone never authorize writes. */
export function assertActiveOrgProposalBodyTarget(proposal: AgentOrgProposal, freshlyCapturedDigest: string): void {
  assertActiveOrgProposalApplicationContext(proposal);
  assertConsumedOrgProposalBodyTarget(applicationContext.getStore()!.authority, proposal, freshlyCapturedDigest);
}

/** Descriptive original signed proof for a durable body receipt; never an
 * application/rollback capability. No token or public grant factory escapes. */
export function readActiveOrgProposalBodyAttestation(proposal: AgentOrgProposal): import('../security/org_proposal_human_authority').OrgProposalBodyDecisionAttestation {
  assertActiveOrgProposalApplicationContext(proposal);
  return readConsumedOrgProposalBodyAttestation(applicationContext.getStore()!.authority, proposal);
}

export interface ProposalValidationResult {
  valid: boolean;
  reason?: string;
}

export type ProposalValidator = (
  proposal: AgentOrgProposal,
) => ProposalValidationResult | Promise<ProposalValidationResult>;

export interface ProposalApplyResult {
  /** Whether the applied change is measurable (advances to 'measuring') or terminal ('applied' stays). */
  measurable: boolean;
  /** Code-owned committed target outcome; never inferred from serialized proposal fields. */
  targetProjectionHold?: string;
  /** Code-owned receipt observation after durable commit; never serialized authority or another target write. */
  confirmGeneratedSkillCatalog?: (
    applied: RevisionedAgentOrgProposal, assertContext: () => void,
  ) => Promise<RevisionedAgentOrgProposal>;
  /** Snapshot of prior state for rollback — stored as before_snapshot_json. */
  beforeSnapshotJson?: string;
  /**
   * Optional reshaped `change_json` the applier wants persisted alongside the
   * `applied` transition. Used by the workflow-prompt-fix applier (#971) to
   * rewrite a prose diagnosis into the `BodyRefinementChange` shape the measure
   * step reads. Undefined leaves `change_json` untouched (the common case).
   */
  changeJson?: string;
  /**
   * W1 package C — the prepared human scope pair. Present iff this proposal is
   * a scope kind. Preparation touches neither the database nor the disk; the
   * lifecycle service claims `approved`, commits the target and the proposal in
   * ONE atomic revision-fenced transaction, and only then projects. A callback
   * that mutated the target after a `proposed -> applied` claim could not be
   * fenced on the target revision, which is why that seam is gone.
   */
  scopePair?: PreparedScopePair;
  /** Present only when this apply mutated one identifiable agent_configs row. */
  postApplyTarget?: PostApplyTarget;
}

/** The exact, revision-fenceable target mutation a scope proposal describes. */
export interface PreparedScopePair {
  targetId: string;
  field: 'allowedMcpsJson' | 'allowedSkillsJson' | 'corePermissionsJson';
  priorValue: string | null;
  nextValue: string;
  /** Evaluated proposals must commit against the profile revision that was actually tested. */
  frozenTargetRevision?: number;
  /** Code-owned synchronous source assertion; never input or serialized authority. */
  assertSourceContext?: () => void;
}

export type ProposalApplier = (
  proposal: AgentOrgProposal,
) => ProposalApplyResult | Promise<ProposalApplyResult>;

const KINDS_REQUIRING_SECURITY_NOTE = new Set(['external-adoption', 'webhook-wiring']);

/**
 * True when `proposal.kind` is one of the two kinds the decision doc requires
 * a mandatory provenance/security note for before approval is permitted.
 */
export function requiresSecurityNote(proposal: Pick<AgentOrgProposal, 'kind'>): boolean {
  return KINDS_REQUIRING_SECURITY_NOTE.has(proposal.kind);
}

/**
 * Returns true iff `provenanceJson` is present and is non-empty, parseable
 * JSON with at least one key. An empty object or blank string does not
 * satisfy the gate — the note must actually carry content.
 */
export function hasSecurityNote(proposal: Pick<AgentOrgProposal, 'provenanceJson'>): boolean {
  const raw = proposal.provenanceJson;
  if (!raw || !raw.trim()) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.keys(parsed as Record<string, unknown>).length > 0
    );
  } catch {
    return false;
  }
}

// ── Kind-specific validators (re-run at apply time, never trusted from proposal time) ──

const validators: Record<string, ProposalValidator> = {};

/** Test/generator seam: register a validator for a proposal kind. */
export function registerProposalValidator(kind: string, validator: ProposalValidator): void {
  validators[kind] = validator;
}

/** Test-only: clear all registered validators/appliers back to defaults. */
export function resetProposalPluginsForTests(): void {
  for (const key of Object.keys(validators)) delete validators[key];
  for (const key of Object.keys(appliers)) delete appliers[key];
}

function parseChangeJson(proposal: AgentOrgProposal): Record<string, unknown> | null {
  if (!proposal.changeJson) return null;
  try {
    const parsed: unknown = JSON.parse(proposal.changeJson);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Default validator for `create-agent`: the change payload must at minimum
 * name the agent slug it would create. This stands in for the fuller
 * "names ⊆ live" check org-optimizer-08 will implement once it exists.
 */
function validateCreateAgent(proposal: AgentOrgProposal): ProposalValidationResult {
  const change = parseChangeJson(proposal);
  const agentSlug = change?.agentSlug;
  if (typeof agentSlug !== 'string' || !agentSlug.trim()) {
    return { valid: false, reason: 'change_json.agentSlug is required to create an agent' };
  }
  return { valid: true };
}

/**
 * Default validator for `external-adoption`: requires both the security note
 * (checked separately by the approve gate) and a named target to adopt.
 */
function validateExternalAdoption(proposal: AgentOrgProposal): ProposalValidationResult {
  const change = parseChangeJson(proposal);
  const serverName = change?.serverName ?? change?.skillName ?? change?.packageName;
  if (typeof serverName !== 'string' || !serverName.trim()) {
    return {
      valid: false,
      reason: 'change_json must name the server/skill/package being adopted',
    };
  }
  return { valid: true };
}

/**
 * Default validator for `webhook-wiring`: requires a wiring target (recipe or
 * scheduled task) so approval never fires a webhook into nothing.
 */
function validateWebhookWiring(proposal: AgentOrgProposal): ProposalValidationResult {
  const change = parseChangeJson(proposal);
  const taskTarget = typeof change?.targetScheduledTaskId === 'string' && change.targetScheduledTaskId.trim().length > 0;
  const recipeTarget = typeof change?.targetRecipeId === 'string' && change.targetRecipeId.trim().length > 0;
  if (Number(taskTarget) + Number(recipeTarget) !== 1) {
    return {
      valid: false,
      reason: 'change_json must specify exactly one targetScheduledTaskId or targetRecipeId',
    };
  }
  return { valid: true };
}

validators['create-agent'] = validateCreateAgent;
validators['external-adoption'] = validateExternalAdoption;
validators['webhook-wiring'] = validateWebhookWiring;
validators['tool-install'] = validateToolInstallChange;

const SCOPE_PROPOSAL_KINDS = new Set([
  'tighten-scope',
  'prune-scope',
  'refine-scope',
  'broaden-scope',
]);
const PROTECTED_SCOPE_FIELDS = new Set([
  'allowedMcpsJson',
  'allowedSkillsJson',
  'corePermissionsJson',
]);
const CONFIG_PATCH_FIELD_SET = new Set<string>(CONFIG_PATCH_FIELDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A `configPatch` subtree that genuinely matches the machine-applyable shape. */
export interface ValidatedConfigPatch {
  agentConfigId: string;
  field: (typeof CONFIG_PATCH_FIELDS)[number];
  value: string;
}

function isValidatedConfigPatchShape(value: unknown): value is ValidatedConfigPatch {
  if (!isPlainRecord(value)) return false;
  if (typeof value.agentConfigId !== 'string') return false;
  if (typeof value.field !== 'string' || !CONFIG_PATCH_FIELD_SET.has(value.field)) return false;
  if (typeof value.value !== 'string') return false;
  const extras = Object.keys(value).filter(
    (key) => key !== 'agentConfigId' && key !== 'field' && key !== 'value',
  );
  return extras.length === 0;
}

/**
 * Split a genuinely validated `configPatch` ({agentConfigId, field, value},
 * field in {@link CONFIG_PATCH_FIELDS}, no extra keys) out of a refine-config
 * `changeJson` payload, re-attaching `agentConfigId` to the remainder so a
 * scope-bearing check on "everything outside the patch" still sees it.
 *
 * #1434 root-cause fix: this narrowing was previously inlined only in this
 * module's `strictChangeJsonPreflight`. `org_proposal_apply.ts`'s
 * `revertProposal` ran `containsScopeBearingPayload` on the RAW `changeJson`
 * (no narrowing), which meant EVERY refine-config revert was misclassified
 * as scope-bearing and refused as `'unsafe-legacy-scope'` before it ever
 * reached its real config-field restore branch —
 * `containsScopeBearingPayload({configPatch:{agentConfigId,field,value}})`
 * is `true` on its own, since a bare `{agentConfigId, field, value}` object
 * is itself detected as scope-bearing regardless of its parent key. Both
 * modules now share this exact narrowing so they can never drift apart on
 * what counts as a validated machine-apply patch vs. an actual scope-bearing
 * mutation.
 *
 * Returns `{configPatch: null, outsideConfigPatch: parsed}` — i.e. NO
 * narrowing — whenever `parsed` isn't a plain object or `configPatch` isn't
 * exactly that validated shape. A malformed or unexpected-shape payload
 * fails closed: the caller's scope-bearing check then runs against the FULL
 * payload, unnarrowed.
 */
export function extractValidatedConfigPatch(parsed: unknown): {
  configPatch: ValidatedConfigPatch | null;
  outsideConfigPatch: unknown;
} {
  if (!isPlainRecord(parsed)) return { configPatch: null, outsideConfigPatch: parsed };
  const rawConfigPatch = parsed.configPatch;
  if (!isValidatedConfigPatchShape(rawConfigPatch)) {
    return { configPatch: null, outsideConfigPatch: parsed };
  }
  const outsideConfigPatch: Record<string, unknown> = Object.fromEntries(
    Object.entries(parsed).filter(([key]) => key !== 'configPatch'),
  );
  if (!Object.prototype.hasOwnProperty.call(outsideConfigPatch, 'agentConfigId')) {
    outsideConfigPatch.agentConfigId = rawConfigPatch.agentConfigId;
  }
  return { configPatch: rawConfigPatch, outsideConfigPatch };
}

/**
 * Rebuild D2 identity from proposal bytes that passed the real validator
 * before the durable applied transition. Only closed profile-mutation forms
 * are recognized; other mutations deliberately have no recovery target.
 */
export function reconstructPostApplyTarget(proposal: AgentOrgProposal): PostApplyTarget | undefined {
  try {
    if (proposal.kind === 'tool-install') {
      if (!readValidatedToolInstallInputs(proposal)) return undefined;
      const change = parseStrictJson(proposal.changeJson ?? '', 'tool-install change_json');
      if (!isPlainRecord(change) || typeof change.agentConfigId !== 'string' || !change.agentConfigId.trim()) {
        return undefined;
      }
      return { profileId: change.agentConfigId, changeType: 'tool' };
    }
    if (proposal.kind === 'refine-config') {
      const { configPatch } = extractValidatedConfigPatch(
        parseStrictJson(proposal.changeJson ?? '', 'refine-config change_json'),
      );
      if (!configPatch || PROTECTED_SCOPE_FIELDS.has(configPatch.field)) return undefined;
      return {
        profileId: configPatch.agentConfigId,
        changeType: configPatch.field === 'allowedDelegatesJson' ? 'tool' : 'prompt',
      };
    }
    if (SCOPE_PROPOSAL_KINDS.has(proposal.kind)) {
      const scope = parseScopeMutation(
        proposal.kind as Parameters<typeof parseScopeMutation>[0],
        proposal.changeJson ?? '',
      );
      return { profileId: scope.agentConfigId, changeType: 'scope' };
    }
  } catch {
    // A malformed durable payload is never interpreted as an action on retry.
  }
  return undefined;
}

function createAgentInspectionPayload(parsed: unknown): unknown {
  if (!isPlainRecord(parsed)) return parsed;
  const inspected = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) {
    if (
      (key === 'allowedMcpsJson' || key === 'allowedSkillsJson') &&
      typeof value === 'string'
    ) continue;
    Object.defineProperty(inspected, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (!Object.prototype.hasOwnProperty.call(inspected, 'agentConfigId')) {
    Object.defineProperty(inspected, 'agentConfigId', {
      value: parsed.agentSlug,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return inspected;
}

function strictChangeJsonPreflight(proposal: AgentOrgProposal): void {
  if (proposal.changeJson === null || proposal.changeJson === undefined) return;
  const parsed = parseStrictJson(proposal.changeJson, 'proposal change_json');
  if (SCOPE_PROPOSAL_KINDS.has(proposal.kind)) return;

  if (proposal.kind === 'create-agent') {
    if (containsScopeBearingPayload(createAgentInspectionPayload(parsed))) {
      throw new Error("proposal kind 'create-agent' cannot carry an unconsumed protected scope mutation");
    }
    return;
  }

  if (proposal.kind === 'refine-config') {
    const change = isPlainRecord(parsed) ? parsed : null;
    const rawConfigPatch = change?.configPatch;
    const configPatch = isPlainRecord(rawConfigPatch) ? rawConfigPatch : null;
    if (configPatch) {
      const extras = Object.keys(configPatch).filter(
        (key) => key !== 'agentConfigId' && key !== 'field' && key !== 'value',
      );
      if (extras.length > 0) {
        throw new Error(
          `proposal kind 'refine-config' configPatch contains unsupported key(s): ${extras.join(', ')}`,
        );
      }
      if (PROTECTED_SCOPE_FIELDS.has(String(configPatch.field))) {
        throw new Error(
          `proposal kind 'refine-config' cannot mutate protected scope field '${String(configPatch.field)}'`,
        );
      }
    }
    const { outsideConfigPatch } = extractValidatedConfigPatch(parsed);
    if (containsScopeBearingPayload(outsideConfigPatch)) {
      throw new Error("proposal kind 'refine-config' cannot carry a protected scope mutation");
    }
    return;
  }

  if (containsScopeBearingPayload(parsed)) {
    throw new Error(`proposal kind '${proposal.kind}' cannot carry a protected scope mutation`);
  }
}

/**
 * Re-validate a proposal's `change_json` at apply time. Fail-closed: a kind
 * with no registered validator is refused (never silently applied) so a new
 * proposal `kind` added ahead of its generator/validator cannot slip through
 * approval unchecked.
 */
export async function validateProposalChange(
  proposal: AgentOrgProposal,
): Promise<ProposalValidationResult> {
  try {
    strictChangeJsonPreflight(proposal);
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : 'proposal change_json is invalid',
    };
  }
  const validator = validators[proposal.kind];
  if (!validator) {
    return {
      valid: false,
      reason: `No re-validation is registered for proposal kind '${proposal.kind}'`,
    };
  }
  return validator(proposal);
}

// ── Kind-specific appliers ──────────────────────────────────────────────────

const appliers: Record<string, ProposalApplier> = {};

/** Test/generator seam: register the apply step for a proposal kind. */
export function registerProposalApplier(kind: string, applier: ProposalApplier): void {
  appliers[kind] = applier;
}

/**
 * Default applier used for every kind until its dedicated generator
 * (org-optimizer-06..09, 12, 13) registers a real one. Performs no privileged
 * writes — the privileged writes (agent_configs, allowed_delegates_json,
 * agent_webhook_endpoints, external install) are explicitly deferred to each
 * generator's own apply step per the decision doc's safety invariant #6.
 * `measurable: false` because there is no per-kind metric to measure yet
 * without the generator; once a generator registers its own applier it
 * decides its own measurability.
 */
function defaultApplier(): ProposalApplyResult {
  return { measurable: false };
}

/**
 * Run the apply step for `proposal.kind`. Always re-validates immediately
 * before applying (defense-in-depth even though the controller already
 * calls {@link validateProposalChange} directly, so any future caller of
 * this function gets the same fail-closed guarantee).
 */
export async function applyProposal(
  proposal: AgentOrgProposal,
  safetyOptions: ToolInstallSafetyOptions = {},
): Promise<ProposalApplyResult> {
  const grant = authorizedApplierRows.get(proposal);
  authorizedApplierRows.delete(proposal);
  if (!grant) {
    throw AppError.forbidden('Raw proposal application requires exact human or isolated authority');
  }
  strictChangeJsonPreflight(proposal);
  const validation = await validateProposalChange(proposal);
  if (!validation.valid) {
    throw new Error(validation.reason ?? `Proposal ${proposal.id} failed re-validation`);
  }
  if (proposal.kind === 'tool-install') {
    // Tool installation has a separate durable lifecycle: it CAS-claims the
    // human approval before reaching the apply boundary, which is necessary
    // to prevent concurrent approval requests from invoking an installer
    // twice. This generic seam must never silently fall through to no-op.
    throw new Error('tool-install proposals must use the dedicated vetted lifecycle');
  }
  assertConsumedOrgProposalApplicationContext(grant.authority);
  if (JSON.stringify(proposal) !== grant.rowBytes) throw AppError.conflict('Claimed proposal changed during validation');
  const applier = appliers[proposal.kind] ?? defaultApplier;
  const active: ActiveProposalApplication = { ...grant, proposal, active: true };
  return applicationContext.run(active, async () => {
    try { return await applier(proposal); }
    finally { active.active = false; }
  });
}

/**
 * The durable application path: explicit human authority or an admitted copied
 * evaluation database is required; unattended callers have no authority. It deliberately owns no per-kind writes: all mutation still
 * happens in the registered applier or D1's dedicated tool lifecycle.
 */
export type ApprovedProposalApplyOutcome =
  | { kind: 'applied'; proposal: RevisionedAgentOrgProposal }
  | { kind: 'failed'; proposal: RevisionedAgentOrgProposal }
  | { kind: 'enrollment-pending'; proposal: RevisionedAgentOrgProposal }
  | { kind: 'conflict'; reason: string }
  | { kind: 'reconciliation-required'; reason: string; durable: boolean };

/**
 * An experiment may stamp outcome_status while a claimed non-scope applier is
 * running. That write intentionally preserves status='approved' but advances
 * revision, so terminal lifecycle writes must rebase on its fresh CAS token.
 */
async function completeClaimedProposalAtFreshRevisionAsync(
  proposalsRepo: AgentOrgProposalsRepository,
  claimedProposal: RevisionedAgentOrgProposal,
  terminalStatus: 'applied' | 'failed',
  authority: OrgProposalApplicationAuthority | undefined,
  patch?: Partial<AgentOrgProposalInput>,
): Promise<RevisionedAgentOrgProposal | null> {
  let current: RevisionedAgentOrgProposal | null = claimedProposal;
  for (let attempt = 0; attempt < 2 && current?.status === 'approved'; attempt += 1) {
    assertConsumedOrgProposalApplicationContext(authority);
    try {
      const completed = await proposalsRepo.updateStatusAtRevisionAsync(
        current.id,
        current.revision,
        terminalStatus,
        patch,
      );
      assertConsumedOrgProposalApplicationContext(authority);
      if (completed) return completed;
    } catch {
      // An outcome-status write is not a competing lifecycle transition; reload its revision below.
    }
    assertConsumedOrgProposalApplicationContext(authority);
    current = await proposalsRepo.findByIdAsync(claimedProposal.id);
  }
  return null;
}

/**
 * An unresolved target operation must never become retryable merely because
 * outcome evidence advanced its revision while the applier was failing. This
 * mirrors terminalization's rebase loop, but only permits the durable
 * reconciliation-required edge. Failed create-agent retries have no approved
 * claim, so bridge their allowed failed -> applied edge before fencing them.
 */
async function markUnresolvedProposalReconciliationRequiredAtFreshRevisionAsync(
  proposalsRepo: AgentOrgProposalsRepository,
  claimedProposal: RevisionedAgentOrgProposal,
  reason: string,
  authority: OrgProposalApplicationAuthority | undefined,
): Promise<RevisionedAgentOrgProposal | null> {
  let current: RevisionedAgentOrgProposal | null = claimedProposal.status === 'failed'
    ? await proposalsRepo.findByIdAsync(claimedProposal.id)
    : claimedProposal;
  for (let attempt = 0; attempt < 3 && current; attempt += 1) {
    assertConsumedOrgProposalApplicationContext(authority);
    if (current.status === 'reconciliation-required') return current;
    if (current.status === 'failed') {
      try {
        const fenced = await proposalsRepo.updateStatusAtRevisionAsync(
          current.id,
          current.revision,
          'applied',
          { reconciliationReason: `pending reconciliation after indeterminate failed retry: ${reason}` },
        );
        if (fenced) {
          current = fenced;
          continue;
        }
      } catch {
        // A concurrent evidence write may have advanced only the revision; reload below.
      }
      assertConsumedOrgProposalApplicationContext(authority);
      current = await proposalsRepo.findByIdAsync(claimedProposal.id);
      continue;
    }
    if (current.status !== 'approved' && current.status !== 'applied') return null;
    try {
      const marked = await proposalsRepo.markReconciliationRequiredAsync({
        proposalId: current.id,
        expectedStatus: current.status,
        expectedRevision: current.revision,
        reason,
      });
      if (marked) return marked;
    } catch {
      // A concurrent outcome write is not a competing lifecycle transition; reload below.
    }
    assertConsumedOrgProposalApplicationContext(authority);
    current = await proposalsRepo.findByIdAsync(claimedProposal.id);
  }
  return current?.status === 'reconciliation-required' ? current : null;
}

export async function applyApprovedProposalAsync(input: {
  proposal: RevisionedAgentOrgProposal;
  decidedByUserId: number;
  authority?: OrgProposalApplicationAuthority;
  explicitHumanConfirmation?: boolean;
  proposalsRepo?: AgentOrgProposalsRepository;
  finalizePostApply?: typeof import('./post_apply_lifecycle').finalizePostApplyLifecycleAsync;
  measure?: typeof import('./org_proposal_measure').measureProposal;
  /** D4 automation requires D2 enrollment before it can report success. */
  requirePostApplyEnrollment?: boolean;
}): Promise<ApprovedProposalApplyOutcome> {
  const proposalsRepo = input.proposalsRepo ?? new AgentOrgProposalsRepository();
  const requestedProposal = input.proposal;
  assertOrgProposalApplicationAuthority(input.authority, requestedProposal, input.decidedByUserId,
    input.explicitHumanConfirmation === true);
  const proposal = await proposalsRepo.findByIdAsync(requestedProposal.id);
  if (!proposal) return { kind: 'conflict', reason: 'proposal no longer exists' };
  assertOrgProposalApplicationAuthority(input.authority, proposal, input.decidedByUserId,
    input.explicitHumanConfirmation === true);
  carryOrgEvaluationApplyFence(requestedProposal, proposal);

  if (proposal.kind === 'tool-install') {
    const applied = await approveVettedToolInstallProposalAsync(
      requestedProposal.id,
      input.decidedByUserId,
      input.explicitHumanConfirmation === true,
      { proposals: proposalsRepo, authority: input.authority },
    );
    if (applied.status !== 'applied') return { kind: 'failed', proposal: applied };
    const target = reconstructPostApplyTarget(applied);
    try {
      const finalizePostApplyLifecycleAsync = input.finalizePostApply ??
        (await import('./post_apply_lifecycle')).finalizePostApplyLifecycleAsync;
      assertConsumedOrgProposalApplicationContext(input.authority);
      const enrolled = await finalizePostApplyLifecycleAsync(applied, target);
      assertConsumedOrgProposalApplicationContext(input.authority);
      if (enrolled) {
        return { kind: 'applied', proposal: (await proposalsRepo.findByIdAsync(requestedProposal.id)) ?? applied };
      }
      if (input.requirePostApplyEnrollment && target) {
        return { kind: 'enrollment-pending', proposal: applied };
      }
      return { kind: 'applied', proposal: applied };
    } catch {
      assertConsumedOrgProposalApplicationContext(input.authority);
      logger.warn(
        `[org-proposals] post-apply enrollment failed proposal=${requestedProposal.id} outcome=committed-success-preserved`,
      );
      return input.requirePostApplyEnrollment && target
        ? { kind: 'enrollment-pending', proposal: applied }
        : { kind: 'applied', proposal: applied };
    }
  }

  // The controller's row is only a request token. Reload it before validation
  // and claim a proposed non-scope row before its applier can touch a target.
  // Otherwise /revise could retire that row while an already-started approval
  // mutates the target and discovers the conflict only afterwards.
  if (proposal.status !== 'proposed' && proposal.status !== 'failed') {
    return { kind: 'conflict', reason: `proposal is '${proposal.status}', not re-approvable` };
  }
  if (requiresSecurityNote(proposal) && !hasSecurityNote(proposal)) {
    return { kind: 'conflict', reason: `proposal kind '${proposal.kind}' requires a provenance/security note` };
  }
  const validation = await validateProposalChange(proposal);
  if (!validation.valid) return { kind: 'conflict', reason: validation.reason ?? 'proposal failed re-validation' };

  // Scope appliers only prepare a pair; their lifecycle owns a stronger,
  // target-paired claim below. Every non-scope execution, including a failed
  // retry, must win a durable revision claim before its applier can write.
  const afterValidation = await proposalsRepo.findByIdAsync(proposal.id);
  if (!afterValidation) return { kind: 'conflict', reason: 'proposal disappeared during validation' };
  assertOrgProposalApplicationAuthority(input.authority, afterValidation, input.decidedByUserId,
    input.explicitHumanConfirmation === true);
  consumeOrgProposalApplicationAuthority(input.authority, proposal, input.decidedByUserId,
    input.explicitHumanConfirmation === true);
  let claimedBeforeApply: RevisionedAgentOrgProposal | null = null;
  if (!SCOPE_PROPOSAL_KINDS.has(proposal.kind)) {
    try {
      claimedBeforeApply = proposal.status === 'failed'
        ? await proposalsRepo.claimFailedHumanApprovalAtRevisionAsync(proposal.id, proposal.revision, input.decidedByUserId)
        : await proposalsRepo.updateStatusAtRevisionAsync(
          proposal.id, proposal.revision, 'approved', { decidedByUserId: input.decidedByUserId },
        );
    } catch {
      return { kind: 'conflict', reason: 'proposal changed before approval could be claimed' };
    }
    if (!claimedBeforeApply) {
      return { kind: 'conflict', reason: 'proposal changed before approval could be claimed' };
    }
    carryOrgEvaluationApplyFence(proposal, claimedBeforeApply);
  }

  const proposalToApply = claimedBeforeApply ?? proposal;
  assertConsumedOrgProposalApplicationContext(input.authority);
  // Capture unknown raw columns too; a passive outcome update is the only
  // permitted revision rebase for a later committed-projection hold.
  const projectionReceiptDb = claimedBeforeApply && env.dbClient === 'sqlite' ? getDb() : null;
  const projectionReceiptBase = projectionReceiptDb?.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposalToApply.id) as Record<string, unknown> | undefined;
  authorizedApplierRows.set(proposalToApply, { authority: input.authority!, rowBytes: JSON.stringify(proposalToApply) });
  let applyResult: ProposalApplyResult;
  try {
    applyResult = await applyProposal(proposalToApply, {
      explicitHumanConfirmation: input.explicitHumanConfirmation === true,
    });
  } catch (error) {
    try { assertConsumedOrgProposalApplicationContext(input.authority); }
    catch (contextError) {
      throw new AggregateError([error, contextError], 'Proposal application context retired; retain the durable claim for reconciliation');
    }
    const unresolvedFailedCreateAgentRetry =
      proposalToApply.kind === 'create-agent' && proposalToApply.status === 'failed';
    if ((claimedBeforeApply || unresolvedFailedCreateAgentRetry) &&
        error instanceof AppError && error.code === 'RECONCILIATION_REQUIRED') {
      const unresolvedProposal = claimedBeforeApply ?? proposalToApply;
      try {
        const reconciled = await markUnresolvedProposalReconciliationRequiredAtFreshRevisionAsync(
          proposalsRepo,
          unresolvedProposal,
          error.message,
          input.authority,
        );
        if (!reconciled) {
          logger.warn(`[org-proposals] could not durably mark unresolved proposal=${unresolvedProposal.id}`);
        }
      } catch (recoveryError) {
        logger.warn(
          `[org-proposals] failed to durably mark unresolved proposal=${unresolvedProposal.id}: ${String(recoveryError)}`,
        );
      }
      throw error;
    }
    if (claimedBeforeApply) {
      try {
        const released = await completeClaimedProposalAtFreshRevisionAsync(
          proposalsRepo,
          claimedBeforeApply,
          'failed',
          input.authority,
        );
        if (!released) {
          logger.warn(
            `[org-proposals] could not release pre-apply claim proposal=${claimedBeforeApply.id} after a concurrent revision`,
          );
        }
      } catch (recoveryError) {
        logger.warn(
          `[org-proposals] failed to release pre-apply claim proposal=${claimedBeforeApply.id}: ${String(recoveryError)}`,
        );
      }
    }
    throw error;
  }
  assertConsumedOrgProposalApplicationContext(input.authority);
  const exactChangeJson = applyResult.changeJson ?? proposalToApply.changeJson;
  if (applyResult.targetProjectionHold) {
    // A target was committed but its served profile was not settled. Persist
    // restore material together with the non-retryable hold before any D2
    // enrollment or measurement can advertise successful application.
    let durable = false;
    if (claimedBeforeApply && applyResult.beforeSnapshotJson && projectionReceiptDb && projectionReceiptBase) {
      const db = projectionReceiptDb;
      const stableRaw = (row: Record<string, unknown>) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));
      const decisionRaw = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row)
        .filter(([key]) => !['revision', 'updated_at', 'outcome_status'].includes(key)));
      try {
        durable = db.transaction(() => {
          assertConsumedOrgProposalApplicationContext(input.authority);
          if (env.dbClient !== 'sqlite' || getDb() !== db) throw new Error('Projection receipt database retired');
          const current = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposalToApply.id) as Record<string, unknown> | undefined;
          if (!current || current.status !== 'approved' || !Number.isSafeInteger(current.revision) ||
              Number(current.revision) < Number(projectionReceiptBase.revision) ||
              stableRaw(decisionRaw(current)) !== stableRaw(decisionRaw(projectionReceiptBase))) return false;
          const updatedAt = new Date().toISOString();
          const expected = { ...current, status: 'reconciliation-required', decided_by_user_id: input.decidedByUserId,
            before_snapshot_json: applyResult.beforeSnapshotJson, change_json: exactChangeJson,
            reconciliation_reason: applyResult.targetProjectionHold, revision: Number(current.revision) + 1, updated_at: updatedAt };
          const changed = db.prepare("UPDATE agent_org_proposals SET status='reconciliation-required', decided_by_user_id=?, before_snapshot_json=?, change_json=?, reconciliation_reason=?, revision=revision+1, updated_at=? WHERE id=? AND status='approved' AND revision=?")
            .run(input.decidedByUserId, applyResult.beforeSnapshotJson, exactChangeJson, applyResult.targetProjectionHold, updatedAt, proposalToApply.id, current.revision);
          assertConsumedOrgProposalApplicationContext(input.authority);
          const post = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposalToApply.id) as Record<string, unknown> | undefined;
          if (env.dbClient !== 'sqlite' || getDb() !== db || changed.changes !== 1 || !post || stableRaw(post) !== stableRaw(expected))
            throw new Error('Projection receipt postimage changed');
          return true;
        }).immediate();
      } catch {
        assertConsumedOrgProposalApplicationContext(input.authority);
      }
    }
    assertConsumedOrgProposalApplicationContext(input.authority);
    return { kind: 'reconciliation-required', reason: applyResult.targetProjectionHold, durable };
  }
  if (applyResult.scopePair) {
    if (!exactChangeJson || !applyResult.beforeSnapshotJson) {
      return { kind: 'conflict', reason: 'scope lifecycle requires exact change and snapshot material' };
    }
    assertConsumedOrgProposalApplicationContext(input.authority);
    const outcome = await applyApprovedScopeProposal({
      proposal: proposalToApply,
      authority: input.authority,
      decidedByUserId: input.decidedByUserId,
      changeJson: exactChangeJson,
      beforeSnapshotJson: applyResult.beforeSnapshotJson,
      pair: applyResult.scopePair,
      deps: { proposalsRepo },
    });
    if (outcome.kind === 'conflict' || outcome.kind === 'reconciliation-required') return outcome;
    try {
      const finalizePostApplyLifecycleAsync = input.finalizePostApply ??
        (await import('./post_apply_lifecycle')).finalizePostApplyLifecycleAsync;
      assertConsumedOrgProposalApplicationContext(input.authority);
      const enrolled = await finalizePostApplyLifecycleAsync(outcome.proposal, applyResult.postApplyTarget);
      assertConsumedOrgProposalApplicationContext(input.authority);
      if (!enrolled) {
        if (input.requirePostApplyEnrollment && applyResult.postApplyTarget) {
          return { kind: 'enrollment-pending', proposal: outcome.proposal };
        }
        const measureProposal = input.measure ?? (await import('./org_proposal_measure')).measureProposal;
        assertConsumedOrgProposalApplicationContext(input.authority);
        void measureProposal(outcome.proposal).catch(() => undefined);
      }
      return { kind: 'applied', proposal: outcome.proposal };
    } catch {
      assertConsumedOrgProposalApplicationContext(input.authority);
      logger.warn(
        `[org-proposals] post-apply enrollment failed proposal=${proposalToApply.id} outcome=committed-success-preserved`,
      );
      return { kind: 'enrollment-pending', proposal: outcome.proposal };
    }
  }

  let applied: RevisionedAgentOrgProposal | null = null;
  if (['refine-skill', 'workflow-prompt-fix', 'consolidate-skill', 'refine-recipe'].includes(proposalToApply.kind)) try {
    const { consumeCommittedOrgProposalBodyResult } = await import('./org_proposal_body_writer');
    assertConsumedOrgProposalApplicationContext(input.authority);
    applied = consumeCommittedOrgProposalBodyResult(applyResult, proposalToApply);
    if (!applied) {
      const { consumeCommittedOrdinarySkillCreateResult } = await import('./org_proposal_missing_skill_writer');
      assertConsumedOrgProposalApplicationContext(input.authority);
      applied = consumeCommittedOrdinarySkillCreateResult(applyResult, proposalToApply);
    }
  } catch {
    return { kind: 'reconciliation-required', reason: 'Committed body receipt changed before observation; inspect the saved receipt and current target', durable: false };
  }
  if (!applied) try {
    applied = claimedBeforeApply
      ? await completeClaimedProposalAtFreshRevisionAsync(
        proposalsRepo,
        claimedBeforeApply,
        'applied',
        input.authority,
        {
          decidedByUserId: input.decidedByUserId,
          beforeSnapshotJson: applyResult.beforeSnapshotJson ?? null,
          changeJson: exactChangeJson,
        },
      )
      : await proposalsRepo.claimAppliedWithSnapshotAsync(
        proposalToApply.id,
        input.decidedByUserId,
        applyResult.beforeSnapshotJson ?? null,
        exactChangeJson,
      );
  } catch {
    assertConsumedOrgProposalApplicationContext(input.authority);
    return { kind: 'conflict', reason: 'proposal changed while completing approval' };
  }
  if (!applied) return { kind: 'conflict', reason: 'proposal was already claimed by another approval' };

  if (applyResult.confirmGeneratedSkillCatalog) {
    // The pending receipt is already durable. This callback only confirms the
    // committed postimage; failure must never repeat or compensate its target write.
    applied = await applyResult.confirmGeneratedSkillCatalog(applied,
      () => assertConsumedOrgProposalApplicationContext(input.authority));
    assertConsumedOrgProposalApplicationContext(input.authority);
  }

  try {
    const finalizePostApplyLifecycleAsync = input.finalizePostApply ??
      (await import('./post_apply_lifecycle')).finalizePostApplyLifecycleAsync;
    assertConsumedOrgProposalApplicationContext(input.authority);
    const enrolled = await finalizePostApplyLifecycleAsync(applied, applyResult.postApplyTarget);
    assertConsumedOrgProposalApplicationContext(input.authority);
    if (enrolled) {
      return { kind: 'applied', proposal: (await proposalsRepo.findByIdAsync(proposalToApply.id)) ?? applied };
    }
    if (input.requirePostApplyEnrollment && applyResult.postApplyTarget) {
      return { kind: 'enrollment-pending', proposal: applied };
    }
  } catch {
    assertConsumedOrgProposalApplicationContext(input.authority);
    logger.warn(
      `[org-proposals] post-apply enrollment failed proposal=${proposalToApply.id} outcome=committed-success-preserved`,
    );
    return { kind: 'enrollment-pending', proposal: (await proposalsRepo.findByIdAsync(proposalToApply.id)) ?? applied };
  }

  if (!applyResult.measurable) return { kind: 'applied', proposal: applied };
  assertConsumedOrgProposalApplicationContext(input.authority);
  const measuring = await proposalsRepo.updateStatusAsync(proposalToApply.id, 'measuring');
  if (measuring) {
    const measureProposal = input.measure ?? (await import('./org_proposal_measure')).measureProposal;
    assertConsumedOrgProposalApplicationContext(input.authority);
    void measureProposal(measuring).catch(() => undefined);
  }
  return { kind: 'applied', proposal: measuring ?? applied };
}
