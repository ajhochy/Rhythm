import type { NextFunction, Request, Response } from 'express';
import { accessSync, constants as fsConstants } from 'node:fs';
import { env } from '../config/env';
import { resolveMemoryVaultPath } from '../config/env';
import { AppError } from '../errors/app_error';
import { AgentConfigsRepository, deriveAgentConfigIdFromLabel } from '../repositories/agent_configs_repository';
import type {
  AgentConfig,
  AgentConfigInput,
  RevisionedAgentConfig,
} from '../repositories/agent_configs_repository';
import { syncOpencodeAgentProfiles } from '../services/agent_profile_sync';
import {
  deleteAgentProfileFile,
  isProjectableAgentConfig,
  isReservedAgentConfigId,
} from '../services/opencode_agent_writer';
import { projectAgentProfileAfterWrite } from '../services/agent_profile_projection_service';
import {
  buildAgentConfigExportBundle,
  importAgentConfigBundle,
  parseAgentConfigBundle,
} from '../services/agent_config_export_import';
import { opencodeClient } from '../services/opencode_engine';
import {
  buildResearchCapabilityDiagnostics,
  detectAgentSkillWiringMismatches,
} from '../services/agent_skill_wiring';
import { broadcastAgentConfigsChanged } from '../services/ws_gateway';
import { logger } from '../utils/logger';
import { assertMcpToolGrantsKnown } from '../services/mcp_tool_catalog_validation';

const repo = new AgentConfigsRepository();

/**
 * Agent-profile files are consumed through the engine's infinite-TTL global
 * config cache. Reload it after a successful projection without making the
 * already-persisted profile write depend on engine availability.
 */
// The engine reload re-lists every MCP server's prompts; one unresponsive server (e.g. a
// hung stdio MCP) holds it for its ~60s request timeout. A save waits at most this long, the
// reload finishes in the background, and saves arriving meanwhile coalesce into one follow-up.
export const PROFILE_RELOAD_WAIT_MS = 2_000;
let reloadInFlight: Promise<void> | null = null;
let reloadAgain = false;

function runProfileReload(): Promise<void> {
  reloadInFlight = (async () => {
    do {
      reloadAgain = false;
      try {
        if (!(await opencodeClient.reloadConfig())) {
          logger.warn('[AgentConfigsController] agent-profile config reload did not complete');
        }
      } catch (err) {
        logger.warn(`[AgentConfigsController] agent-profile config reload failed: ${String(err)}`);
      }
    } while (reloadAgain);
  })().finally(() => { reloadInFlight = null; });
  return reloadInFlight;
}

export async function reloadAgentProfilesBestEffort(waitMs = PROFILE_RELOAD_WAIT_MS): Promise<void> {
  // A save during an in-flight reload must still reach the engine: request one more pass.
  const reload = reloadInFlight ? (reloadAgain = true, reloadInFlight) : runProfileReload();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([reload, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
}

/**
 * Parse an `allowed_skills_json` column into the null|string[] shape the #958
 * wiring lint expects. `null`/malformed → null (unrestricted / fail-open).
 */
function parseAllowedSkills(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
}

function parseAllowedMcps(json: string | null): string[] {
  if (json === null) return [];
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter((value): value is string => typeof value === 'string');
    }
    if (parsed && typeof parsed === 'object') return Object.keys(parsed);
  } catch {
    // Malformed scope is already reported by the profile validation surface.
  }
  return [];
}

