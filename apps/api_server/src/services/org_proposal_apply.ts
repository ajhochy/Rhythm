/**
 * org_proposal_apply.ts — #821 (org-optimizer-05)
 *
 * The low-risk AUTO-APPLY step of the org self-optimizer. Takes a
 * `agent_org_proposals` row already classified `risk='low'` by
 * `classifyProposalRisk` (#820), captures `before_snapshot_json` (the exact
 * prior value of whatever it is about to change), applies the change, and
 * transitions the row `proposed -> applied -> measuring` (the state machine
 * in `agent_org_proposals_repository.ts` permits `proposed -> applied`
 * directly — the auto-apply lane per the maintainer's full-autonomy-with-
 * rollback policy, docs/ai/decisions/2026-07-02-autonomy-and-vault-intent.md).
 *
 * `applyProposal` re-checks `classifyProposalRisk` itself rather than
 * trusting the row's stored `risk` column or the caller — this is the load-
 * bearing guard that keeps the auto path low-risk-only even if a caller bug
 * or a future queue regression tries to push a high-risk proposal through.
 *
 * `revertProposal` (used by #821's measure step, `org_proposal_measure.ts`,
 * on a non-improving change) restores non-scope snapshots and uses versioned
 * CAS + entry-level inverses for scope deltas before setting `status='reverted'`. The reverted row is NOT
 * deleted — it remains in the table so `existsByDedupKeyAsync` continues to
 * report the dedup_key as seen, preventing an apply/revert flip-flop loop
 * where the same change gets re-proposed every optimizer run.
 *
 * Direct scope-shaped payloads (`allowedMcpsJson` / `allowedSkillsJson`) are
 * refused defensively by the unattended entry point, independent of risk
 * classification. `refine-skill` / `consolidate-skill` /
 * `refine-recipe` proposals are also accepted here (their `changeJson` is
 * carried through to `measuring` unmodified — the LLM-scored measure step is
 * what determines keep/revert for those kinds; per the skill loop precedent
 * `skill_apply.ts` these kinds are typically applied by the skill loop
 * itself before this function is invoked, so this function's SNAPSHOT for
 * them is a "prior body" record already present on the change payload
 * rather than a live-system read).
 *
 * Operational envelope (mirrors skill_apply.ts):
 *   • NEVER throws — the caller (the optimizer loop) is fire-and-forget.
 *   • On any unexpected error (malformed changeJson, missing target, etc.),
 *     resolve to `{ status: 'skipped' }` rather than throwing or leaving the
 *     row in an inconsistent state.
 */

import { logger } from '../utils/logger';
import { classifyProposalRisk } from './org_risk_classifier';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import {
  AgentConfigsRepository,
  type AgentConfig,
  type AgentConfigInput,
  type RevisionedAgentConfig,
} from '../repositories/agent_configs_repository';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import {
  AgentScheduledTasksRepository,
  type AgentScheduledTask,
  type AgentScheduledTaskUpdatePatch,
} from '../repositories/agent_scheduled_tasks_repository';
import {
  isProjectionSettled,
  projectAgentProfileAfterWrite,
  projectLatestAgentProfile,
  type ProjectionCause,
} from './agent_profile_projection_service';
import { classifyAmbiguousScopePair } from './scope_pair_classification';
import {
  writeManagedSkill,
  deleteManagedSkill,
  restoreManagedSkillBytes,
} from './rhythm_managed_skills';
import { CONFIG_PATCH_FIELDS, SCOPE_PATCH_FIELDS, TASK_PATCH_FIELDS } from './org_diagnosis_types';
import {
  isConsolidationPairingChange,
  draftConsolidationPayload,
  type DraftedConsolidationPayload,
} from './skill_consolidation_drafter';
import type { AgentOrgProposal } from '../models/agent_org_proposal';
import {
  createScopeDeltaV2Snapshot as createStrictScopeDeltaV2Snapshot,
  createScopeStateV2Snapshot as createStrictScopeStateV2Snapshot,
  containsScopeBearingPayload,
  isReservedScopeIdentifier as isStrictReservedScopeIdentifier,
  isScopeSnapshotVersion,
  verifyScopeSnapshotForRevert,
  type ScopeDeltaV2RemovedEntry as StrictScopeDeltaV2RemovedEntry,
  type ScopeDeltaV2Snapshot as StrictScopeDeltaV2Snapshot,
  type ScopeStateV2Snapshot as StrictScopeStateV2Snapshot,
  type ScopeStateKind,
  type ScopeRemovalKind,
} from './scope_mutation_contract';
import { parseStrictJson } from './strict_json';
import { extractValidatedConfigPatch } from './org_proposal_apply_service';
import { revertOrgEvaluationBodyAsync } from './org_evaluation_body_appliers';
import { computeNextRun } from './schedule_next_run';

export type ApplyOutcome = 'applied-ok' | 'refused-high-risk' | 'skipped';

export interface ApplyResult {
  status: ApplyOutcome;
  reason?: string;
}

/** Shape of the `changeJson` payload for an `agent_configs` scope mutation. */
interface AgentConfigScopeChange {
  agentConfigId: string;
  field: 'allowedMcpsJson' | 'allowedSkillsJson';
  /** Names to remove from the current allowlist (prune-scope / tighten-scope). */
  remove?: string[];
  /** Names to add to the current allowlist (broaden-scope — never reaches here; HIGH). */
  add?: string[];
}

type ScopeFieldName = AgentConfigScopeChange['field'];
export type ScopeStateFieldName =
  | ScopeFieldName
  | 'corePermissionsJson';

/** Reject JavaScript prototype-pollution identifiers at every scope boundary. */
export function isReservedScopeIdentifier(name: unknown): name is string {
  return isStrictReservedScopeIdentifier(name);
}

export type ScopeDeltaV2RemovedEntry = StrictScopeDeltaV2RemovedEntry;

/** Versioned, entry-level scope rollback record. */
export type ScopeDeltaV2Snapshot = StrictScopeDeltaV2Snapshot;

/** Exact-state rollback record for mixed, additive, and core scope mutations. */
export type ScopeStateV2Snapshot = StrictScopeStateV2Snapshot;

/**
 * Broad direct-shape recognition retained only for unattended refusal and
 * legacy revert detection. It must never authorize a scope mutation.
 */
function isDirectAgentConfigScopePayload(v: unknown): v is AgentConfigScopeChange {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.agentConfigId === 'string' &&
    (c.field === 'allowedMcpsJson' || c.field === 'allowedSkillsJson')
  );
}

// ── Shared agent_config field mechanics (#971 refine-config + legacy recognition) ──
//
// refine-config still uses the generic scalar snapshot below. Human scope
// mutations use scope-delta-v2 or scope-state-v2; generic scope snapshots are
// recognized only so revertProposal can refuse them fail-closed.

/** Union of every agent_configs field the two patch shapes can target. */
export type ConfigFieldName =
  | (typeof CONFIG_PATCH_FIELDS)[number]
  | (typeof SCOPE_PATCH_FIELDS)[number];