function researchVaultWritable(): boolean {
  try {
    accessSync(resolveMemoryVaultPath(), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// Fields that are forbidden to patch on preset rows. Reduced to identity
// fields now that the legacy CLI fields (canResume/resumeCommand/etc.) are
// no longer persisted or used (#575/#577/#581).
const PRESET_PROTECTED_FIELDS = ['label', 'icon', 'isAgent'];

// #844 — valid values for the per-profile tier hint consumed by
// agent_model_resolver.resolveModelTier() as the `explicitTierHint`.
const VALID_MODEL_TIER_HINTS = new Set(['cheap', 'standard', 'frontier']);
const VALID_CORE_PERMISSION_ACTIONS = new Set(['allow', 'ask', 'deny']);
const AGENT_CONFIG_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SECURITY_STATE_FIELDS = new Set([
  'locked',
  'disabledReason',
  'lockedAt',
  'lockedBy',
]);

function requiredTrimmedText(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw AppError.badRequest(`${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw AppError.badRequest(`${field} must be ${maxLength} characters or fewer`);
  }
  return trimmed;
}

function assertSecurityTransitionAuthorized(req: Request): void {
  // The local agent server is loopback-only and intentionally has no user
  // auth. Any networked/non-local deployment must use a real admin/system
  // identity for these exceptional transitions.
  if (env.agentLocal) return;
  const actor = req.auth?.user;
  if (!actor) throw AppError.unauthorized('Authentication required');
  if (actor.role !== 'admin' && actor.role !== 'system') {
    throw AppError.forbidden('Only admins can change an agent security lock');
  }
}

function auditedActor(
  req: Request,
  body: Record<string, unknown>,
  localField: string,
): string {
  return env.agentLocal
    ? requiredTrimmedText(body, localField, 320)
    : req.auth!.user.email;
}

function validateCorePermissionsJson(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    throw AppError.badRequest('corePermissionsJson must be a JSON object string or null');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw AppError.badRequest('corePermissionsJson must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw AppError.badRequest('corePermissionsJson must be a JSON object');
  }
  for (const [tool, permission] of Object.entries(parsed)) {
    if (!tool.trim()) throw AppError.badRequest('corePermissionsJson tool names must be non-empty');
    if (typeof permission === 'string') {
      if (!VALID_CORE_PERMISSION_ACTIONS.has(permission)) {
        throw AppError.badRequest('corePermissionsJson actions must be allow, ask, or deny');
      }
      continue;
    }
    if (typeof permission !== 'object' || permission === null || Array.isArray(permission)) {
      throw AppError.badRequest('corePermissionsJson values must be action strings or pattern objects');
    }
    for (const [pattern, action] of Object.entries(permission)) {
      if (!pattern.trim() || typeof action !== 'string' || !VALID_CORE_PERMISSION_ACTIONS.has(action)) {
        throw AppError.badRequest('corePermissionsJson pattern actions must be allow, ask, or deny');
      }
    }
  }
}

function validateBody(body: Record<string, unknown>, requireLabel = true): void {
  if (requireLabel) {
    if (!body.label || typeof body.label !== 'string' || body.label.trim() === '') {
      throw AppError.badRequest('label must be a non-empty string');
    }
  } else if (body.label !== undefined) {
    if (typeof body.label !== 'string' || body.label.trim() === '') {
      throw AppError.badRequest('label must be a non-empty string');
    }
  }

  if (
    body.modelTierHint !== undefined &&
    body.modelTierHint !== null &&
    !(typeof body.modelTierHint === 'string' && VALID_MODEL_TIER_HINTS.has(body.modelTierHint))
  ) {
    throw AppError.badRequest(
      `modelTierHint must be one of 'cheap', 'standard', 'frontier', or null`,
    );
  }

  // Task D — profile-level default Anthropic account id (nullable string).
  if (
    body.defaultAnthropicAccountId !== undefined &&
    body.defaultAnthropicAccountId !== null &&
    typeof body.defaultAnthropicAccountId !== 'string'
  ) {
    throw AppError.badRequest('defaultAnthropicAccountId must be a string or null');
  }
  if (
    body.defaultOpenaiAccountId !== undefined &&
    body.defaultOpenaiAccountId !== null &&
    typeof body.defaultOpenaiAccountId !== 'string'
  ) {
    throw AppError.badRequest('defaultOpenaiAccountId must be a string or null');
  }

  // #1118 — per-profile reasoning-effort value. Free-form (provider-specific
  // effort tiers differ, e.g. Anthropic's low/medium/high/xhigh/max vs
  // OpenAI's minimal/low/medium/high) — validated as a non-empty string or
  // null rather than a fixed enum, matching modelProvider/modelId/ocAgent.
  if (
    body.reasoningEffort !== undefined &&
    body.reasoningEffort !== null &&
    !(typeof body.reasoningEffort === 'string' && body.reasoningEffort.trim() !== '')
  ) {
    throw AppError.badRequest('reasoningEffort must be a non-empty string or null');
  }

  validateCorePermissionsJson(body.corePermissionsJson);

  // Legacy CLI fields (command, canResume, resumeCommand, sessionIdPattern,
  // outputMarker) used to be required here. The Opencode SDK migration
  // dropped them from the data model (#575) and the Flutter client no
  // longer sends them. We accept-and-ignore for backward compatibility
  // with old payloads instead of rejecting outright. The repository layer
  // is the source of truth for what actually gets stored.
}

export type AgentConfigPatchReason =
  | 'revision_conflict'
  | 'agent_locked'
  | 'invalid_change'
  | 'not_found';

export class AgentConfigPatchError extends AppError {
  constructor(
    public readonly reason: AgentConfigPatchReason,
    statusCode: number,
    code: string,
    message: string,
    public readonly currentRevision?: number,
  ) {
    super(statusCode, code, message);
    this.name = 'AgentConfigPatchError';
  }
}

interface PreparedAgentConfigPatch {
  patch: Partial<AgentConfigInput>;
  expectedRevision: number | undefined;
  revisioned: boolean;
}

function patchError(
  reason: AgentConfigPatchReason,
  error: AppError,
  currentRevision?: number,
): AgentConfigPatchError {
  return new AgentConfigPatchError(
    reason,
    error.statusCode,
    error.code,
    error.message,
    currentRevision,
  );
}

async function prepareAgentConfigPatch(
  id: string,
  body: Record<string, unknown>,
): Promise<PreparedAgentConfigPatch> {
  const existing = repo.getById(id);
  if (!existing) throw patchError('not_found', AppError.notFound('AgentConfig'));

  try {
    const revisioned = Object.prototype.hasOwnProperty.call(body, 'expectedRevision');
    const expectedRevision = revisioned ? body.expectedRevision : undefined;
    if (revisioned) {
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw AppError.badRequest('expectedRevision must be a non-negative safe integer');
      }
      const editableFields = new Set([
        'expectedRevision', 'label', 'icon', 'enabled', 'isAgent', 'isManager',
        'systemPrompt', 'allowedMcpsJson', 'allowedSkillsJson', 'corePermissionsJson',
        'allowedDelegatesJson', 'modelProvider', 'modelId', 'ocAgent', 'sessionSelectable',
        'schedulable', 'imageGenerationEnabled', 'modelTierHint', 'defaultAnthropicAccountId',
        'defaultOpenaiAccountId', 'reasoningEffort', 'autoApproveActions',
      ]);
      if (Object.keys(body).some((key) => !editableFields.has(key))) {
        throw AppError.badRequest('Unknown or protected field in revisioned agent config edit');
      }
      if (expectedRevision !== existing.revision) {
        throw patchError(
          'revision_conflict',
          AppError.conflict('Agent config changed; reload before saving'),
          existing.revision,
        );
      }
    }

    const suppliedSecurityFields = Object.keys(body).filter((field) => SECURITY_STATE_FIELDS.has(field));
    if (suppliedSecurityFields.length > 0) {
      throw AppError.badRequest(
        `Security lock fields can only be changed through the dedicated reviewed transition: ${suppliedSecurityFields.join(', ')}`,
      );
    }
    if (existing.locked === true && body.enabled !== undefined && Boolean(body.enabled)) {
      throw patchError(
        'agent_locked',
        AppError.conflict(
          'This agent is security-locked and cannot be re-enabled with the generic PATCH; use the reviewed-reenable transition',
        ),
        existing.revision,
      );
    }
    if (existing.presetId !== null) {
      const forbidden = Object.keys(body).filter((field) => PRESET_PROTECTED_FIELDS.includes(field));
      if (forbidden.length > 0) {
        throw AppError.badRequest(
          `Preset configs may only update "enabled" and "command". Forbidden fields: ${forbidden.join(', ')}`,
        );
      }
    }

    validateBody(body, false);
    if (typeof body.allowedMcpsJson === 'string') {
      try {
        await assertMcpToolGrantsKnown(body.allowedMcpsJson, existing.id);
      } catch (error) {
        throw AppError.badRequest(error instanceof Error ? error.message : String(error));
      }
    }

    const patch: Partial<AgentConfigInput> = {};
    if (body.label !== undefined) patch.label = (body.label as string).trim();
    if (body.icon !== undefined) patch.icon = body.icon as string;
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.isAgent !== undefined) patch.isAgent = Boolean(body.isAgent);
    if (body.isManager !== undefined) patch.isManager = Boolean(body.isManager);
    if (body.systemPrompt !== undefined) patch.systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : null;
    if (body.allowedMcpsJson !== undefined) patch.allowedMcpsJson = typeof body.allowedMcpsJson === 'string' ? body.allowedMcpsJson : null;
    if (body.allowedSkillsJson !== undefined) patch.allowedSkillsJson = typeof body.allowedSkillsJson === 'string' ? body.allowedSkillsJson : null;
    if (body.corePermissionsJson !== undefined) patch.corePermissionsJson = typeof body.corePermissionsJson === 'string' ? body.corePermissionsJson : null;
    if (body.allowedDelegatesJson !== undefined) patch.allowedDelegatesJson = typeof body.allowedDelegatesJson === 'string' ? body.allowedDelegatesJson : null;
    if (body.modelProvider !== undefined) patch.modelProvider = typeof body.modelProvider === 'string' ? body.modelProvider : null;
    if (body.modelId !== undefined) patch.modelId = typeof body.modelId === 'string' ? body.modelId : null;
    if (body.ocAgent !== undefined) patch.ocAgent = typeof body.ocAgent === 'string' ? body.ocAgent : null;
    if (body.sessionSelectable !== undefined) patch.sessionSelectable = Boolean(body.sessionSelectable);
    if (body.schedulable !== undefined) patch.schedulable = body.schedulable === null ? null : Boolean(body.schedulable);
    if (body.imageGenerationEnabled !== undefined) patch.imageGenerationEnabled = Boolean(body.imageGenerationEnabled);
    if (body.modelTierHint !== undefined) patch.modelTierHint = typeof body.modelTierHint === 'string' ? body.modelTierHint : null;
    if (body.defaultAnthropicAccountId !== undefined) patch.defaultAnthropicAccountId = typeof body.defaultAnthropicAccountId === 'string' ? body.defaultAnthropicAccountId : null;
    if (body.defaultOpenaiAccountId !== undefined) patch.defaultOpenaiAccountId = typeof body.defaultOpenaiAccountId === 'string' ? body.defaultOpenaiAccountId : null;
    if (body.reasoningEffort !== undefined) patch.reasoningEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort : null;
    if (body.autoApproveActions !== undefined) patch.autoApproveActions = Boolean(body.autoApproveActions);

    return {
      patch,
      expectedRevision: expectedRevision as number | undefined,
      revisioned,
    };
  } catch (error) {
    if (error instanceof AgentConfigPatchError) throw error;
    if (error instanceof AppError) throw patchError('invalid_change', error, existing.revision);
    throw error;
  }
}

export async function validateAgentConfigPatch(
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  await prepareAgentConfigPatch(id, body);
}

export async function applyAgentConfigPatch(
  id: string,
  body: Record<string, unknown>,
): Promise<RevisionedAgentConfig> {
  const prepared = await prepareAgentConfigPatch(id, body);
  const updated = repo.update(id, prepared.patch, prepared.expectedRevision);
  if (!updated) {
    const current = repo.getById(id);
    if (prepared.revisioned && current) {
      throw patchError(
        'revision_conflict',
        AppError.conflict('Agent config changed; reload before saving'),
        current.revision,
      );
    }
    throw patchError('not_found', AppError.notFound('AgentConfig'));
  }
  projectAgentProfileAfterWrite(updated, 'config-update');
  await reloadAgentProfilesBestEffort();
  broadcastAgentConfigsChanged();
  return updated;
}

export class AgentConfigsController {
  list(_req: Request, res: Response, next: NextFunction): void {
    try {
      const configs = repo.list();
      res.json(configs);
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /agent-configs/skill-wiring — issue #958 lint surface.
   *
   * Reports every agent whose system-prompt body references a workflow skill
   * that is NOT resolvable for it: absent from its `allowed_skills_json`
   * allowlist, or not an enabled/discovered skill of that exact name. This is
   * the "audit across all agents" the issue's Scope asks for and the read-only
   * verification of its Acceptance ("every skill its body references is present
   * in allowed_skills_json and resolves to an enabled skill of that exact
   * name"). Read-only — never mutates config; remediation is #961.
   */
  async skillWiringLint(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const configs = repo.list();
      let liveSkillNames = new Set<string>();
      let mcpStatuses: Record<string, string | undefined> = {};
      const engineAvailable = opencodeClient.isReady;
      if (engineAvailable) {
        try {
          const skills = await opencodeClient.listSkills();
          liveSkillNames = new Set(skills.map((s) => s.name));
        } catch {
          // Engine reported ready but the skill call failed — the enabled
          // check is not judgeable, but MCP diagnostics may still be useful.
        }
        try {
          const mcpStatusMap = await opencodeClient.listMcp();
          mcpStatuses = Object.fromEntries(
            Object.entries(mcpStatusMap).map(([name, entry]) => [name, entry.status]),
          );
        } catch {
          // MCP capability diagnostics degrade independently from the #958
          // live-skill wiring result.
        }
      }
      const mismatches = detectAgentSkillWiringMismatches(
        configs.map((c) => ({
          id: c.id,
          label: c.label,
          systemPrompt: c.systemPrompt,
          allowedSkills: parseAllowedSkills(c.allowedSkillsJson),
        })),
        liveSkillNames,
      );
      const capabilityDiagnostics = configs
        .filter((config) =>
          ['research', 'AI-Trend-Researcher', 'Theological-Researcher'].includes(config.id),
        )
        .map((config) =>
          ({
            agentId: config.id,
            ...buildResearchCapabilityDiagnostics({
              requestedSkills: parseAllowedSkills(config.allowedSkillsJson) ?? [],
              availableSkills: [...liveSkillNames],
              requestedMcps: parseAllowedMcps(config.allowedMcpsJson),
              mcpStatuses,
              vaultWritable: researchVaultWritable(),
            }),
          }),
        );
      res.json({
        engineAvailable,
        liveSkillCount: liveSkillNames.size,
        checkedAgents: configs.length,
        mismatchCount: mismatches.length,
        mismatches,
        ...(env.researchProjectsEnabled ? { capabilityDiagnostics } : {}),
      });
    } catch (err) {
      next(err);
    }
  }

  getOne(req: Request, res: Response, next: NextFunction): void {
    try {
      const config = repo.getById(req.params.id);
      if (!config) throw AppError.notFound('AgentConfig');
      res.json(config);
    } catch (err) {
      next(err);
    }
  }

  /**
   * Regenerates ~/.config/opencode/agents/<ocAgent>.md for an existing
   * profile using the same internal writer normal profile creation/sync
   * uses. Fixes the #900 class of bug (a profile row with no matching agent
   * file) without ever hand-writing frontmatter — used by the Config Doctor
   * agent profile as its non-freehand fix path.
   */
  resyncAgentFile(req: Request, res: Response, next: NextFunction): void {
    try {
      const config = repo.getById(req.params.id);
      if (!config) throw AppError.notFound('AgentConfig');
      const result = projectAgentProfileAfterWrite(config, 'sync');
      // A blocked or failed write leaves the file stale. Reporting 200 here made
      // that indistinguishable from a successful resync — the exact confusion
      // this endpoint exists to resolve. The scanned content is never echoed
      // back; only the fact that it was rejected.
      if (result.kind === 'blocked') {
        throw AppError.badRequest(
          `Agent file for "${config.id}" was not written: its system prompt was rejected by the ` +
            `content scanner. Edit the system prompt and resync again.`,
        );
      }
      if (result.kind === 'failed') {
        throw AppError.internal(`Agent file for "${config.id}" could not be written. See server logs.`);
      }
      broadcastAgentConfigsChanged();
      res.json(config);
    } catch (err) {
      next(err);
    }
  }

  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = req.body as Record<string, unknown>;
      validateBody(body, true);
      let id: string | undefined;
      if (body.id !== undefined) {
        if (typeof body.id !== 'string' || !AGENT_CONFIG_ID_RE.test(body.id)) {
          throw AppError.badRequest('id must be a slug matching ^[a-z0-9]+(-[a-z0-9]+)*$');
        }
        if (repo.getById(body.id)) {
          throw AppError.conflict(`AgentConfig id "${body.id}" already exists`);
        }
        if (isReservedAgentConfigId(body.id)) {
          throw AppError.badRequest(`id "${body.id}" is reserved`);
        }
        id = body.id;
      }
      if (typeof body.allowedMcpsJson === 'string') {
        try {
          await assertMcpToolGrantsKnown(body.allowedMcpsJson, id ?? 'new-agent-config');
        } catch (error) {
          throw AppError.badRequest(error instanceof Error ? error.message : String(error));
        }
      }

      const input: AgentConfigInput = {
        id,
        label: (body.label as string).trim(),
        icon: typeof body.icon === 'string' ? body.icon : '',
        // Legacy CLI fields (#581) — accept-and-ignore. The repository
        // writes empty/null values for the underlying columns regardless.
        command: typeof body.command === 'string' ? body.command.trim() : '',
        enabled: body.enabled !== false,
        isAgent: body.isAgent !== false,
        isManager: Boolean(body.isManager),
        systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : null,
        allowedMcpsJson: typeof body.allowedMcpsJson === 'string' ? body.allowedMcpsJson : null,
        allowedSkillsJson: typeof body.allowedSkillsJson === 'string' ? body.allowedSkillsJson : null,
        corePermissionsJson: typeof body.corePermissionsJson === 'string' ? body.corePermissionsJson : null,
        allowedDelegatesJson: typeof body.allowedDelegatesJson === 'string' ? body.allowedDelegatesJson : null,
        modelProvider: typeof body.modelProvider === 'string' ? body.modelProvider : null,
        modelId: typeof body.modelId === 'string' ? body.modelId : null,
        ocAgent: typeof body.ocAgent === 'string' ? body.ocAgent : null,
        sortOrder: typeof body.sortOrder === 'number' ? body.sortOrder : undefined,
        sessionSelectable: body.sessionSelectable !== false,
        // #1088 — explicit schedulability override, independent of picker
        // visibility. Omitted/undefined → repository stores NULL (inherit
        // sessionSelectable); explicit boolean → stored override.
        schedulable: typeof body.schedulable === 'boolean' ? body.schedulable : null,
        // #1094 — OpenAI native image_generation capability grant.
        imageGenerationEnabled: Boolean(body.imageGenerationEnabled),
        modelTierHint: typeof body.modelTierHint === 'string' ? body.modelTierHint : null,
        defaultAnthropicAccountId:
          typeof body.defaultAnthropicAccountId === 'string' ? body.defaultAnthropicAccountId : null,
        defaultOpenaiAccountId:
          typeof body.defaultOpenaiAccountId === 'string' ? body.defaultOpenaiAccountId : null,
        // #1118 — per-profile reasoning effort. Null = provider default.
        reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : null,
        // Config Doctor Track B — auto-approve this profile's protected actions. Default false.
        autoApproveActions: Boolean(body.autoApproveActions),
        canResume: false,
        resumeCommand: null,
        sessionIdPattern: null,
        outputMarker: null,
        presetId: null,
      };

      // #858 at the source: the projected file is always `<id>.md`, so `id` IS the
      // engine agent name. ws_gateway routes a session's turns by oc_agent only;
      // left null, a freshly created profile ran as the engine default agent with
      // none of its own permissions until a manual profile sync backfilled it.
      // Set before the insert so a new row still starts at revision 0.
      input.id ??= deriveAgentConfigIdFromLabel(input.label, (candidate) => repo.getById(candidate) !== null);
      if (!input.ocAgent && isProjectableAgentConfig({ ...input, locked: false } as unknown as AgentConfig)) {
        input.ocAgent = input.id;
      }
      const config = repo.insert(input);
      // Project the profile out to an opencode agent file (profile = source of
      // truth). No-op for CLI presets / opencode built-ins. Non-fatal.
      projectAgentProfileAfterWrite(config, 'config-create');
      await reloadAgentProfilesBestEffort();
      broadcastAgentConfigsChanged();
      res.status(201).json(config);
    } catch (err) {
      next(err);
    }
  }

  async patch(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (req.header?.('Origin') === 'app://hermes') {
        throw AppError.forbidden('Hermes may edit agents only through the capability bridge');
      }
      res.json(await applyAgentConfigPatch(
        req.params.id,
        req.body as Record<string, unknown>,
      ));
    } catch (err) {
      next(err);
    }
  }

  /**
   * #1135 — exceptional, auditable security disable. This is intentionally
   * separate from the ordinary PATCH enabled toggle.
   */
  async securityLock(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      assertSecurityTransitionAuthorized(req);
      const existing = repo.getById(req.params.id);
      if (!existing) throw AppError.notFound('AgentConfig');
      if (existing.locked === true) {
        throw AppError.conflict('AgentConfig is already security-locked');
      }
      const body = req.body as Record<string, unknown>;
      const reason = requiredTrimmedText(body, 'reason', 2_000);
      const updated = repo.lockForSecurity(
        req.params.id,
        reason,
        auditedActor(req, body, 'actor'),
      );
      if (!updated) {
        throw AppError.conflict('AgentConfig lock state changed; reload and retry');
      }
      projectAgentProfileAfterWrite(updated, 'config-update');
      await reloadAgentProfilesBestEffort();
      broadcastAgentConfigsChanged();
      res.json(updated);
    } catch (err) {
      next(err);
    }
  }

  /**
   * #1135 — reviewed re-enable with optimistic concurrency. A reviewer must
   * acknowledge the exact reason + lock timestamp currently persisted; stale
   * review payloads cannot unlock a newer security finding.
   */
  async reviewedReenable(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      assertSecurityTransitionAuthorized(req);
      const existing = repo.getById(req.params.id);
      if (!existing) throw AppError.notFound('AgentConfig');
      if (existing.locked !== true) {
        throw AppError.conflict('AgentConfig is not security-locked');
      }
      const body = req.body as Record<string, unknown>;
      const expectedLockedAt = requiredTrimmedText(body, 'expectedLockedAt', 100);
      const expectedDisabledReason = requiredTrimmedText(
        body,
        'expectedDisabledReason',
        2_000,
      );
      const reviewNote = requiredTrimmedText(body, 'reviewNote', 4_000);
      const updated = repo.reviewedReenable(req.params.id, {
        expectedLockedAt,
        expectedDisabledReason,
        reviewedBy: auditedActor(req, body, 'reviewedBy'),
        reviewNote,
      });
      if (!updated) {
        throw AppError.conflict(
          'AgentConfig lock state does not match the reviewed reason/version; reload and review the current lock',
        );
      }
      projectAgentProfileAfterWrite(updated, 'config-update');
      await reloadAgentProfilesBestEffort();
      broadcastAgentConfigsChanged();
      res.json(updated);
    } catch (err) {
      next(err);
    }
  }

  securityEvents(req: Request, res: Response, next: NextFunction): void {
    try {
      assertSecurityTransitionAuthorized(req);
      const existing = repo.getById(req.params.id);
      if (!existing) throw AppError.notFound('AgentConfig');
      res.json({ events: repo.listSecurityEvents(req.params.id) });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /agent-configs/sync-opencode — mirror the opencode engine's agent
   * registry into agent_configs (idempotent). Returns the count synced.
   */
  async syncOpencode(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await syncOpencodeAgentProfiles();
      res.json(result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /agent-configs/export[?ids=a,b,c] — a versioned, portable bundle of
   * agent profiles. Omitting `ids` exports every profile. Never includes
   * secret values (see agent_config_export_import.ts module doc); a bundle
   * that somehow would is rejected with a 500 rather than shipped.
   */
  export(req: Request, res: Response, next: NextFunction): void {
    try {
      const idsParam = req.query.ids;
      const ids =
        typeof idsParam === 'string' && idsParam.trim() !== ''
          ? idsParam.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
      const bundle = buildAgentConfigExportBundle(ids);
      res.json(bundle);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /agent-configs/import — validates the bundle version/shape, upserts
   * each profile by id (preset rows are skipped, never overwritten), triggers
   * `syncOpencodeAgentProfiles()` once so imported profiles register with the
   * engine, and returns a per-profile created/updated/skipped/error result.
   */
  async import(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = req.body as Record<string, unknown>;
      const bundle = parseAgentConfigBundle(body.bundle ?? body);
      const results = await importAgentConfigBundle(bundle);
      res.json({ results });
    } catch (err) {
      if (err instanceof Error) {
        next(AppError.badRequest(err.message));
        return;
      }
      next(err);
    }
  }

  async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const existing = repo.getById(req.params.id);
      if (!existing) throw AppError.notFound('AgentConfig');

      if (existing.presetId !== null) {
        throw AppError.badRequest('Preset configs cannot be deleted');
      }

      const deleted = repo.remove(req.params.id);
      if (!deleted) throw AppError.notFound('AgentConfig');
      // Remove the projected opencode agent file. Non-fatal.
      deleteAgentProfileFile(req.params.id);
      await reloadAgentProfilesBestEffort();
      broadcastAgentConfigsChanged();
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }
}