/** The before_snapshot_json shape refine-config AND refine-scope both write. */
export interface ConfigFieldSnapshot {
  agentConfigId: string;
  field: ConfigFieldName;
  /** Prior value in the same representation {@link readAgentConfigField} yields. */
  priorValue: string | null;
  /**
   * The value the apply/repair write actually landed, in the same
   * representation. Optional for backward compatibility with snapshots
   * written before this field existed (which restore unconditionally, with
   * no CAS — see the revert branch below). When present, revert only
   * restores `priorValue` if the LIVE field still equals this exact value —
   * a concurrent edit (human or another automation) is detected and refused
   * rather than silently overwritten.
   */
  expectedAppliedValue?: string | null;
}

const CONFIG_FIELD_NAMES = new Set<string>([...CONFIG_PATCH_FIELDS, ...SCOPE_PATCH_FIELDS]);

export function isConfigFieldName(v: unknown): v is ConfigFieldName {
  return typeof v === 'string' && CONFIG_FIELD_NAMES.has(v);
}

export function isConfigFieldSnapshot(v: unknown): v is ConfigFieldSnapshot {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  if (
    !(
      typeof c.agentConfigId === 'string' &&
      isConfigFieldName(c.field) &&
      'priorValue' in c &&
      (typeof c.priorValue === 'string' || c.priorValue === null)
    )
  ) {
    return false;
  }
  if ('expectedAppliedValue' in c) {
    return typeof c.expectedAppliedValue === 'string' || c.expectedAppliedValue === null;
  }
  return true;
}

/**
 * Fields whose {@link ConfigFieldSnapshot} is a whole-field snapshot with no
 * exact post-apply value — restoring by field alone can't distinguish a safe
 * rollback from clobbering a LATER operator edit to that same field, so a
 * whole-field revert of any of these must always fail closed (see the
 * `revertProposal` refusal branch below). #1434: shared with D2.4's
 * `auto_revert_service.ts` so the human `/revert` path and the unattended
 * auto-revert path can never drift apart on which fields this applies to.
 */
export const UNSAFE_WHOLE_FIELD_SCOPE_FIELDS = ['allowedMcpsJson', 'allowedSkillsJson', 'corePermissionsJson'] as const;

/**
 * Read one logical field off a live agent_configs row in the representation
 * the snapshot/restore round-trip uses. `model` has no single column — it is
 * the `modelProvider`/`modelId` pair the REST config path renders as
 * `provider/model`; the scope/list fields are their raw JSON strings.
 */
export function readAgentConfigField(config: AgentConfig, field: ConfigFieldName): string | null {
  switch (field) {
    case 'model':
      return config.modelProvider && config.modelId
        ? `${config.modelProvider}/${config.modelId}`
        : (config.modelId ?? null);
    case 'allowedMcpsJson':
      return config.allowedMcpsJson ?? null;
    case 'allowedSkillsJson':
      return config.allowedSkillsJson ?? null;
    case 'corePermissionsJson':
      return config.corePermissionsJson ?? null;
    case 'allowedDelegatesJson':
      return config.allowedDelegatesJson ?? null;
    case 'system_prompt':
      return config.systemPrompt ?? null;
  }
}

/**
 * Build the AgentConfigsRepository.update() patch that sets `field` to `value`.
 * For `model`, a `provider/model` string is split on the FIRST slash into the
 * two columns; a slash-less value is stored as `modelId` with a null provider.
 * ponytail: first-slash split — model ids with embedded slashes (e.g.
 * "openrouter/anthropic/claude") keep only the first segment as provider;
 * upgrade to a provider allowlist if such ids appear in real patches.
 */
export function agentConfigFieldPatch(
  field: ConfigFieldName,
  value: string | null,
): Partial<AgentConfigInput> {
  switch (field) {
    case 'model': {
      if (value == null || value.trim() === '') return { modelProvider: null, modelId: null };
      const slash = value.indexOf('/');
      return slash > 0
        ? { modelProvider: value.slice(0, slash), modelId: value.slice(slash + 1) }
        : { modelProvider: null, modelId: value };
    }
    case 'allowedMcpsJson':
      return { allowedMcpsJson: value };
    case 'allowedSkillsJson':
      return { allowedSkillsJson: value };
    case 'corePermissionsJson':
      return { corePermissionsJson: value };
    case 'allowedDelegatesJson':
      return { allowedDelegatesJson: value };
    case 'system_prompt':
      return { systemPrompt: value };
  }
}

/** Map an `agentConfigFieldPatch()` result's camelCase keys to their real DB columns. */
const AGENT_CONFIG_INPUT_COLUMN_BY_KEY: Record<string, string> = {
  modelProvider: 'model_provider',
  modelId: 'model_id',
  allowedMcpsJson: 'allowed_mcps_json',
  allowedSkillsJson: 'allowed_skills_json',
  corePermissionsJson: 'core_permissions_json',
  allowedDelegatesJson: 'allowed_delegates_json',
  systemPrompt: 'system_prompt',
};

/** Re-key an `agentConfigFieldPatch()` result to the exact columns it touches. */
function configFieldColumns(field: ConfigFieldName, value: string | null): Record<string, string | null> {
  const patch = agentConfigFieldPatch(field, value);
  const columns: Record<string, string | null> = {};
  for (const [key, v] of Object.entries(patch)) {
    columns[AGENT_CONFIG_INPUT_COLUMN_BY_KEY[key]] = v as string | null;
  }
  return columns;
}

/**
 * Compare-and-set one {@link ConfigFieldName} scalar at an explicit expected
 * prior value + revision, reusing {@link AgentConfigsRepository.compareAndSetColumnsAtRevision}
 * (the same generic CAS primitive, never raw SQL). The repair write
 * (auto_repair_service.ts) and the config-field revert restore below both
 * route through this, so a concurrent edit (human or another automation)
 * during either window is detected and refused, never silently overwritten.
 * `model` alone spans two columns (model_provider/model_id); both are
 * derived from the SAME representation {@link readAgentConfigField} /
 * {@link agentConfigFieldPatch} already use, so there is no separate
 * model-splitting logic to keep in sync.
 */
export function compareAndSetConfigField(
  configsRepo: AgentConfigsRepository,
  id: string,
  field: ConfigFieldName,
  expectedPriorValue: string | null,
  expectedRevision: number,
  nextValue: string | null,
): RevisionedAgentConfig | null {
  return configsRepo.compareAndSetColumnsAtRevision(
    id,
    configFieldColumns(field, nextValue),
    configFieldColumns(field, expectedPriorValue),
    expectedRevision,
  );
}

export type ConfigFieldLandOutcome =
  /** The field now equals `targetValue` (written this call, or already landed by a prior crashed call) AND the live profile file is confirmed consistent with it (or correctly absent). */
  | { status: 'landed'; config: RevisionedAgentConfig }
  /** The live field matched neither `expectedCurrentValue` nor `targetValue`, or the target row vanished — a real concurrent edit; nothing was mutated. */
  | { status: 'conflict' }
  /** The field value is correct (written this call, or already landed), but {@link isProjectionSettled} is false for the resulting projection — the served opencode file does not (yet) match. */
  | { status: 'projection-not-settled'; config: RevisionedAgentConfig };

/**
 * Idempotent, crash-safe "make this agent_configs field equal `targetValue`,
 * and don't report it settled until the live opencode profile file is
 * consistent with that too" — the one primitive D2.3's repair-attempt landing
 * and D2.4/#857's config-field revert restore both need, so they can never
 * drift on either half of "did this actually take effect."
 *
 * Safe to call again after ANY outcome: if the field already equals
 * `targetValue` (a resumed call after a crash, or after a prior call's
 * projection failed post-write), the CAS write is skipped entirely — only
 * projection is retried — so a resumed caller never mutates (or re-CASes)
 * twice for the same logical transition.
 */
export function landConfigFieldWithProjection(
  configsRepo: AgentConfigsRepository,
  id: string,
  field: ConfigFieldName,
  expectedCurrentValue: string | null,
  targetValue: string | null,
  cause: ProjectionCause,
): ConfigFieldLandOutcome {
  const live = configsRepo.getById(id);
  if (!live) return { status: 'conflict' };
  const liveValue = readAgentConfigField(live, field);
  let landed: RevisionedAgentConfig;
  if (liveValue === targetValue) {
    // Already the target value — never re-write (and never re-CAS) an
    // already-landed transition; only projection needs retrying.
    landed = live;
  } else {
    const cas = compareAndSetConfigField(configsRepo, id, field, expectedCurrentValue, live.revision, targetValue);
    if (!cas) return { status: 'conflict' };
    landed = cas;
  }
  const projection = projectAgentProfileAfterWrite(landed, cause);
  if (!isProjectionSettled(projection)) {
    return { status: 'projection-not-settled', config: landed };
  }
  return { status: 'landed', config: landed };
}

/**
 * Set-arithmetic on a JSON string[] allowlist: start from `priorJson`, drop
 * every name in `remove`, append every name in `add` not already present
 * (order-stable). Returns a JSON array string used by human-gated scope
 * appliers and V2 snapshot/revert mechanics.
 */
export function computeScopeList(
  priorJson: string | null,
  patch: { add?: string[]; remove?: string[] },
): string {
  // A profile may store `allowed_mcps_json` as a TOOLS-MAP
  // ({"gitnexus":null,"rhythm":["rhythm_ping",...]}) instead of a server-name
  // array. `safeParseStringArray` yields [] for that shape, so the array path
  // below would REPLACE the whole map with `["<added name>"]` — silently
  // destroying every other server grant and all per-tool narrowing on the
  // profile. Set arithmetic on the map's own keys keeps the shape (and the
  // sibling grants) intact; an added server gets [] = all its tools, the same
  // meaning the array shape carries.
  const priorMap = parseScopeMap(priorJson);
  if (priorMap) {
    const next = Object.create(null) as Record<string, unknown>;
    for (const [name, value] of Object.entries(priorMap)) {
      Object.defineProperty(next, name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    for (const name of patch.remove ?? []) delete next[name];
    for (const name of patch.add ?? []) if (!(name in next)) next[name] = [];
    return JSON.stringify(next);
  }

  const current = priorJson ? safeParseStringArray(priorJson) : [];
  const removeSet = new Set(patch.remove ?? []);
  const next = current.filter((name) => !removeSet.has(name));
  for (const name of patch.add ?? []) {
    if (!next.includes(name)) next.push(name);
  }
  return JSON.stringify(next);
}

export function createScopeStateV2Snapshot(
  agentConfigId: string,
  field: ScopeStateFieldName,
  priorValue: string | null,
  expectedAppliedValue: string,
  exactChangeJson: string,
  proposalKind: ScopeStateKind,
): ScopeStateV2Snapshot {
  return createStrictScopeStateV2Snapshot(
    agentConfigId,
    field,
    priorValue,
    expectedAppliedValue,
    exactChangeJson,
    proposalKind,
  );
}

/**
 * Build the V2 delta before a scope mutation. It records only entries the
 * mutation actually removes plus the exact post-apply value used for CAS.
 */
export function createScopeDeltaV2Snapshot(
  agentConfigId: string,
  field: ScopeFieldName,
  priorValue: string | null,
  remove: string[],
  proposalKind: ScopeRemovalKind,
  exactChangeJson: string,
): ScopeDeltaV2Snapshot {
  return createStrictScopeDeltaV2Snapshot(
    agentConfigId,
    field,
    priorValue,
    remove,
    proposalKind,
    exactChangeJson,
  );
}

// ── Shared skill-body revert snapshot (#971 workflow-prompt-fix / #976 refine-skill) ──

/** The before_snapshot_json shape workflow-prompt-fix AND refine-skill write. */
export interface SkillBodyRevertSnapshot {
  skillId: string;
  /** Semantic source body used by the body-measure path. */
  priorBody: string | null;
  /** Exact pre-apply DB value, kept separate from the file source of truth. */
  priorDbBody?: string | null;
  priorStatus: string;
  /** Absent on legacy snapshots created before #1082. */
  managedFileWasPresent?: boolean;
  /** Base64 of the complete pre-apply SKILL.md, including frontmatter/whitespace. */
  managedFileBytesBase64?: string | null;
}

export function isSkillBodyRevertSnapshot(v: unknown): v is SkillBodyRevertSnapshot {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  const legacyFieldsValid =
    typeof c.skillId === 'string' &&
    ('priorBody' in c) &&
    (typeof c.priorBody === 'string' || c.priorBody === null) &&
    typeof c.priorStatus === 'string';
  if (!legacyFieldsValid) return false;

  if ('priorDbBody' in c && typeof c.priorDbBody !== 'string' && c.priorDbBody !== null) {
    return false;
  }
  if (!('managedFileWasPresent' in c)) return true;
  if (typeof c.managedFileWasPresent !== 'boolean') return false;
  return c.managedFileWasPresent
    ? typeof c.managedFileBytesBase64 === 'string'
    : c.managedFileBytesBase64 === null;
}

// ── Shared agent_scheduled_tasks field mechanics (#981 refine-task) ──────────
//
// The refine-task applier (a TaskPatch scalar swap on one agent_scheduled_tasks
// row) lives in org_proposal_appliers_wiring.ts (the approve lane), but its
// SNAPSHOT + RESTORE mechanics live here so revertProposal and the applier
// share one definition of "read a task field" / "write a task field" and can
// never drift — the exact mirror of refine-config's ConfigFieldSnapshot above.

/** The before_snapshot_json shape refine-task writes. */
export interface ScheduledTaskFieldSnapshot {
  scheduledTaskId: string;
  field: (typeof TASK_PATCH_FIELDS)[number];
  /** Prior value in the same representation {@link readScheduledTaskField} yields. */
  priorValue: string | null;
  /** Value written by the approved applier; required to avoid clobbering a later operator edit on revert. */
  expectedAppliedValue?: string | null;
}

const TASK_FIELD_NAMES = new Set<string>([...TASK_PATCH_FIELDS]);

export function isScheduledTaskFieldSnapshot(v: unknown): v is ScheduledTaskFieldSnapshot {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.scheduledTaskId === 'string' &&
    typeof c.field === 'string' &&
    TASK_FIELD_NAMES.has(c.field) &&
    'priorValue' in c &&
    (typeof c.priorValue === 'string' || c.priorValue === null) &&
    (!('expectedAppliedValue' in c) || typeof c.expectedAppliedValue === 'string' || c.expectedAppliedValue === null)
  );
}

/** Read one editable field off a live agent_scheduled_tasks row (string repr). */
export function readScheduledTaskField(
  task: AgentScheduledTask,
  field: (typeof TASK_PATCH_FIELDS)[number],
): string | null {
  switch (field) {
    case 'prompt':
      return task.prompt ?? null;
    case 'description':
      return task.description ?? null;
    case 'cronExpression':
      return task.cronExpression ?? null;
    case 'scheduledTime':
      return task.scheduledTime ?? null;
    case 'agentConfigId':
      return task.agentConfigId ?? null;
  }
}

/** The update-patch type AgentScheduledTasksRepository.updateAsync accepts. */
export type ScheduledTaskUpdatePatch = AgentScheduledTaskUpdatePatch;

/**
 * Build the AgentScheduledTasksRepository.updateAsync() patch that sets `field`
 * to `value`. The TaskPatch field names are exactly the repo's update-input
 * keys, so this is a direct 1:1 assignment (no split logic like `model`). The
 * cast admits a `null` prior value (revert of a task whose field was null);
 * updateAsync coerces it back to a SQL NULL bind.
 */
export function scheduledTaskFieldPatch(
  field: (typeof TASK_PATCH_FIELDS)[number],
  value: string | null,
): ScheduledTaskUpdatePatch {
  return { [field]: value } as ScheduledTaskUpdatePatch;
}

/** Restore a task timing field and its derived next-run value in one write. */
function scheduledTaskTimingRevertPatch(
  task: AgentScheduledTask,
  snapshot: ScheduledTaskFieldSnapshot,
): ScheduledTaskUpdatePatch {
  const patch = scheduledTaskFieldPatch(snapshot.field, snapshot.priorValue);
  if (snapshot.field !== 'cronExpression' && snapshot.field !== 'scheduledTime') return patch;

  return {
    ...patch,
    nextRunAt: computeNextRun({
      scheduleType: task.scheduleType,
      scheduledTime: snapshot.field === 'scheduledTime' ? snapshot.priorValue : task.scheduledTime,
      scheduledDay: task.scheduledDay,
      cronExpression: snapshot.field === 'cronExpression' ? snapshot.priorValue : task.cronExpression,
      runAt: task.runAt,
      timezone: task.timezone,
    }),
  } as ScheduledTaskUpdatePatch;
}

async function recomputeScheduledTaskNextRunAfterConflict(
  tasksRepo: AgentScheduledTasksRepository,
  taskId: string,
): Promise<void> {
  const current = await tasksRepo.findByIdAsync(taskId);
  if (!current) return;
  await tasksRepo.updateIfScheduleUnchangedAsync(taskId, current, {
    nextRunAt: computeNextRun({
      scheduleType: current.scheduleType,
      scheduledTime: current.scheduledTime,
      scheduledDay: current.scheduledDay,
      cronExpression: current.cronExpression,
      runAt: current.runAt,
      timezone: current.timezone,
    }),
  });
}

export interface ApplyDeps {
  /** Injectable proposals repo (defaults to a fresh AgentOrgProposalsRepository). */
  proposalsRepo?: AgentOrgProposalsRepository;
  /** Injectable configs repo (defaults to a fresh AgentConfigsRepository). */
  configsRepo?: AgentConfigsRepository;
  /** Injectable skills repo — used by consolidate-skill apply/revert (#852). */
  skillsRepo?: AgentSkillsRepository;
  /** Injectable scheduled-tasks repo — used by refine-task revert (#981). */
  tasksRepo?: AgentScheduledTasksRepository;
}

/**
 * Apply a low-risk proposal: snapshot -> mutate -> status='measuring'.
 * NEVER throws. Re-validates risk via {@link classifyProposalRisk} — refuses
 * (and makes NO changes) if the proposal is high-risk by that predicate,
 * regardless of what `proposal.risk` says.
 */
export async function applyProposal(
  proposal: AgentOrgProposal,
  deps: ApplyDeps = {},
): Promise<ApplyResult> {
  try {
    // D1.4: executable adoption is never eligible for the unattended
    // optimizer lane. Its only authorizing path is the central durable
    // sandbox-safety policy in org_proposal_apply_service.ts.
    if (proposal.kind === 'tool-install') {
      logger.info(
        `[org-proposal-apply] refused tool-install '${proposal.id}' — sandbox safety approval required`,
      );
      return { status: 'refused-high-risk' };
    }
    const risk = classifyProposalRisk({
      kind: proposal.kind,
      changeJson: proposal.changeJson,
      external: proposal.external,
    });
    if (risk === 'high') {
      logger.info(
        `[org-proposal-apply] refused '${proposal.id}' (kind=${proposal.kind}) — classified high-risk`,
      );
      return { status: 'refused-high-risk' };
    }

    const proposalsRepo = deps.proposalsRepo ?? new AgentOrgProposalsRepository();
    let change: unknown;
    try {
      change = proposal.changeJson ? parseStrictJson(proposal.changeJson, 'proposal change_json') : null;
    } catch (err) {
      logger.warn(
        `[org-proposal-apply] malformed changeJson for '${proposal.id}' (non-fatal): ${String(err)}`,
      );
      return { status: 'skipped', reason: 'malformed-change-json' };
    }

    if (containsScopeBearingPayload(change)) {
      logger.info(
        `[org-proposal-apply] refused direct scope payload for '${proposal.id}' — human approval required`,
      );
      return { status: 'refused-high-risk' };
    }

    // #852 — consolidate-skill: scope_hygiene_generator.ts only ever emits
    // the pairing shape ({skillIdA, skillIdB, titleA, titleB, similarity}),
    // never a pre-drafted body. Draft it HERE, at apply time, so the
    // resulting change_json is already a BodyRefinementChange by the time
    // the proposal reaches 'measuring' (see skill_consolidation_drafter.ts
    // module doc for why apply-time is the right place: it is the one point
    // both the auto lane and a future human-approved lane pass through).
    if (proposal.kind === 'consolidate-skill' && isConsolidationPairingChange(change)) {
      return await applyConsolidateSkillChange(proposal, change, {
        proposalsRepo,
        skillsRepo: deps.skillsRepo,
      });
    }

    // Non-scope kinds (refine-skill/refine-recipe; consolidate-skill already
    // pre-drafted above): the
    // change payload already carries its own prior/revised bodies (see
    // module doc comment). Snapshot the whole payload as before_snapshot_json
    // verbatim — the measure step (#821 org_proposal_measure.ts) reads the
    // prior body back out of it — and move straight to measuring.
    const updated = await proposalsRepo.updateStatusAsync(proposal.id, 'applied', {
      beforeSnapshotJson: proposal.changeJson ?? JSON.stringify({}),
    });
    if (!updated) {
      return { status: 'skipped', reason: 'proposal-not-found' };
    }
    await proposalsRepo.updateStatusAsync(proposal.id, 'measuring');

    logger.info(`[org-proposal-apply] applied '${proposal.id}' (kind=${proposal.kind}) -> measuring`);
    return { status: 'applied-ok' };
  } catch (err) {
    logger.warn(`[org-proposal-apply] FAILED (non-fatal): ${String(err)}`);
    return { status: 'skipped', reason: String(err) };
  }
}

/** Shape of the before_snapshot_json a consolidate-skill apply writes (#852). */
interface ConsolidateSkillRevertSnapshot {
  survivorSkillId: string;
  survivorPriorBody: string | null;
  survivorPriorStatus: string;
  retiredSkillId: string;
  retiredPriorBody: string | null;
  retiredPriorStatus: string;
}

function isConsolidateSkillRevertSnapshot(v: unknown): v is ConsolidateSkillRevertSnapshot {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return typeof c.survivorSkillId === 'string' && typeof c.retiredSkillId === 'string';
}

/** Shape of the before_snapshot_json the external-adoption skill applier writes (Stage B). */
interface ExternalAdoptionRevertSnapshot {
  externalAdoption: true;
  adoptedSkillName: string;
  skillWasAbsent: boolean;
  agentConfigId: string | null;
  priorAllowedSkillsJson: string | null;
}

function isExternalAdoptionRevertSnapshot(v: unknown): v is ExternalAdoptionRevertSnapshot {
  if (!v || typeof v !== 'object') return false;
  const c = v as Record<string, unknown>;
  return c.externalAdoption === true && typeof c.adoptedSkillName === 'string';
}

/**
 * The tools-map form of a scope column ({"server":[...]|null}), or null when the
 * value is absent, an array, or unparseable (the array path handles those).
 */
function parseScopeMap(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  const parsed = parseStrictJson(json, 'scope tools-map bytes');
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function safeParseStringArray(json: string): string[] {
  const parsed = parseStrictJson(json, 'scope allowlist bytes');
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * #852 — Apply a consolidate-skill proposal: resolve both source skills,
 * draft the merged body (skill_consolidation_drafter.ts), write it onto the
 * SURVIVOR (skill A) immediately, retire the redundant skill (skill B,
 * `status='retired'`) immediately, snapshot BOTH skills' pre-merge state
 * into `before_snapshot_json`, reshape `change_json` into the
 * `BodyRefinementChange` shape `org_proposal_measure.ts` recognizes, and
 * transition to `measuring`.
 *
 * Applying the merge (and the retirement) up front — rather than waiting for
 * the measure step to decide — mirrors the `refine-skill` precedent (the
 * skill loop applies before `org_proposal_apply` runs; see this module's
 * doc comment) and is what makes `measureBodyRefinement`'s "score priorBody
 * vs revisedBody" comparison meaningful: `priorBody` is scored as a
 * completely separate concern (the score call takes an explicit body
 * argument, it does not read the live skill), so applying early has no
 * effect on the measure comparison itself, only on how quickly the merge is
 * visible if a caller reads the live skill mid-`measuring`.
 *
 * A missing source skill (deleted since the proposal was generated) is a
 * skip, not a failure — the pairing signal is now stale.
 */
async function applyConsolidateSkillChange(
  proposal: AgentOrgProposal,
  change: { skillIdA: string; skillIdB: string },
  deps: { proposalsRepo: AgentOrgProposalsRepository; skillsRepo?: AgentSkillsRepository },
): Promise<ApplyResult> {
  const { proposalsRepo } = deps;
  const skillsRepo = deps.skillsRepo ?? new AgentSkillsRepository();

  const skillA = skillsRepo.getById(change.skillIdA);
  const skillB = skillsRepo.getById(change.skillIdB);
  if (!skillA || !skillB) {
    logger.warn(
      `[org-proposal-apply] consolidate-skill '${proposal.id}' references a missing skill (a=${change.skillIdA}, b=${change.skillIdB}) — skipping`,
    );
    return { status: 'skipped', reason: 'target-not-found' };
  }

  const drafted: DraftedConsolidationPayload = draftConsolidationPayload(skillA, skillB);

  // Snapshot BOTH skills' pre-merge state — the survivor's prior body/status
  // AND the retired skill's full row content — so revert can restore both.
  const beforeSnapshot = JSON.stringify({
    survivorSkillId: drafted.survivorSkillId,
    survivorPriorBody: skillA.body ?? null,
    survivorPriorStatus: skillA.status,
    retiredSkillId: drafted.retiredSkillId,
    retiredPriorBody: drafted.retiredPriorBody,
    retiredPriorStatus: drafted.retiredPriorStatus,
  });

  // The BodyRefinementChange-shaped payload measureBodyRefinement will read,
  // PLUS the retirement metadata a later revert needs (additive fields the
  // measure step's isBodyRefinementChange()/measureBodyRefinement() simply
  // ignore — see skill_consolidation_drafter.ts's DraftedConsolidationPayload
  // doc comment).
  const draftedChangeJson = JSON.stringify(drafted);

  // 1. Snapshot + reshape change_json FIRST — reversible by construction.
  const snapshotted = await proposalsRepo.updateStatusAsync(proposal.id, 'applied', {
    beforeSnapshotJson: beforeSnapshot,
    changeJson: draftedChangeJson,
  });
  if (!snapshotted) {
    return { status: 'skipped', reason: 'proposal-not-found' };
  }

  // 2. Mutate the live skills: write the merged body onto the survivor,
  //    retire the redundant one. Never throws — a write failure here is
  //    reported as skipped (the snapshot already recorded above still makes
  //    a later best-effort revert possible for whichever half succeeded).
  try {
    skillsRepo.update(drafted.survivorSkillId, { body: drafted.revisedBody });
    skillsRepo.update(drafted.retiredSkillId, { status: 'retired' });
  } catch (err) {
    logger.warn(
      `[org-proposal-apply] consolidate-skill '${proposal.id}' failed writing merged/retired skills (non-fatal): ${String(err)}`,
    );
    return { status: 'skipped', reason: 'skill-write-failed' };
  }

  // 3. Advance to measuring.
  await proposalsRepo.updateStatusAsync(proposal.id, 'measuring');

  logger.info(
    `[org-proposal-apply] applied consolidate-skill for '${proposal.id}' (survivor=${drafted.survivorSkillId}, retired=${drafted.retiredSkillId}) -> measuring`,
  );
  return { status: 'applied-ok' };
}

export type RevertOutcome =
  | 'reverted'
  | 'skipped'
  | 'conflict'
  | 'unsafe-legacy-scope'
  | 'reconciliation-required';

/** Audit fields the measure step may want persisted alongside the revert transition. */
export interface RevertPatch {
  baselineScore?: number | null;
  postScore?: number | null;
  measureReason?: string | null;
}

/**
 * The revert lane's unresolved exits must leave the same durable trace the
 * apply lane leaves: a status an operator can see and filter on, not just a log
 * line and a 409. Marked from whatever the row actually is right now, because
 * an ambiguous transition may or may not have committed. Failing to write the
 * record does not change the outcome — an unresolved operation is unresolved
 * either way — but it is logged as such.
 */
async function recordRevertReconciliation(
  proposalsRepo: AgentOrgProposalsRepository,
  proposalId: string,
  reason: string,
): Promise<RevertOutcome> {
  try {
    const current = await proposalsRepo.findByIdAsync(proposalId);
    if (current) {
      await proposalsRepo.markReconciliationRequiredAsync({
        proposalId,
        expectedStatus: current.status,
        expectedRevision: current.revision,
        reason,
      });
    }
  } catch (error) {
    logger.warn(
      `[org-proposal-apply] could not persist reconciliation for '${proposalId}': ${String(error)}`,
    );
  }
  return 'reconciliation-required';
}

/**
 * For the `isConfigFieldSnapshot` restore branch only: overrides which value
 * is expected to be CURRENTLY live for the CAS check, in place of the
 * snapshot's own `expectedAppliedValue`. Needed when one or more repair
 * attempts have legitimately mutated the SAME field on top of the original
 * apply (D2.4 auto-revert unwinding a whole D2.3 repair chain) — the
 * original snapshot's own `expectedAppliedValue` is stale in that case, but
 * the rollback TARGET (`priorValue`) is unaffected. Ignored for any other
 * snapshot kind.
 */
export interface RevertConfigFieldOverride {
  expectedCurrentValue: string | null;
}

/**
 * Restore a measuring proposal to its `before_snapshot_json` state and mark
 * it `reverted`. NEVER throws. The row is retained (not deleted) so the
 * dedup guard continues to treat the change as seen. `patch` (optional) is
 * applied in the SAME update that performs the status transition, so a
 * caller (e.g. the LLM-scored measure step) can persist baseline/post scores
 * and a reason atomically with the revert.
 */
export async function revertProposal(
  proposal: AgentOrgProposal,
  deps: ApplyDeps = {},
  patch?: RevertPatch,
  configFieldOverride?: RevertConfigFieldOverride,
): Promise<RevertOutcome> {
  try {
    const proposalsRepo = deps.proposalsRepo ?? new AgentOrgProposalsRepository();
    const configsRepo = deps.configsRepo ?? new AgentConfigsRepository();
    const isScopeMutationKind =
      proposal.kind === 'tighten-scope' ||
      proposal.kind === 'prune-scope' ||
      proposal.kind === 'refine-scope' ||
      proposal.kind === 'broaden-scope';

    if (!proposal.beforeSnapshotJson) {
      logger.warn(`[org-proposal-apply] no before_snapshot_json for '${proposal.id}' — cannot revert`);
      return isScopeMutationKind ? 'unsafe-legacy-scope' : 'skipped';
    }

    let snapshot: unknown;
    try {
      snapshot = parseStrictJson(proposal.beforeSnapshotJson, 'proposal before_snapshot_json');
    } catch (err) {
      logger.warn(`[org-proposal-apply] unparseable snapshot for '${proposal.id}': ${String(err)}`);
      return isScopeMutationKind ? 'unsafe-legacy-scope' : 'skipped';
    }

    let change: unknown = null;
    try {
      change = proposal.changeJson ? parseStrictJson(proposal.changeJson, 'proposal change_json') : null;
    } catch (error) {
      logger.warn(`[org-proposal-apply] invalid change_json for revert '${proposal.id}': ${String(error)}`);
      return isScopeMutationKind ? 'unsafe-legacy-scope' : 'skipped';
    }

    // #1434 root-cause fix: narrow past a genuinely validated refine-config
    // `configPatch` (shared with org_proposal_apply_service.ts's apply-time
    // preflight) before the scope-bearing check below. Without this, a
    // legitimate `{configPatch:{agentConfigId,field,value}}` refine-config
    // change_json was ALWAYS misclassified as scope-bearing — a bare
    // `{agentConfigId, field, value}` object is detected as scope-bearing on
    // its own, regardless of its parent key — and every refine-config revert
    // (including this service's own auto-revert callers) was refused as
    // 'unsafe-legacy-scope' before it could ever reach the config-field
    // restore branch below. `UNSAFE_WHOLE_FIELD_SCOPE_FIELDS` further down
    // still refuses a whole-field revert of allowedMcpsJson/allowedSkillsJson/
    // corePermissionsJson, so narrowing here does not weaken that guard.
    const { outsideConfigPatch } = extractValidatedConfigPatch(change);
    const isScopeBearing = isScopeMutationKind || containsScopeBearingPayload(outsideConfigPatch);
    const hasScopeSnapshotVersion = isScopeSnapshotVersion(snapshot);
    if (isScopeBearing && !hasScopeSnapshotVersion) {
      logger.warn(`[org-proposal-apply] refusing invalid/legacy scope revert for '${proposal.id}'`);
      return 'unsafe-legacy-scope';
    }

    const evaluatedBodyRollback = await revertOrgEvaluationBodyAsync(proposal);
    if (evaluatedBodyRollback === 'conflict') return 'conflict';
    if (evaluatedBodyRollback === 'reverted') {
      // Exact body/file rollback was revision-fenced above. Continue through
      // the normal proposal status transition without replaying legacy restore.
    } else if (hasScopeSnapshotVersion) {
      const verified = verifyScopeSnapshotForRevert(snapshot, proposal.kind, proposal.changeJson);
      if (!verified) {
        logger.warn(`[org-proposal-apply] semantic scope snapshot conflict for '${proposal.id}'`);
        return 'conflict';
      }
      const scopeSnapshot = verified.snapshot;
      if (proposal.status !== 'active' && proposal.status !== 'measuring') {
        logger.warn(`[org-proposal-apply] invalid scope revert source status for '${proposal.id}'`);
        return 'conflict';
      }
      const nextBaselineScore = patch?.baselineScore !== undefined
        ? patch.baselineScore
        : proposal.baselineScore;
      const nextPostScore = patch?.postScore !== undefined ? patch.postScore : proposal.postScore;
      const nextMeasureReason = patch?.measureReason !== undefined
        ? patch.measureReason
        : proposal.measureReason;

      // Revision-bound on BOTH rows: a value-only CAS cannot see an
      // A -> B -> A operator sequence, which is the same ABA hole the apply
      // lane fences against. The proposal revision comes from the row the
      // caller already read — deliberately NOT a fresh readback, so a read
      // outage cannot turn a committed revert into a reported failure.
      const expectedProposalRevision = proposal.revision;
      const liveTarget = configsRepo.getById(scopeSnapshot.target.id);
      if (!Number.isSafeInteger(expectedProposalRevision) || (expectedProposalRevision as number) < 0) {
        logger.warn(
          `[org-proposal-apply] scope revert for '${proposal.id}' has no usable CAS token — refusing`,
        );
        return 'conflict';
      }
      if (!liveTarget) {
        logger.warn(`[org-proposal-apply] scope revert target vanished for '${proposal.id}'`);
        return 'conflict';
      }
      let transitioned;
      try {
        transitioned = await proposalsRepo.transitionScopeAtomicallyAtRevisionsAsync({
          proposalId: proposal.id,
          expectedProposalStatus: proposal.status,
          expectedProposalRevision: expectedProposalRevision as number,
          expectedTargetRevision: liveTarget.revision,
          nextProposalStatus: 'reverted',
          expectedKind: proposal.kind,
          expectedChangeJson: proposal.changeJson!,
          expectedBeforeSnapshotJson: proposal.beforeSnapshotJson,
          targetId: scopeSnapshot.target.id,
          field: scopeSnapshot.field,
          expectedTargetValue: scopeSnapshot.expectedAppliedValue,
          nextTargetValue: scopeSnapshot.priorValue,
          nextBaselineScore,
          nextPostScore,
          nextMeasureReason,
        });
      } catch (error) {
        // The thrown text is never evidence of whether the transaction
        // committed. Use the SAME classifier the apply lane uses — two
        // hand-written copies is exactly how one lane ended up without a
        // preimage arm and terminalized healthy rows on a transient rollback.
        const classified = await classifyAmbiguousScopePair({
          proposalsRepo,
          configsRepo,
          proposalId: proposal.id,
          targetId: scopeSnapshot.target.id,
          field: scopeSnapshot.field,
          preimageStatus: proposal.status,
          preimageValue: scopeSnapshot.expectedAppliedValue,
          postimageStatus: 'reverted',
          postimageValue: scopeSnapshot.priorValue,
        });
        if (classified.kind === 'preimage') {
          // Nothing committed: retryable, and the measuring sweep still owns it.
          logger.warn(
            `[org-proposal-apply] atomic scope revert failed and rolled back for ` +
            `'${proposal.id}': ${String(error)}`,
          );
          return 'conflict';
        }
        logger.warn(
          `[org-proposal-apply] atomic scope revert reported an ambiguous error for ` +
          `'${proposal.id}' (durable state: ${classified.kind}): ${String(error)}`,
        );
        return await recordRevertReconciliation(
          proposalsRepo, proposal.id,
          classified.kind === 'postimage'
            // The rows prove it committed; only the projection never ran, so
            // say that rather than calling the result indeterminate.
            ? 'the scope revert committed durably but threw before its profile ' +
              'projection could be attempted'
            : 'the atomic scope revert transaction reported an indeterminate result',
        );
      }
      if (!transitioned) {
        logger.warn(`[org-proposal-apply] atomic scope revert CAS conflict for '${proposal.id}'`);
        return 'conflict';
      }

      // Project by ID + committed revision, never the row this function is
      // holding: the await above is a real suspension point, so a concurrent
      // operator edit may already be committed AND projected by now. The
      // boundary re-reads the latest row so the file can lag the database but
      // can never contradict a newer revision.
      const projectionOutcome = projectLatestAgentProfile({
        profileId: scopeSnapshot.target.id,
        expectedRevision: transitioned.target.revision,
        cause: 'scope-revert',
      });
      const projection = projectionOutcome.kind === 'missing' ? 'failed'
        : projectionOutcome.kind === 'not-applicable' ? 'skipped'
        : projectionOutcome.kind;
      if (projection === 'blocked' || projection === 'failed') {
        let inverse;
        try {
          inverse = await proposalsRepo.transitionScopeAtomicallyAtRevisionsAsync({
            proposalId: proposal.id,
            expectedProposalStatus: 'reverted',
            expectedProposalRevision: transitioned.proposal.revision,
            expectedTargetRevision: transitioned.target.revision,
            nextProposalStatus: proposal.status,
            expectedKind: proposal.kind,
            expectedChangeJson: proposal.changeJson!,
            expectedBeforeSnapshotJson: proposal.beforeSnapshotJson,
            targetId: scopeSnapshot.target.id,
            field: scopeSnapshot.field,
            expectedTargetValue: scopeSnapshot.priorValue,
            nextTargetValue: scopeSnapshot.expectedAppliedValue,
            nextBaselineScore: proposal.baselineScore,
            nextPostScore: proposal.postScore,
            nextMeasureReason: proposal.measureReason,
          });
        } catch (error) {
          logger.warn(
            `[org-proposal-apply] atomic scope inverse reported an ambiguous error for ` +
            `'${proposal.id}'; reconciliation required: ${String(error)}`,
          );
          return await recordRevertReconciliation(
            proposalsRepo, proposal.id,
            'the compensating scope transaction reported an indeterminate result',
          );
        }
        if (!inverse) {
          logger.warn(
            `[org-proposal-apply] atomic scope inverse lost a target/status CAS for ` +
            `'${proposal.id}'; reconciliation required`,
          );
          return await recordRevertReconciliation(
            proposalsRepo, proposal.id,
            'the exact compensation lost a concurrent update, so the target bytes were ' +
            'preserved as found and the applied scope was NOT restored',
          );
        }
        const inverseOutcome = projectLatestAgentProfile({
          profileId: scopeSnapshot.target.id,
          expectedRevision: inverse.target.revision,
          cause: 'scope-compensation',
        });
        const inverseProjection = inverseOutcome.kind === 'missing' ? 'failed'
          : inverseOutcome.kind === 'not-applicable' ? 'skipped'
          : inverseOutcome.kind;
        if (inverseProjection === 'blocked' || inverseProjection === 'failed') {
          logger.warn(
            `[org-proposal-apply] scope revert projection ${projection} for '${proposal.id}'; ` +
            `the database pair was atomically restored but compensating projection ` +
            `${inverseProjection}; reconciliation required`,
          );
          return await recordRevertReconciliation(
            proposalsRepo, proposal.id,
            'the database pair was atomically restored but the compensating projection ' +
            'did not succeed',
          );
        }
        logger.warn(
          `[org-proposal-apply] scope revert projection ${projection} for '${proposal.id}'; ` +
          `atomically restored proposal and applied scope, projection=${inverseProjection}`,
        );
        return 'conflict';
      }

      logger.info(`[org-proposal-apply] reverted '${proposal.id}' (kind=${proposal.kind})`);
      return 'reverted';
    } else if (proposal.kind === 'external-adoption' && isExternalAdoptionRevertSnapshot(snapshot)) {
      // Undo the adopt: remove the skill we wrote (only if WE created it —
      // never delete a pre-existing engine-owned library skill), and restore
      // the agent's prior allowlist + resync its file. The capability-gap is
      // left `open` (measure only resolves it on a keep) so a later run can try
      // again.
      if (snapshot.skillWasAbsent && snapshot.adoptedSkillName) {
        deleteManagedSkill(snapshot.adoptedSkillName);
      }
      if (snapshot.agentConfigId) {
        configsRepo.update(snapshot.agentConfigId, {
          allowedSkillsJson: snapshot.priorAllowedSkillsJson ?? null,
        });
        const restored = configsRepo.getById(snapshot.agentConfigId);
        if (restored) projectAgentProfileAfterWrite(restored, 'scope-revert');
      }
    } else if (
      isConfigFieldSnapshot(snapshot) &&
      (UNSAFE_WHOLE_FIELD_SCOPE_FIELDS as readonly string[]).includes(snapshot.field)
    ) {
      logger.warn(`[org-proposal-apply] refusing legacy whole-field scope revert for '${proposal.id}'`);
      return 'unsafe-legacy-scope';
    } else if (isConfigFieldSnapshot(snapshot)) {
      // #971 — refine-config (scalar swap) AND refine-scope (add/remove) both
      // snapshot {agentConfigId, field, priorValue}; restore the field to its
      // prior value and re-project the opencode agent file the same way the
      // REST config-update path does after any config mutation.
      //
      // ROOT-CAUSE FIX (D2 post-apply lifecycle repair): the write to
      // agent_configs and the projection to the live opencode profile file
      // are NOT atomic with each other. Reporting this revert `'reverted'`
      // (a terminal proposal status) the instant the DB half lands — while
      // ignoring a `blocked`/`failed`/`missing` projection outcome — leaves
      // the served profile still reflecting the OLD value while the
      // proposal claims the change is fully undone. `landConfigFieldWithProjection`
      // gates on BOTH halves; a not-yet-settled projection returns 'conflict'
      // here (proposal stays at its current, non-terminal status — safely
      // retryable) instead of falling through to the unconditional
      // `updateStatusAsync(proposal.id, 'reverted', ...)` below. A retry
      // re-enters this branch, finds the field already at `priorValue`, and
      // retries ONLY the projection — never a second write.
      const expectedCurrentValue = configFieldOverride
        ? configFieldOverride.expectedCurrentValue
        : snapshot.expectedAppliedValue;
      if (expectedCurrentValue !== undefined) {
        // #1434-c2 root-cause fix: value+revision CAS at the agent_configs
        // field boundary — restore priorValue ONLY if the live field still
        // equals the value expected to currently be live. A later operator
        // edit (or another automation) to the same field is detected and
        // refused rather than silently overwritten; the human /revert path
        // and every unattended auto-revert share this one guard
        // (compareAndSetConfigField, never duplicated). `configFieldOverride`
        // (set by auto-revert when 1+ repairs mutated this SAME field on top
        // of the original apply) anchors the CAS to the CHAIN's latest known
        // value instead of this proposal's own now-stale `expectedAppliedValue`.
        const result = landConfigFieldWithProjection(
          configsRepo,
          snapshot.agentConfigId,
          snapshot.field,
          expectedCurrentValue,
          snapshot.priorValue,
          'scope-revert',
        );
        if (result.status === 'conflict') {
          logger.warn(
            `[org-proposal-apply] config field revert CAS conflict for '${proposal.id}' — ` +
            'live value has drifted since apply',
          );
          return 'conflict';
        }
        if (result.status === 'projection-not-settled') {
          logger.warn(
            `[org-proposal-apply] config field revert landed for '${proposal.id}' but the ` +
            'profile projection is not yet settled — leaving the proposal retryable',
          );
          return 'conflict';
        }
      } else {
        // Legacy snapshot written before expectedAppliedValue existed — no
        // safe CAS target to compare against; fall back to the original
        // unconditional restore, still gated on projection settling before
        // this revert can be reported as terminal.
        if (!configsRepo.getById(snapshot.agentConfigId)) {
          logger.warn(`[org-proposal-apply] config field revert target vanished for '${proposal.id}'`);
          return 'conflict';
        }
        configsRepo.update(snapshot.agentConfigId, agentConfigFieldPatch(snapshot.field, snapshot.priorValue));
        const restored = configsRepo.getById(snapshot.agentConfigId);
        const projection = restored
          ? projectAgentProfileAfterWrite(restored, 'scope-revert')
          : ({ kind: 'missing' } as const);
        if (!isProjectionSettled(projection)) {
          logger.warn(
            `[org-proposal-apply] legacy config field revert landed for '${proposal.id}' but the ` +
            'profile projection is not yet settled — leaving the proposal retryable',
          );
          return 'conflict';
        }
      }
    } else if (isScheduledTaskFieldSnapshot(snapshot)) {
      // #981 — refine-task: restore the scheduled-task field the applier
      // overwrote to its exact prior value. Every restore fences the value the
      // applier wrote; timing restores additionally fence derived next_run_at.
      const tasksRepo = deps.tasksRepo ?? new AgentScheduledTasksRepository();
      const timingField = snapshot.field === 'cronExpression' || snapshot.field === 'scheduledTime';
      const task = await tasksRepo.findByIdAsync(snapshot.scheduledTaskId);
      if (!task) {
        logger.warn(`[org-proposal-apply] scheduled task revert target vanished for '${proposal.id}'`);
        return 'conflict';
      }
      if (timingField && (task.lastRunStatus === 'queued' || task.lastRunStatus === 'running')) {
        logger.warn(
          `[org-proposal-apply] scheduled task revert conflict for '${proposal.id}': ` +
          `the task has an active ${task.lastRunStatus} run`,
        );
        return 'conflict';
      }
      if (snapshot.expectedAppliedValue === undefined ||
          readScheduledTaskField(task, snapshot.field) !== snapshot.expectedAppliedValue) {
        if (timingField) {
          await recomputeScheduledTaskNextRunAfterConflict(tasksRepo, snapshot.scheduledTaskId);
        }
        logger.warn(`[org-proposal-apply] scheduled task revert conflict for '${proposal.id}'`);
        return 'conflict';
      }
      const restored = await tasksRepo.updateIfScheduleUnchangedAsync(
        snapshot.scheduledTaskId,
        task,
        scheduledTaskTimingRevertPatch(task, snapshot),
      );
      if (!restored) {
        if (timingField) {
          await recomputeScheduledTaskNextRunAfterConflict(tasksRepo, snapshot.scheduledTaskId);
        }
        logger.warn(`[org-proposal-apply] scheduled task revert conflict for '${proposal.id}'`);
        return 'conflict';
      }
    } else if (containsScopeBearingPayload(change)) {
      // Legacy auto-scope snapshots replayed a whole field. Without an exact
      // post-apply value they cannot distinguish safe rollback from clobbering
      // a later operator edit, so they fail closed.
      logger.warn(`[org-proposal-apply] refusing legacy whole-field scope revert for '${proposal.id}'`);
      return 'unsafe-legacy-scope';
    } else if (proposal.kind === 'consolidate-skill' && isConsolidateSkillRevertSnapshot(snapshot)) {
      // #852 — restore BOTH skills to their exact pre-merge state: the
      // survivor's original body/status, and the retired skill's original
      // body/status (undoing the retirement, not just the body write).
      const skillsRepo = deps.skillsRepo ?? new AgentSkillsRepository();
      skillsRepo.update(snapshot.survivorSkillId, {
        body: snapshot.survivorPriorBody,
        status: snapshot.survivorPriorStatus,
      });
      skillsRepo.update(snapshot.retiredSkillId, {
        body: snapshot.retiredPriorBody,
        status: snapshot.retiredPriorStatus,
      });
    } else if (
      (proposal.kind === 'workflow-prompt-fix' || proposal.kind === 'refine-skill') &&
      isSkillBodyRevertSnapshot(snapshot)
    ) {
      // #971 / #976 / #1082 — restore the DB and managed file from their
      // separate pre-apply snapshots. The file is authoritative and is
      // restored as raw bytes so custom frontmatter and whitespace survive.
      const skillsRepo = deps.skillsRepo ?? new AgentSkillsRepository();
      const priorDbBody =
        snapshot.priorDbBody !== undefined ? snapshot.priorDbBody : snapshot.priorBody;
      skillsRepo.update(snapshot.skillId, {
        body: priorDbBody,
        status: snapshot.priorStatus,
      });
      const skill = skillsRepo.getById(snapshot.skillId);
      if (skill) {
        try {
          if (snapshot.managedFileWasPresent === true) {
            restoreManagedSkillBytes(
              skill.title,
              Buffer.from(snapshot.managedFileBytesBase64!, 'base64'),
            );
          } else {
            // Legacy snapshots and #1082's explicit missing-file case both
            // recreate a managed file from the semantic snapshot. Crucially,
            // this fallback is never used when an original file was present.
            writeManagedSkill({
              name: skill.title,
              description: skill.description ?? undefined,
              body: snapshot.priorBody ?? priorDbBody ?? '',
            });
          }
        } catch (err) {
          logger.warn(`[org-proposal-apply] revert: managed-skill restore failed for '${skill.title}' (non-fatal): ${String(err)}`);
        }
      }
    }
    // Other non-scope kinds (refine-recipe) carry no live-system side effect to
    // undo here; reverting the proposal's OWN status is still the correct
    // action for the dedup guard.

    await proposalsRepo.updateStatusAsync(proposal.id, 'reverted', patch);
    logger.info(`[org-proposal-apply] reverted '${proposal.id}' (kind=${proposal.kind})`);
    return 'reverted';
  } catch (err) {
    logger.warn(`[org-proposal-apply] revert FAILED (non-fatal): ${String(err)}`);
    return 'skipped';
  }
}
