import os from 'os';
import { getDb } from '../database/db';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/app_error';
import { env } from '../config/env';
import { canonicalize, containsReal } from '../utils/path_containment';
import { AgentSessionsRepository, listPage, listChildrenPage } from '../repositories/agent_sessions_repository';
import { AgentSessionMessagesRepository } from '../repositories/agent_session_messages_repository';
import {
  AgentConfigsRepository,
  agentConfigExecutionBlockReason,
} from '../repositories/agent_configs_repository';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { ProjectsRepository } from '../repositories/projects_repository';
import { canReadWorkspaceSession, canonicalWorkspaceDirectory, privateWorkspaceProjectForDirectory, requireWorkspacePathUse, requireWorkspaceProject, workspaceProjectActorId } from '../security/workspace_project_access';
import { TasksRepository } from '../repositories/tasks_repository';
import { localOperatorUserId } from '../services/local_operator';
import type { AgentKind, AgentSession, CreateAgentSessionDto, PermissionMode, SessionScope } from '../models/agent_session';
import {
  asOpenCodeAgentId,
  asRhythmProfileId,
  PERMISSION_MODES,
  SESSION_SCOPES,
} from '../models/agent_session';
import { opencodeClient, opencodeSessionMap } from '../services/opencode_engine';
import { isOrgReviewerSession, taskScopeForSession } from '../services/opencode_client_service';
import { syncOpencodeAgentProfiles } from '../services/agent_profile_sync';
import {
  isReservedAgentConfigId,
  isSelectableEngineAgent,
} from '../services/opencode_agent_writer';
import { estimateToolSurface } from '../services/tool_surface_estimator';
import { streamBridge } from '../services/opencode_stream_bridge';
import { anthropicAccountsService } from '../services/anthropic_accounts_service';
import { openaiAccountsService } from '../services/openai_accounts_service';
import { broadcastSessionUpdated, broadcastSessionRemoved, handleInputFrame } from '../services/ws_gateway';
import { AgentPromptInjectionsRepository } from '../repositories/agent_prompt_injections_repository';
import { resolveCallerSessionId } from './agent_delegation_controller';
import { verifyTrustedMcpCall } from '../security/trusted_mcp_call';
import { logger } from '../utils/logger';
import { getCuratorExtractStatus } from '../services/skill_extractor';
import { getCuratorRefineStatus } from '../services/skill_refiner';
import { getSyncStatus } from '../services/sync_orchestrator_service';
import { PAGE_BUDGET_BYTES } from '../services/mobile_transcript_bounds';
import { AgentSessionMemoryProvenanceRepository } from '../repositories/agent_session_memory_provenance_repository';
import { AgentMemoryTurnReceiptsRepository } from '../repositories/agent_memory_turn_receipts_repository';
import { getModelProvenance } from '../services/model_provenance_service';
import {
  McpAppCapabilityBroker,
  McpAppCapabilityDenied,
} from '../services/mcp_app_capability_broker';
import { deriveMcpAppCapabilityBinding } from '../services/mcp_app_capability_authority';

type SdkAgent = Awaited<ReturnType<typeof opencodeClient.listAgents>>[number];

type DesktopProfileAvailability =
  | 'available'
  | 'unassigned'
  | 'unavailable';

interface DesktopAgentPickerItem {
  profileId: string | null;
  opencodeAgentId: string;
  name: string;
  defaults: {
    providerId: string | null;
    modelId: string | null;
    reasoningEffort: string | null;
    approvalMode: 'default';
  };
  display: {
    icon: string;
    color: string | null;
  };
  profileAvailability: DesktopProfileAvailability;
  builtIn: boolean;
}

// Legacy agentId aliases. Older Rhythm clients (and a handful of historical
// scripts) used short names. /agents/capabilities and the seed both use
// kebab-case canonical IDs; this map keeps stale clients working.
const AGENT_ID_ALIASES: Record<string, string> = {
  claude: 'claude-code',
  claudeCode: 'claude-code',
  gemini: 'gemini-cli',
  codexCli: 'codex',
};

function normalizeAgentId(id: string): string {
  return AGENT_ID_ALIASES[id] ?? id;
}

function filterInvokableAgents(
  rawAgents: SdkAgent[],
  configs: ReturnType<AgentConfigsRepository['list']>,
): SdkAgent[] {
  const disabledEngineNames = new Set<string>();
  const securityLockedEngineNames = new Set<string>();
  for (const config of configs) {
    if (agentConfigExecutionBlockReason(config) === null) continue;
    const target =
      config.locked === true
        ? securityLockedEngineNames
        : disabledEngineNames;
    target.add(config.id);
    if (config.ocAgent) target.add(config.ocAgent);
  }
  return rawAgents.filter(
    (agent) =>
      !agent.name ||
      (!securityLockedEngineNames.has(agent.name) &&
        (isReservedAgentConfigId(agent.name) ||
          !disabledEngineNames.has(agent.name))),
  );
}

function buildDesktopAgentPickerItems(
  agents: SdkAgent[],
  configs: ReturnType<AgentConfigsRepository['list']>,
): DesktopAgentPickerItem[] {
  return agents.flatMap<DesktopAgentPickerItem>((agent) => {
    if (!agent.name) return [];
    const profiles = configs.filter(
      (config) =>
        config.enabled &&
        config.locked !== true &&
        config.sessionSelectable &&
        config.ocAgent?.trim() === agent.name,
    );
    if (profiles.length === 0) {
      return [
        {
          profileId: null,
          opencodeAgentId: agent.name,
          name: agent.name,
          defaults: {
            providerId: null,
            modelId: null,
            reasoningEffort: null,
            approvalMode: 'default' as const,
          },
          display: {
            icon: agent.builtIn ? 'terminal' : 'bot',
            color: null,
          },
          profileAvailability: 'unassigned' as const,
          builtIn: agent.builtIn === true,
        },
      ];
    }
    return profiles.map((profile) => ({
      profileId: profile.id,
      opencodeAgentId: agent.name,
      name: profile.label,
      defaults: {
        providerId: profile.modelProvider,
        modelId: profile.modelId,
        reasoningEffort: profile.reasoningEffort ?? null,
        approvalMode: 'default' as const,
      },
      display: {
        icon: profile.icon,
        color: null,
      },
      profileAvailability: 'available' as const,
      builtIn: agent.builtIn === true,
    }));
  });
}

function parseBoundedPositiveInt(
  value: unknown,
  fallback: number,
  max: number,
): number {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw AppError.badRequest('limit must be a positive integer');
  }
  return Math.min(parsed, max);
}

function parseBeforeCursor(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw AppError.badRequest('before must be a positive message cursor');
  }
  return Number(value);
}

function serializedResponseBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const repo = new AgentSessionsRepository();
const messagesRepo = new AgentSessionMessagesRepository();
const mcpAppCapabilityBroker = new McpAppCapabilityBroker();

import { getPrimaryWorktreePath, gitCheckout, probeVcs } from '../services/vcs_probe';
import { autoPickAccountId, markAutoAccountSession, unmarkAutoAccountSession } from '../services/decision/capacity_router';
import { RouterGridAttemptsRepository } from '../services/decision/router_grid_attempts_repository';

function resolveWorktreeEngineDirectory(session: {
  projectId: string | null;
  worktreePath: string | null;
}): string | null {
  if (!session.worktreePath) return null;
  const primaryWorktreePath = getPrimaryWorktreePath(session.worktreePath);
  if (primaryWorktreePath) return primaryWorktreePath;
  const projectCwd = session.projectId
    ? new ProjectsRepository().findById(session.projectId)?.cwd
    : null;
  return projectCwd ?? session.worktreePath;
}

/**
 * Learn a session's actual model from opencode when the row never recorded one
 * (created without an explicit pick). Reads the session's messages, finds the
 * most recent assistant message's providerID/modelID, backfills the row (only
 * when still empty), and broadcasts the update so live clients refresh. Best
 * effort — any failure is logged and swallowed (never blocks a request).
 */
async function backfillSessionModelFromOpencode(
  localSessionId: string,
  sdkSessionId: string,
): Promise<void> {
  try {
    const messages = await opencodeClient.listMessages(sdkSessionId, undefined, {
      limit: 20,
      caller: 'agent_sessions.model_backfill',
    });
    for (let i = messages.length - 1; i >= 0; i--) {
      // SDK shape is { info, parts }; tolerate a flat shape defensively.
      const m = messages[i] as unknown as Record<string, unknown>;
      const info = (m.info ?? m) as Record<string, unknown>;
      if (
        info?.role === 'assistant' &&
        typeof info.providerID === 'string' &&
        typeof info.modelID === 'string'
      ) {
        const updated = repo.backfillModel(
          localSessionId,
          info.providerID,
          info.modelID,
        );
        if (updated) broadcastSessionUpdated(updated);
        return;
      }
    }
  } catch (err) {
    logger.warn(
      `[AgentSessionsController] model backfill failed for ${localSessionId}: ${String(err)}`,
    );
  }
}

/**
 * C1 — MCP role resolution helpers.
 *
 * `.mcp-roles/` lives at the repo root. The controller lives at:
 *   apps/api_server/src/controllers/  (dev source)
 *   apps/api_server/dist/controllers/  (compiled output, same depth)
 *
 * From src/controllers/ → ../../../../ = Rhythm/ (repo root).
 * Override with MCP_ROLES_DIR env var for bundled/non-standard deployments
 * (e.g. the Flutter .app bundle where the api_server is embedded without the
 * full repo tree).
 */
const MCP_ROLES_DIR =
  process.env.MCP_ROLES_DIR ??
  path.join(__dirname, '..', '..', '..', '..', '.mcp-roles');

/** Slug validation: only lowercase letters, digits, and hyphens. No `/`, no `..`. */
const MCP_ROLE_SLUG_RE = /^[a-z0-9-]+$/;

/** Shape of a resolved .mcp-roles/<role>.mcp.json file. */
interface McpRoleFile {
  mcpServers: Record<string, { allowedTools?: string[]; [k: string]: unknown }>;
  disabledMcpServers?: string[];
}

/**
 * Resolve and validate an mcpRole slug.
 * Returns the parsed role file.
 * Throws AppError 400 for:
 *   - invalid slug characters (path traversal prevention)
 *   - role file not found
 *   - malformed role file (not valid JSON or missing mcpServers)
 */
function resolveMcpRole(role: string): McpRoleFile {
  // Guard 1: slug must be [a-z0-9-]+ only — rejects `..`, `/`, etc.
  if (!MCP_ROLE_SLUG_RE.test(role)) {
    throw AppError.badRequest(
      `Invalid mcpRole "${role}": must match [a-z0-9-]+ (no slashes, dots, or special characters)`,
    );
  }

  // Guard 2: resolved path must stay within MCP_ROLES_DIR.
  const resolved = path.resolve(MCP_ROLES_DIR, `${role}.mcp.json`);
  if (!resolved.startsWith(path.resolve(MCP_ROLES_DIR) + path.sep) &&
      resolved !== path.resolve(MCP_ROLES_DIR)) {
    // Extra defense-in-depth; the slug guard above should already prevent this.
    throw AppError.badRequest(
      `Invalid mcpRole "${role}": resolved path escapes the .mcp-roles directory`,
    );
  }

  // Guard 3: file must exist — no silent fallback to full tools.
  if (!existsSync(resolved)) {
    throw AppError.badRequest(`Unknown mcpRole: "${role}"`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch {
    throw AppError.badRequest(
      `mcpRole "${role}": role file is not valid JSON`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || !('mcpServers' in parsed) ||
      typeof (parsed as Record<string, unknown>).mcpServers !== 'object') {
    throw AppError.badRequest(
      `mcpRole "${role}": role file is missing required "mcpServers" field`,
    );
  }

  return parsed as McpRoleFile;
}

/**
 * Expands '~' at the start of a path string to the current user's home directory.
 */
function expandHome(path: string): string {
  if (path === '~' || path.startsWith('~/')) {
    return path.replace('~', os.homedir());
  }
  return path;
}

/**
 * Resolve the opencode SDK session id for a Rhythm session.
 *
 * The in-memory `opencodeSessionMap` is only populated when a session is
 * created or (re)attached this server-run, so after a relaunch — or for a
 * resumable session the user hasn't messaged yet — it misses, and every action
 * (summarize, cancel, shell, diff, revert, …) failed with "no active SDK
 * mapping". Fall back to the persisted `sdk_session_id` (OPC-M1-5) and
 * re-register the map so subsequent calls + streaming reuse it.
 */
function resolveSdkSessionId(session: {
  id: string;
  sdkSessionId: string | null;
}): string | undefined {
  // NON-MUTATING: only READ the live routing map; never write to it. A one-off
  // action (summarize/cancel/diff/…) must not clobber opencodeSessionMap — the
  // live id registered by ws_gateway's attach is authoritative for turn
  // routing. Writing a persisted (possibly stale) id here broke response
  // streaming. The persisted id is used ONLY as a read-only fallback for this
  // action when the live map has no entry yet.
  return opencodeSessionMap.get(session.id) ?? session.sdkSessionId ?? undefined;
}

async function resolveCurrentMcpAppBinding(
  localSessionId: string,
  callId: string,
) {
  const session = repo.findById(localSessionId);
  if (!session) throw new McpAppCapabilityDenied();
  const sdkSessionId = resolveSdkSessionId(session);
  if (!sdkSessionId) throw new McpAppCapabilityDenied();
  const [messages, resource] = await Promise.all([
    opencodeClient.listMessages(sdkSessionId, session.cwd),
    opencodeClient.readSessionMcpAppResource(
      sdkSessionId,
      callId,
      session.cwd,
    ),
  ]);
  return deriveMcpAppCapabilityBinding({
    messages: messages as unknown[],
    sdkSessionId,
    callId,
    cwd: session.cwd,
    resourceText: resource.text,
  });
}

function assertWorkspaceSessionCurrent(id: string, req: Request): AgentSession {
  const session = repo.findById(id);
  if (!session || !canReadWorkspaceSession(session, workspaceProjectActorId(req))) throw AppError.notFound('AgentSession');
  return session;
}

/** Raw SDK child IDs are not authority to read another root's private history. */
async function assertWorkspaceSdkRead(sdkId: string, req: Request, expectedParentSdkId?: string): Promise<void> {
  if (env.dbClient !== 'sqlite') return;
  const projects = new ProjectsRepository();
  if (!projects.list({ includeArchived: true }).some(project => project.ownerUserId != null)) return;
  const actor = workspaceProjectActorId(req), seen = new Set<string>();
  let current: string | undefined = sdkId;
  let sawParent = expectedParentSdkId === undefined;
  for (let depth = 0; current && depth < 32 && !seen.has(current); depth++) {
    seen.add(current); if (current === expectedParentSdkId) sawParent = true;
    const local = repo.findBySdkSessionId(current);
    if (local) {
      if (!sawParent || actor === undefined || local.ownerUserId !== actor || !canReadWorkspaceSession(local, actor)) throw AppError.notFound('AgentSession');
      return;
    }
    const info = await opencodeClient.getSession(current);
    if (!info || info.id !== current) throw AppError.notFound('AgentSession');
    if (info.directory) requireWorkspacePathUse(info.directory, actor);
    current = info.parentID;
  }
  throw AppError.notFound('AgentSession');
}

export class AgentSessionsController {
  /**
   * OPC-M4-4 — GET /agent-sessions/agents
   *
   * Returns the SDK-reported agent list for an optional cwd, shaped as:
   *   { agents: Array<{ name, builtIn, description?, mode?, color? }> }
   *
   * Route choice: on the agent_sessions router (not a separate route file)
   * so all agent-session affordances stay under one router. Registered before
   * /:id in agent_sessions_routes.ts so Express does not treat "agents" as a
   * session id.
   *
   * When the opencode engine is not ready, returns an empty list (graceful
   * degradation) rather than 503 — the Flutter selector shows "no agents" and
   * falls back to built-ins stored locally.
   */
  async listAgents(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const directory = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      if (!opencodeClient.isReady) {
        res.json({ agents: [] });
        return;
      }
      const rawAgents = await opencodeClient.listAgents(directory);
      const configs = new AgentConfigsRepository().list();
      // #1135 — a disabled DB profile must not be listed (or invokable) even
      // if the running engine still has its stale .md cached for the rest of
      // this reload cycle. Fail-open: keep Rhythm's own built-ins
      // (isReservedAgentConfigId) and any engine agent with no matching DB
      // row at all (not Rhythm-managed) — reject only an agent whose id or
      // ocAgent matches a DISABLED agent_configs row.
      // Engine built-ins Rhythm does not offer as session agents are dropped
      // here, at the listing boundary only — `refreshAgents` below still
      // reconciles against the UNFILTERED engine list, so hiding an agent from
      // the picker can never affect profile sync.
      const agents = filterInvokableAgents(rawAgents, configs).filter(
        (agent) => !agent.name || isSelectableEngineAgent(agent.name),
      );
      const pickerView = req.query.view === 'picker' && req.query.full !== '1';
      res.json({
        agents: pickerView
          ? buildDesktopAgentPickerItems(agents, configs)
          : agents,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /agent-sessions/agents/refresh
   *
   * Explicitly reconciles the engine registry into Agent Profiles. Keeping
   * this mutation off every GET makes picker reads deterministic and cheap
   * while retaining an on-demand path for Agent Designer/config workflows.
   */
  async refreshAgents(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      if (!opencodeClient.isReady) {
        res.json({
          refreshed: false,
          synced: 0,
          agentCount: 0,
          reason: 'engine_not_ready',
        });
        return;
      }
      const directory =
        typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const configs = new AgentConfigsRepository().list();
      const rawAgents = await opencodeClient.listAgents(directory);
      const agents = filterInvokableAgents(rawAgents, configs);
      const result = await syncOpencodeAgentProfiles(agents);
      res.json({
        refreshed: true,
        synced: result.synced,
        agentCount: agents.length,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * #747 — GET /agent-sessions/background-status
   *
   * Aggregates the five background loop states into a compact JSON payload so
   * the Flutter header indicator can poll cheaply (no per-session engine calls).
   *
   * Shape of each loop entry:
   *   { name, state: 'idle'|'running', lastRunAt: ISO8601|null, nextRunAt: ISO8601|null, currentItem?: string }
   *
   * Loops:
   *   - skill_harvester  (skill_extractor.ts — fires on turn-complete)
   *   - skill_improver   (skill_refiner.ts  — fires after extract)
   *   - memory           (agent_scheduled_tasks row name='Memory Consolidation')
   *   - scheduler        (node-cron 1-min tick — aggregates running task count)
   *   - integrations_sync (sync_orchestrator_job.ts — 10-min cron)
   */
  async backgroundStatus(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const scheduledRepo = new AgentScheduledTasksRepository();
      const allTasks = await scheduledRepo.listAllAsync();

      // Memory consolidation task row.
      const memTask = allTasks.find((t) => t.name === 'Memory Consolidation');
      const memState = memTask?.lastRunStatus === 'running' ? 'running' : 'idle';
      const memLastRun = memTask?.lastRunAt ?? null;
      const memNextRun = memTask?.nextRunAt ?? null;

      // Scheduler aggregate: count of tasks currently in 'running' status.
      const runningCount = allTasks.filter((t) => t.lastRunStatus === 'running').length;
      const schedulerState = runningCount > 0 ? 'running' : 'idle';
      // Last run = most recent last_run_at across all tasks (excluding memory, counted above).
      const schedulerTasks = allTasks.filter((t) => t.name !== 'Memory Consolidation');
      const schedulerLastRun = schedulerTasks
        .filter((t) => t.lastRunAt)
        .sort((a, b) => (a.lastRunAt! > b.lastRunAt! ? -1 : 1))[0]?.lastRunAt ?? null;
      const schedulerNextRun = schedulerTasks
        .filter((t) => t.nextRunAt && t.enabled)
        .sort((a, b) => (a.nextRunAt! < b.nextRunAt! ? -1 : 1))[0]?.nextRunAt ?? null;

      // Curator (skill extract + refine) — in-memory counters from the services.
      const extractStatus = getCuratorExtractStatus();
      const refineStatus = getCuratorRefineStatus();
      const curatorRunning = extractStatus.running || refineStatus.running;
      const curatorLastRun = [extractStatus.lastRunAt, refineStatus.lastRunAt]
        .filter(Boolean)
        .sort((a, b) => (a! > b! ? -1 : 1))[0] ?? null;

      // Integrations sync — in-memory tracker from sync_orchestrator_service.
      const syncStatus = getSyncStatus();

      res.json({
        loops: [
          {
            name: 'skill_harvester',
            state: extractStatus.running ? 'running' : 'idle',
            lastRunAt: extractStatus.lastRunAt,
            nextRunAt: null,
          },
          {
            name: 'skill_improver',
            state: refineStatus.running ? 'running' : 'idle',
            lastRunAt: refineStatus.lastRunAt,
            nextRunAt: null,
          },
          {
            name: 'memory',
            state: memState,
            lastRunAt: memLastRun,
            nextRunAt: memNextRun,
          },
          {
            name: 'scheduler',
            state: schedulerState,
            lastRunAt: schedulerLastRun,
            nextRunAt: schedulerNextRun,
            currentItem: runningCount > 0 ? `${runningCount} task(s) running` : undefined,
          },
          {
            name: 'integrations_sync',
            state: syncStatus.running ? 'running' : 'idle',
            lastRunAt: syncStatus.lastRunAt,
            nextRunAt: null,
          },
        ],
        // Convenience: count of actively running loops for the indicator dot.
        activeCount: [
          extractStatus.running,
          refineStatus.running,
          memState === 'running',
          schedulerState === 'running',
          syncStatus.running,
        ].filter(Boolean).length,
        // Also surface curator aggregate for simpler widget rendering.
        curator: {
          state: curatorRunning ? 'running' : 'idle',
          lastRunAt: curatorLastRun,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  list(req: Request, res: Response, next: NextFunction): void {
    try {
      if (['limit', 'cursor', 'search', 'parentId'].some(key => req.query[key] !== undefined)) {
        // Opt-in only: the no-pagination branch below stays byte-for-byte compatible.
        if (env.dbClient !== 'sqlite') throw AppError.badRequest('Session history requires local SQLite');
        const text = (key: string, max = 200): string | undefined => {
          const value = req.query[key];
          if (value === undefined) return undefined;
          if (typeof value !== 'string' || value.length > max || (key !== 'search' && !value)) {
            throw AppError.badRequest(`Invalid ${key}`);
          }
          return value;
        };
        const rawLimit = text('limit', 3);
        if (rawLimit !== undefined && !/^[1-9]\d*$/.test(rawLimit)) throw AppError.badRequest('Invalid limit');
        const scope = text('scope');
        if (scope !== undefined && !SESSION_SCOPES.includes(scope as SessionScope)) throw AppError.badRequest('Invalid scope');
        const boolean = (key: string): boolean => {
          const value = text(key, 5);
          if (value !== undefined && value !== 'true' && value !== 'false') throw AppError.badRequest(`Invalid ${key}`);
          return value === 'true';
        };
        const projectId = text('projectId');
        const options = {
          limit: rawLimit === undefined ? 50 : Number(rawLimit),
          cursor: text('cursor', 256),
          search: text('search', 500),
          scope: scope as SessionScope | undefined,
          projectId: projectId === 'null' ? null : projectId,
          scheduledTaskId: text('scheduledTaskId'),
          includeArchived: boolean('includeArchived'),
          archivedOnly: boolean('archivedOnly'),
          ownerUserId: req.auth?.user.id,
        };
        const parentId = text('parentId');
        const page = parentId === undefined ? listPage(options) : listChildrenPage(parentId, options);
        // Resumables are already represented in the paged catalog. Do not append
        // the legacy unbounded/global resumable list to explicit query responses.
        const userId = workspaceProjectActorId(req);
        res.json({ ...page, sessions: page.sessions.filter(session => canReadWorkspaceSession(session, userId)),
          ancestors: page.ancestors.filter(session => canReadWorkspaceSession(session, userId)), resumable: [] });
        return;
      }
      const projectIdParam = req.query.projectId;
      const scheduledTaskIdParam = req.query.scheduledTaskId;
      const includeArchived = req.query.includeArchived === 'true';
      const archivedOnly = req.query.archivedOnly === 'true';
      // Scope the legacy catalog exactly like the paged history above: an authenticated caller
      // sees only their own and ownerless rows; a bearer-less AGENT_LOCAL operator keeps the full view.
      const ownerUserId = req.auth?.user.id;
      const archiveOpts = { includeArchived, archivedOnly, ownerUserId };
      let sessions: ReturnType<typeof repo.listAll>;
      if (typeof scheduledTaskIdParam === 'string' && scheduledTaskIdParam === '') {
        // An empty scheduledTaskId is a caller bug (e.g. a stale/malformed
        // client-side task object), not "no filter" — never fall through to
        // listAll() here, which would leak every session in the app into
        // what's supposed to be one task's activity log.
        sessions = [];
      } else if (typeof scheduledTaskIdParam === 'string') {
        // #904 — activity log for a single scheduled task, most recent runs
        // first. Distinct from the project/all branches below: scheduled
        // runs are is_system=1 and intentionally excluded from those lists.
        sessions = repo.listByScheduledTaskId(scheduledTaskIdParam, 20, ownerUserId);
      } else if (typeof projectIdParam === 'string') {
        // Literal "null" → unassigned bucket; any other string → filter by id.
        sessions = projectIdParam === 'null'
          ? repo.listByProject(null, 100, archiveOpts)
          : repo.listByProject(projectIdParam, 100, archiveOpts);
      } else {
        // USO A1 (#1024) — `scope` selects the session slice. Unknown values
        // fall back safely to 'chats' (pre-USO default), so no-scope and any
        // malformed scope both return today's interactive-chats response.
        const scopeParam = req.query.scope;
        const scope: SessionScope =
          typeof scopeParam === 'string' && SESSION_SCOPES.includes(scopeParam as SessionScope)
            ? (scopeParam as SessionScope)
            : 'chats';
        sessions = repo.listAll(100, { ...archiveOpts, scope });
      }
      const resumable = archivedOnly ? [] : repo.listResumable(ownerUserId);
      const userId = workspaceProjectActorId(req);
      res.json({ sessions: sessions.filter(session => canReadWorkspaceSession(session, userId)),
        resumable: resumable.filter(session => canReadWorkspaceSession(session, userId)) });
    } catch (err) {
      next(err);
    }
  }

  getOne(req: Request, res: Response, next: NextFunction): void {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      // OPC-M1-2: Return structured messages (parts parsed, tokens parsed, cost).
      // Legacy rows (parts_json IS NULL) get a synthetic [{type:'text',text:rawText}] shim.
      const transcriptLimitParam = req.query.transcriptLimit;
      if (transcriptLimitParam === '0') {
        // The native notification host's existence lookup: the session envelope with no
        // transcript rows, so a large final message can never push it past its 64 KiB guard.
        const page = messagesRepo.listBySessionStructuredPage(session.id, 0);
        res.json({
          session,
          messages: [],
          transcriptPage: { nextCursor: null, hasMore: page.hasMore },
        });
      } else if (transcriptLimitParam !== undefined) {
        const limit = parseBoundedPositiveInt(
          transcriptLimitParam,
          50,
          200,
        );
        const page = messagesRepo.listBySessionStructuredPage(
          session.id,
          limit,
          undefined,
          {
            maxBytes: PAGE_BUDGET_BYTES,
            emptyPagedResponseBytes: serializedResponseBytes({
              session,
              messages: [],
              transcriptPage: {
                nextCursor: null,
                hasMore: true,
              },
            }),
            emptyFinalResponseBytes: serializedResponseBytes({
              session,
              messages: [],
              transcriptPage: {
                nextCursor: null,
                hasMore: false,
              },
            }),
          },
        );
        res.json({
          session,
          messages: page.messages,
          transcriptPage: {
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          },
        });
      } else {
        // Clients that omit transcriptLimit predate transcriptPage metadata.
        // Keep their fixed 200-message window intact rather than returning a
        // byte-short suffix they cannot continue from.
        const page = messagesRepo.listBySessionStructuredPage(session.id, 200);
        res.json({ session, messages: page.messages });
      }

      // Non-blocking: if the session never recorded a model (created without an
      // explicit pick), learn the actual model from opencode and broadcast the
      // update so the context panel + model-derived icon fill in. Fire-and-forget
      // so it never adds latency to opening a session.
      if ((!session.providerId || session.providerId === '') && session.sdkSessionId) {
        void backfillSessionModelFromOpencode(session.id, session.sdkSessionId);
      }
    } catch (err) {
      next(err);
    }
  }

  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    let privateSetupSessionId: string | null = null;
    try {
      const body = req.body as Record<string, unknown>;
      const { taskId, taskTitle, cwd, name } = body;
      const projectUserId = workspaceProjectActorId(req);
      const requestedWorkspaceCwd = typeof cwd === 'string' && cwd.trim() ? canonicalWorkspaceDirectory(expandHome(cwd.trim())) : null;
      if (requestedWorkspaceCwd) requireWorkspacePathUse(requestedWorkspaceCwd, projectUserId);
      let projectId: string | null = null;
      if (Object.prototype.hasOwnProperty.call(body, 'projectId')) {
        const raw = body.projectId;
        if (raw !== null && typeof raw !== 'string') throw AppError.badRequest('projectId must be a string or null');
        projectId = (raw as string | null) ?? null;
        if (projectId) requireWorkspaceProject(projectId, projectUserId);
      } else {
        const match = requestedWorkspaceCwd ? new ProjectsRepository().findByCwdPrefix(requestedWorkspaceCwd) : null;
        projectId = match?.id ?? null;
        if (match) requireWorkspaceProject(match.id, projectUserId);
      }

      const privateOrigin = requestedWorkspaceCwd ? privateWorkspaceProjectForDirectory(requestedWorkspaceCwd) : null;
      if (privateOrigin) {
        if (projectId && projectId !== privateOrigin.id) throw AppError.notFound('Project');
        projectId = privateOrigin.id; // A caller cannot opt out of an actual private workspace origin.
      }
      const assertWorkspaceAccess = () => {
        if (workspaceProjectActorId(req) !== projectUserId) throw AppError.notFound('Project');
        if (requestedWorkspaceCwd) requireWorkspacePathUse(requestedWorkspaceCwd, projectUserId);
        if (projectId) requireWorkspaceProject(projectId, projectUserId);
      };


      const permissionMode = body.permissionMode === undefined
        ? 'default'
        : PERMISSION_MODES.find((mode) => mode === body.permissionMode);
      if (!permissionMode) {
        throw AppError.badRequest(`permissionMode must be one of: ${PERMISSION_MODES.join(', ')}`);
      }

      // Auto (router) model mode: interactive sessions default to 'auto';
      // 'fixed' must be requested explicitly. Anything else is a client error.
      if (body.modelMode !== undefined && body.modelMode !== 'auto' && body.modelMode !== 'fixed') {
        throw AppError.badRequest("modelMode must be 'auto' or 'fixed'");
      }
      const requestedModelMode: 'auto' | 'fixed' = body.modelMode === 'fixed' ? 'fixed' : 'auto';

      // profileId is the Rhythm profile key. agentId/agentKind remain
      // compatibility aliases for older desktop clients.
      if (
        body.profileId !== undefined &&
        body.agentId !== undefined &&
        body.profileId !== body.agentId
      ) {
        throw AppError.badRequest(
          'profileId and legacy agentId must match when both are provided',
        );
      }
      let agentId = body.profileId ?? body.agentId;
      if (!agentId && body.agentKind) {
        console.warn('[deprecated] agentKind is deprecated in POST /agent-sessions — use profileId instead');
        agentId = body.agentKind;
      }

      // Issue #653: agentId is REQUIRED and must NOT be the legacy
      // '__pending__' sentinel. The client must pick an agent + model before
      // creating the session (model-pick-first trigger bubble); task context
      // is delivered via a client-side composer prefill, not a deferred
      // server-side resolution.
      //
      // OPC-#710 exception: agentId may be null for instant-create sessions
      // (one-click "New session" with no agent selected yet). The session is
      // agent-less at creation time; the user picks a model in the composer.
      // This is distinct from the deprecated '__pending__' sentinel (#653):
      //   - null / omitted → intentional agent-less session (allowed)
      //   - '__pending__'  → old client bug (rejected)
      if (agentId === '__pending__') {
        throw AppError.badRequest(
          "agentId '__pending__' is no longer supported (#653). " +
            'Use null for an agent-less session or pass a real agentId.',
        );
      }
      // Validate agentId type (null / undefined / string are all acceptable;
      // non-string non-null is a client error).
      if (agentId !== null && agentId !== undefined && typeof agentId !== 'string') {
        throw AppError.badRequest('agentId must be a string or null');
      }

      // Resolve + validate the agent config only when an agentId was provided.
      // OPC-#710: omitting agentId (null) creates an agent-less session — the
      // user picks a model later in the composer, same as the trigger-bubble
      // flow from #653.
      let normalizedAgentId: string = '';
      // #858: agent_configs.id can be a UUID (imported/generator-created
      // profiles) that is NOT a name the opencode engine recognizes — only
      // agent_configs.oc_agent is guaranteed to be the engine-registered name.
      // resolvedEngineAgentKind is what gets persisted as agent_sessions.agent_kind
      // and later fed to the engine (ws_gateway/agent_runner resolve `agent` from
      // this same column). It equals normalizedAgentId for slug-keyed configs
      // (id === ocAgent there) and only diverges for UUID-keyed configs whose
      // ocAgent has been resolved to a real engine name.
      let resolvedEngineAgentKind: string = '';
      // Task D — profile-level default Anthropic account (agent_configs).
      let profileDefaultAnthropicAccountId: string | null = null;
      let profileDefaultOpenaiAccountId: string | null = null;
      if (typeof agentId === 'string' && agentId.trim() !== '') {
        normalizedAgentId = normalizeAgentId(agentId);
        const agentConfig = new AgentConfigsRepository().getById(normalizedAgentId);
        if (!agentConfig) {
          throw AppError.badRequest(`agent not configured: '${normalizedAgentId}'`);
        }
        const blockReason = agentConfigExecutionBlockReason(agentConfig);
        if (blockReason) {
          throw AppError.badRequest(blockReason);
        }
        resolvedEngineAgentKind =
          agentConfig.ocAgent && agentConfig.ocAgent.trim() !== ''
            ? agentConfig.ocAgent
            : normalizedAgentId;
        profileDefaultAnthropicAccountId = agentConfig.defaultAnthropicAccountId ?? null;
        profileDefaultOpenaiAccountId = agentConfig.defaultOpenaiAccountId ?? null;
      }
      if (permissionMode === 'bypassPermissions' && isOrgReviewerSession({
        profileId: normalizedAgentId,
        opencodeAgentId: resolvedEngineAgentKind,
      })) {
        throw AppError.badRequest('Org Reviewer cannot use bypassPermissions');
      }

      // Task D — resolve the Anthropic account this session routes to:
      // body override → profile default → store default → null (engine default).
      // An unknown body id is a client error (400, before any row is created).
      if (
        body.anthropicAccountId !== undefined &&
        body.anthropicAccountId !== null &&
        typeof body.anthropicAccountId !== 'string'
      ) {
        throw AppError.badRequest('anthropicAccountId must be a string or null');
      }
      const requestedAccountId =
        typeof body.anthropicAccountId === 'string' && body.anthropicAccountId.trim() !== ''
          ? body.anthropicAccountId
          : null;
      if (requestedAccountId && !anthropicAccountsService.getAccount(requestedAccountId)) {
        throw AppError.badRequest(`unknown anthropic account: '${requestedAccountId}'`);
      }
      // Capacity routing (AGENT_DECISION_CAPACITY_ROUTING=on): with no requested
      // and no profile-default account, prefer the account with the most usage
      // headroom over the store default. Falls back to the default on any miss.
      let autoAnthropicAccountId: string | null = null;
      if (!requestedAccountId && !profileDefaultAnthropicAccountId) {
        const picked = await autoPickAccountId('anthropic', { sessionAuto: requestedModelMode === 'auto' });
        if (picked && anthropicAccountsService.getAccount(picked)) {
          autoAnthropicAccountId = picked;
        }
      }
      const resolvedAccountId =
        requestedAccountId ??
        profileDefaultAnthropicAccountId ??
        autoAnthropicAccountId ??
        anthropicAccountsService.defaultAccount()?.id ??
        null;

      // OpenAI (ChatGPT) account — identical chain against openai-accounts.json.
      if (
        body.openaiAccountId !== undefined &&
        body.openaiAccountId !== null &&
        typeof body.openaiAccountId !== 'string'
      ) {
        throw AppError.badRequest('openaiAccountId must be a string or null');
      }
      const requestedOpenaiAccountId =
        typeof body.openaiAccountId === 'string' && body.openaiAccountId.trim() !== ''
          ? body.openaiAccountId
          : null;
      if (requestedOpenaiAccountId && !openaiAccountsService.getAccount(requestedOpenaiAccountId)) {
        throw AppError.badRequest(`unknown openai account: '${requestedOpenaiAccountId}'`);
      }
      let autoOpenaiAccountId: string | null = null;
      if (!requestedOpenaiAccountId && !profileDefaultOpenaiAccountId) {
        const picked = await autoPickAccountId('openai', { sessionAuto: requestedModelMode === 'auto' });
        if (picked && openaiAccountsService.getAccount(picked)) {
          autoOpenaiAccountId = picked;
        }
      }
      const resolvedOpenaiAccountId =
        requestedOpenaiAccountId ??
        profileDefaultOpenaiAccountId ??
        autoOpenaiAccountId ??
        openaiAccountsService.defaultAccount()?.id ??
        null;

      if (!cwd || typeof cwd !== 'string' || cwd.trim() === '') {
        throw AppError.badRequest('cwd is required and must be a non-empty string');
      }
      // OPC-#710: name may be empty (instant-create). Opencode will auto-title
      // the session after the first exchange and broadcast session.updated.
      if (name !== undefined && name !== null && typeof name !== 'string') {
        throw AppError.badRequest('name must be a string');
      }

      let resolvedTaskId: string | null = null;
      if (taskId !== undefined && taskId !== null) {
        if (typeof taskId !== 'string') {
          throw AppError.badRequest('taskId must be a string');
        }
        // Defensive FK check: the local SQLite tasks table may not contain
        // production task IDs (sync gap). Rather than let SQLite raise
        // SQLITE_CONSTRAINT_FOREIGNKEY (which becomes a 500), we probe the
        // local table and silently null out the foreign key when not found.
        // task_title is preserved so the UI still shows context.
        try {
          new TasksRepository().findByIdIncludingLegacy(taskId);
          resolvedTaskId = taskId;
        } catch {
          logger.warn(
            `[AgentSessionsController] taskId "${taskId}" not found in local tasks table — ` +
              'creating agent session with task_id=null; task_title will be preserved.',
          );
          resolvedTaskId = null;
        }
      }

      if (taskTitle !== undefined && taskTitle !== null && typeof taskTitle !== 'string') {
        throw AppError.badRequest('taskTitle must be a string');
      }

      // C1 — MCP role: optional slug that scopes the session to a subset of MCP tools.
      // Resolved at create time (init-time gate); unknown/invalid role → 400, no session.
      const mcpRoleRaw = body.mcpRole;
      if (mcpRoleRaw !== undefined && mcpRoleRaw !== null && typeof mcpRoleRaw !== 'string') {
        throw AppError.badRequest('mcpRole must be a string or null');
      }

      let resolvedMcpRole: string | null = null;
      let mcpAllowedToolsJson: string | null = null;
      let mcpRoleConfig:
        | { role: string; mcpServers: Record<string, unknown>; allowedToolsJson: string }
        | undefined;

      if (typeof mcpRoleRaw === 'string' && mcpRoleRaw.trim() !== '') {
        const roleSlug = mcpRoleRaw.trim();
        // resolveMcpRole throws AppError 400 on invalid slug, missing file, or bad JSON.
        const roleFile = resolveMcpRole(roleSlug);
        resolvedMcpRole = roleSlug;

        // Build a per-server allowedTools map for persistence and SDK passthrough.
        const allowedToolsMap: Record<string, string[]> = {};
        for (const [serverName, serverCfg] of Object.entries(roleFile.mcpServers)) {
          if (Array.isArray(serverCfg?.allowedTools)) {
            allowedToolsMap[serverName] = serverCfg.allowedTools as string[];
          }
        }
        mcpAllowedToolsJson = JSON.stringify(allowedToolsMap);
        mcpRoleConfig = {
          role: roleSlug,
          mcpServers: roleFile.mcpServers as Record<string, unknown>,
          allowedToolsJson: mcpAllowedToolsJson,
        };
      }

      // projectId: optional in body. Explicit `null` is honored (intentional
      // "unassigned"). When the client omits the field entirely, fall back to
      // cwd-prefix lookup against the projects table (longest match wins,
      // archived projects skipped).
      const expandedCwd = canonicalWorkspaceDirectory(expandHome(cwd));
      assertWorkspaceAccess();

      if (typeof body.branch === 'string' && body.branch.trim() && body.isolateWorktree !== true) {
        const pathProject = new ProjectsRepository().findByCwdPrefix(expandedCwd);
        if (pathProject?.ownerUserId != null) requireWorkspaceProject(pathProject.id, projectUserId, true);
      }

      // Optional branch checkout before starting the session.
      const branchParam = body.branch;
      const stashParam = body.stash;
      const createBranchParam = body.createBranch;
      const isolateWorktree = body.isolateWorktree === true;
      if (!isolateWorktree && typeof branchParam === 'string' && branchParam.trim() !== '') {
        // Only checkout when requested branch differs from current HEAD.
        const currentBranch = (() => {
          try {
            const info = probeVcs(expandedCwd);
            return info?.vcsBranch ?? null;
          } catch {
            return null;
          }
        })();
        if (currentBranch !== branchParam.trim()) {
          const stashMode: 'none' | 'stash' | 'discard' =
            stashParam === 'stash'
              ? 'stash'
              : stashParam === 'discard'
                ? 'discard'
                : 'none';
          const checkoutResult = gitCheckout(expandedCwd, branchParam.trim(), {
            stash: stashMode,
            createBranch: createBranchParam === true,
          });
          if (!checkoutResult.ok) {
            res.status(409).json({ error: checkoutResult.stderr });
            return;
          }
        }
      }

      // OCU-17 (#1058) — isolated worktree. When requested, create a git
      // worktree in the project dir FIRST, then run the session with the
      // worktree dir as its cwd so agent edits land in the isolated checkout
      // instead of the main one. createWorktree throws AppError on failure, so
      // a non-git dir surfaces a clean 4xx/5xx before any session row exists.
      let sessionCwd = expandedCwd;
      let worktreeMeta: { name: string; path: string; branch: string | null } | null = null;
      if (isolateWorktree) {
        const worktreeNameRaw = body.worktreeName;
        if (
          worktreeNameRaw !== undefined &&
          worktreeNameRaw !== null &&
          typeof worktreeNameRaw !== 'string'
        ) {
          throw AppError.badRequest('worktreeName must be a string');
        }
        if (!opencodeClient.isReady && !(await opencodeClient.ensureReady())) {
          throw AppError.badRequest(
            `Opencode engine is not ready (${opencodeClient.statusMessage}) — cannot create a worktree`,
          );
        }
        assertWorkspaceAccess();
        if (projectId && new ProjectsRepository().findById(projectId)?.ownerUserId != null) {
          const pending = repo.insert({ agentKind: '' as AgentKind, taskId: null, name: 'Preparing isolated workspace', cwd: expandedCwd, projectId, ownerUserId: projectUserId });
          privateSetupSessionId = pending.id;
        }
        const created = await opencodeClient.createWorktree(expandedCwd, {
          name: typeof worktreeNameRaw === 'string' ? worktreeNameRaw : undefined,
          ...(typeof branchParam === 'string' && branchParam.trim() !== '' ? { base: branchParam.trim() } : {}),
        });
        if (privateSetupSessionId) repo.setWorktree(privateSetupSessionId, { name: created.name, path: created.directory, branch: created.branch ?? null });
        // The actual engine removal uses --force. Retain a closed, owned authorization
        // anchor after revocation/error rather than deleting possibly changed workspace files.
        assertWorkspaceAccess();
        sessionCwd = created.directory;
        worktreeMeta = {
          name: created.name,
          path: created.directory,
          branch: created.branch ?? null,
        };
      }

      // The shipping desktop talks to its loopback API and may not have a
      // locally resolvable bearer even after this Mac has been paired. A
      // personal Mac belongs to the one user represented by its pairing
      // history, including revoked devices. If history is empty or contains
      // more than one user, keep the session unowned instead of guessing.
      const ownerUserId = projectUserId ?? req.auth?.user.id ?? localOperatorUserId();

      const dto: CreateAgentSessionDto = {
        // OPC-#710: resolvedEngineAgentKind is '' for agent-less instant-create.
        // The AgentKind type accepts arbitrary strings; '' is persisted as the
        // agent_kind value and treated as "no agent selected yet" by the client.
        // #858: this is the ENGINE-resolvable name (agentConfig.ocAgent, falling
        // back to the config id) — never the raw agent_configs UUID.
        agentKind: resolvedEngineAgentKind as AgentKind,
        profileId: normalizedAgentId
          ? asRhythmProfileId(normalizedAgentId)
          : null,
        opencodeAgentId: resolvedEngineAgentKind
          ? asOpenCodeAgentId(resolvedEngineAgentKind)
          : null,
        taskId: resolvedTaskId,
        taskTitle: taskTitle != null ? (taskTitle as string) : null,
        // OCU-17 (#1058) — when isolating, cwd is the worktree dir so agent
        // edits land there; otherwise the requested project dir.
        cwd: sessionCwd,
        // OPC-#710: name defaults to '' for instant-create sessions.
        name: typeof name === 'string' ? name.trim() : '',
        projectId,
        modelMode: requestedModelMode,
        permissionMode,
        // This controller is the interactive, user-selected session surface.
        // Internal runners that stamp operational bypassPermissions create
        // rows through the repository and therefore fail closed at false.
        approvalBypassExplicit: permissionMode === 'bypassPermissions',
        // C1 — MCP role (null when no role was requested).
        mcpRole: resolvedMcpRole,
        mcpAllowedToolsJson,
        // Task D — resolved Anthropic account (null = engine default).
        anthropicAccountId: resolvedAccountId,
        anthropicAccountSource: resolvedAccountId ? (!requestedAccountId && !profileDefaultAnthropicAccountId ? 'router' : 'pinned') : null,
        openaiAccountId: resolvedOpenaiAccountId,
        openaiAccountSource: resolvedOpenaiAccountId ? (!requestedOpenaiAccountId && !profileDefaultOpenaiAccountId ? 'router' : 'pinned') : null,
        ownerUserId,
      };

      assertWorkspaceAccess();
      const session = repo.insert(dto);
      if (!requestedAccountId && !profileDefaultAnthropicAccountId) {
        markAutoAccountSession(session.id, 'anthropic');
      }
      if (!requestedOpenaiAccountId && !profileDefaultOpenaiAccountId) {
        markAutoAccountSession(session.id, 'openai');
      }

      // OCU-17 (#1058) — record the isolated worktree on the row so the payload
      // carries it and hard-delete can optionally clean it up later.
      if (worktreeMeta) {
        repo.setWorktree(session.id, worktreeMeta);
      }
      if (privateSetupSessionId) { repo.deleteById(privateSetupSessionId); privateSetupSessionId = null; }

      // #842 (tokens-02) — unscoped sessions are a visible deliberate
      // exception, not a silent default. Flag every unscoped (no mcpRole)
      // session with a warning carrying its #841 tool-surface estimate, so
      // "this session has full tool access" is discoverable from logs alone
      // without requiring a UI badge (AC1 accepts "UI badge and/or log
      // warning"). A role-scoped session never logs this warning.
      if (!resolvedMcpRole) {
        try {
          // Builtins-only floor estimate at create time (no engine round trip
          // for connected servers here — GET /agent-sessions/:id/tool-surface
          // gives the fuller, connected-servers-included total on demand).
          const unscopedSurface = estimateToolSurface({ mcpRole: null, connectedServerNames: [] });
          logger.warn(
            '[AgentSessionsController] session %s created unscoped (no mcpRole) — floor totalEstimatedTokens=%s (actual total is higher once connected MCP servers are counted; see GET /agent-sessions/%s/tool-surface)',
            session.id,
            unscopedSurface.totalEstimatedTokens,
            session.id,
          );
        } catch (err) {
          // Never let a reporting failure affect session creation.
          logger.warn(`[AgentSessionsController] #842 unscoped-session tool-surface logging failed: ${String(err)}`);
        }
      }

      // Issue #653: The previous #629 system-message seeding and the
      // agent-less ('__pending__') early-return branch are intentionally
      // removed. The new design (model-pick-first trigger bubble) requires
      // the client to pick an agent + model BEFORE creating the session,
      // and to deliver task context as an editable composer prefill — not
      // as a server-seeded system message. Sessions arrive at the WS
      // gateway fully resolved.

      // #746 — time the full create→stream-ready path to attribute latency.
      const _createT0 = Date.now();

      // Create an Opencode SDK session instead of spawning a PTY subprocess.
      // Try to auto-recover if the engine was disposed accidentally (e.g.,
      // PARENT_GONE watchdog raced against a request).
      if (!opencodeClient.isReady) {
        console.log(
          `[AgentSessionsController] Engine status="${opencodeClient.statusMessage}" — attempting auto-recovery for session ${session.id}`,
        );
        const tEnsure = Date.now();
        if (!(await opencodeClient.ensureReady())) {
          repo.markClosed(session.id);
          throw AppError.badRequest(
            `Opencode engine is not ready (${opencodeClient.statusMessage}) — check Settings to connect an AI account`,
          );
        }
        logger.info(`[Opencode][timing] ensureReady (recovery) took ${Date.now() - tEnsure}ms for session ${session.id}`);
        console.log(`[AgentSessionsController] Engine recovered — continuing session ${session.id} creation`);
      }

      // OPC-#710: name may be undefined/null for instant-create sessions.
      // C1: pass mcpRoleConfig so callers/tests can spy on the init-time allowlist;
      // the SDK itself doesn't have a per-session tool param (documented in service).
      const tSdkCreate = Date.now();
      const sessionTitle = typeof name === 'string' ? name.trim() : '';
      try { assertWorkspaceAccess(); } catch (error) { repo.markClosed(session.id); throw error; }
      const opencodeSession = await opencodeClient.createSession(
        sessionTitle,
        dto.cwd,
        mcpRoleConfig,
        undefined,
        undefined,
        undefined,
        permissionMode,
        taskScopeForSession(session),
      );
      logger.info(`[Opencode][timing] opencodeClient.createSession took ${Date.now() - tSdkCreate}ms for session ${session.id}`);
      // #1222 — check `.id` explicitly: createSession no longer returns a bare
      // `null` on failure, so a truthy `{ error }` object must not pass `!x`.
      if (!opencodeSession.id) {
        repo.markClosed(session.id);
        throw AppError.badRequest('Failed to create Opencode session — check your AI account is authorized');
      }

      try { assertWorkspaceAccess(); }
      catch (error) {
        repo.markClosed(session.id);
        // No SDK mapping or account routing has been published yet. Cleanup addresses only
        // the exact new SDK identity returned for this request, never a prior conversation.
        try { await opencodeClient.deleteSession(opencodeSession.id, dto.cwd); } catch { /* Retain the closed audit row. */ }
        throw error;
      }

      // Store the SDK session ID mapping so the WS gateway can route user input
      opencodeSessionMap.set(session.id, opencodeSession.id);

      // OPC-M1-5 — Persist the SDK session id on the DB row so resume() can
      // re-attach to the EXISTING SDK conversation rather than creating a new one.
      repo.setSdkSessionId(session.id, opencodeSession.id);

      // Task D — record the session→account routing in the accounts file so
      // the engine plugin resolves the right bearer token per request. Only
      // when an account resolved; null means "engine default", no routing entry.
      if (resolvedAccountId) {
        anthropicAccountsService.setRouting(opencodeSession.id, resolvedAccountId, {
          pinned: !!(requestedAccountId || profileDefaultAnthropicAccountId),
        });
      }
      if (resolvedOpenaiAccountId) {
        openaiAccountsService.setRouting(opencodeSession.id, resolvedOpenaiAccountId, {
          pinned: !!(requestedOpenaiAccountId || profileDefaultOpenaiAccountId),
        });
      }

      // Start streaming Opencode events through the WebSocket gateway.
      // Pass the cwd so the bridge can subscribe to /event with the right
      // directory filter (opencode only delivers session/message events
      // for sessions whose cwd matches the subscription's directory).
      const tStream = Date.now();
      try {
        await streamBridge.streamSession(session.id, opencodeSession.id, dto.cwd);
        logger.info(`[Opencode][timing] streamSession took ${Date.now() - tStream}ms for session ${session.id}`);
      } catch (err) {
        console.error(
          `[AgentSessionsController] Stream bridge error for session ${session.id}:`,
          err,
        );
      }

      logger.info(`[Opencode][timing] total create→stream-ready took ${Date.now() - _createT0}ms for session ${session.id}`);

      // Issue #653: the previous "auto-send initial prompt with task context"
      // path is removed. The client owns first-turn content (composer prefill
      // with task title + notes that the user can edit before hitting Enter).
      // The server no longer fabricates "I need help with: ..." prompts.

      try { assertWorkspaceAccess(); }
      catch (error) {
        repo.markClosed(session.id); opencodeSessionMap.delete(session.id);
        try { await opencodeClient.abortSession(opencodeSession.id, dto.cwd); } catch { /* Retain exact closed audit. */ }
        throw error;
      }

      // Re-read so every client receives the durable SDK identity (and any
      // worktree metadata) assigned during creation.
      res.status(201).json(repo.findById(session.id) ?? session);
    } catch (err) {
      if (privateSetupSessionId) repo.markClosed(privateSetupSessionId);
      next(err);
    }
  }

  async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = assertWorkspaceSessionCurrent(req.params.id, req);
      const assertCurrentAccess = (): void => { assertWorkspaceSessionCurrent(session.id, req); };
      const body = (req.body ?? {}) as Record<string, unknown>;

      const fields: {
        name?: string;
        profileId?: ReturnType<typeof asRhythmProfileId> | null;
        opencodeAgentId?: ReturnType<typeof asOpenCodeAgentId> | null;
        providerId?: string | null;
        modelId?: string | null;
        modelMode?: 'auto' | 'fixed';
        agentMode?: string | null;
        permissionMode?: PermissionMode;
        approvalBypassExplicit?: boolean;
        thinkingBudget?: number | null;
        fastMode?: boolean;
      } = {};

      // Auto (router) model mode. {modelMode:'auto'} keeps the stored
      // providerId/modelId as the fallback baseline; {modelMode:'fixed',
      // providerId, modelId} pins. providerId/modelId are validated below.
      if (body.modelMode !== undefined) {
        if (body.modelMode !== 'auto' && body.modelMode !== 'fixed') {
          throw AppError.badRequest("modelMode must be 'auto' or 'fixed'");
        }
        fields.modelMode = body.modelMode;
      }

      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || body.name.trim() === '') {
          throw AppError.badRequest('name must be a non-empty string');
        }
        fields.name = body.name.trim();
      }
      if (body.providerId !== undefined) {
        if (body.providerId !== null && typeof body.providerId !== 'string') {
          throw AppError.badRequest('providerId must be a string or null');
        }
        // Validate against the authed providers list. Null clears the override.
        if (typeof body.providerId === 'string') {
          const authed = await opencodeClient.listAuthedProviders();
          assertCurrentAccess();
          if (!authed.includes(body.providerId)) {
            throw AppError.badRequest(`provider not authenticated: '${body.providerId}'`);
          }
        }
        fields.providerId = body.providerId as string | null;
      }
      if (body.modelId !== undefined) {
        if (body.modelId !== null && typeof body.modelId !== 'string') {
          throw AppError.badRequest('modelId must be a string or null');
        }
        fields.modelId = body.modelId as string | null;
      }
      if (body.agentMode !== undefined) {
        if (body.agentMode !== null && typeof body.agentMode !== 'string') {
          throw AppError.badRequest('agentMode must be a string or null');
        }
        fields.agentMode = body.agentMode as string | null;
      }
      // Issue #611 — permission mode
      if (body.permissionMode !== undefined) {
        if (typeof body.permissionMode !== 'string' || !PERMISSION_MODES.includes(body.permissionMode as PermissionMode)) {
          throw AppError.badRequest(`permissionMode must be one of: ${PERMISSION_MODES.join(', ')}`);
        }
        fields.permissionMode = body.permissionMode as PermissionMode;
        // Ignore any caller-supplied marker. The server derives provenance
        // only from the validated interactive permission-mode selection.
        fields.approvalBypassExplicit =
          body.permissionMode === 'bypassPermissions';
      }

      // Issue #604 — reasoning budget + fast-mode
      if (body.thinkingBudget !== undefined) {
        if (body.thinkingBudget !== null && (typeof body.thinkingBudget !== 'number' || !Number.isInteger(body.thinkingBudget) || body.thinkingBudget < 0)) {
          throw AppError.badRequest('thinkingBudget must be a non-negative integer or null');
        }
        fields.thinkingBudget = body.thinkingBudget as number | null;
      }
      if (body.fastMode !== undefined) {
        if (typeof body.fastMode !== 'boolean') {
          throw AppError.badRequest('fastMode must be a boolean');
        }
        fields.fastMode = body.fastMode;
      }

      // The authoritative profile selector is the Rhythm profile id. Resolve
      // the corresponding OpenCode agent name server-side so the two identity
      // domains can never be accidentally interchanged by a client.
      if (body.profileId !== undefined) {
        if (body.profileId !== null && typeof body.profileId !== 'string') {
          throw AppError.badRequest('profileId must be a string or null');
        }
        if (body.profileId === null || body.profileId.trim() === '') {
          fields.profileId = null;
          fields.opencodeAgentId = null;
        } else {
          const profileId = normalizeAgentId(body.profileId);
          const agentConfig = new AgentConfigsRepository().getById(profileId);
          if (!agentConfig) {
            throw AppError.badRequest(`agent not configured: '${profileId}'`);
          }
          const blockReason = agentConfigExecutionBlockReason(agentConfig);
          if (blockReason) throw AppError.badRequest(blockReason);
          const opencodeAgentId =
            agentConfig.ocAgent && agentConfig.ocAgent.trim() !== ''
              ? agentConfig.ocAgent
              : profileId;
          fields.profileId = asRhythmProfileId(profileId);
          fields.opencodeAgentId = asOpenCodeAgentId(opencodeAgentId);
        }
      }

      // #1119 — persist an explicit mid-session profile switch so it survives
      // an app restart. Previously the Flutter agent-selector pill only sent
      // the choice per-turn on the WS `session.input` frame (ws_gateway.ts,
      // "never persisted" by OPC-M4-4 design) and never wrote it back to the
      // session row, so a restart's rehydrate always fell back to the row's
      // original (default) agent_kind. `agentId` here is the already-resolved
      // engine kind the Flutter picker sends (mirrors resolvedEngineAgentKind
      // from create/resume) — written as-is via the existing updateAgentKind
      // helper, same as the resume path (~line 1253). Empty/omitted is a
      // no-op so callers that don't touch the profile are unaffected.
      let requestedAgentKind: string | undefined;
      if (body.profileId === undefined && body.agentId !== undefined) {
        if (body.agentId !== null && typeof body.agentId !== 'string') {
          throw AppError.badRequest('agentId must be a string or null');
        }
        if (typeof body.agentId === 'string' && body.agentId.trim() !== '') {
          requestedAgentKind = body.agentId.trim();
        }
      }

      // Validate the proposed profile and mode together before any DB or SDK
      // mutation. A combined PATCH must not move a bypass chat to Reviewer.
      const nextPermissionMode = fields.permissionMode ?? session.permissionMode;
      const nextTaskScope = taskScopeForSession({
        ...session,
        profileId: fields.profileId !== undefined ? fields.profileId : session.profileId,
        opencodeAgentId: requestedAgentKind
          ? asOpenCodeAgentId(requestedAgentKind)
          : fields.opencodeAgentId !== undefined ? fields.opencodeAgentId : session.opencodeAgentId,
        agentKind: (requestedAgentKind ?? fields.opencodeAgentId ?? session.agentKind) as AgentKind,
      });
      if (nextTaskScope === 'reviewer' && nextPermissionMode === 'bypassPermissions') {
        throw AppError.badRequest('Org Reviewer cannot use bypassPermissions');
      }

      assertCurrentAccess();
      // Dual-account follow-up — switch the session's Claude account from the
      // header badge. Rejects null/unknown ids (clearing is not supported);
      // updates the routing file only when the SDK session already exists.
      if (body.anthropicAccountId !== undefined) {
        if (
          typeof body.anthropicAccountId !== 'string' ||
          body.anthropicAccountId.trim() === ''
        ) {
          throw AppError.badRequest('anthropicAccountId must be a non-empty string');
        }
        const accountId = body.anthropicAccountId;
        if (!anthropicAccountsService.getAccount(accountId)) {
          throw AppError.badRequest(`unknown anthropic account: '${accountId}'`);
        }
        // Explicit intent is durable even if the audit append fails; PATCH still returns the append error truthfully.
        assertCurrentAccess();
        repo.setAnthropicAccountId(session.id, accountId);
        repo.setAnthropicAccountSource(session.id, 'pinned');
        unmarkAutoAccountSession(session.id, 'anthropic');
        await new RouterGridAttemptsRepository().markPinned(session.id, 'anthropic', accountId);
        assertCurrentAccess();
        if (session.sdkSessionId) {
          anthropicAccountsService.setRouting(session.sdkSessionId, accountId, { pinned: true });
        }
      }

      // OpenAI sibling — switch the session's ChatGPT account (no engine restart:
      // the codex plugin re-reads the routing file per request).
      if (body.openaiAccountId !== undefined) {
        if (typeof body.openaiAccountId !== 'string' || body.openaiAccountId.trim() === '') {
          throw AppError.badRequest('openaiAccountId must be a non-empty string');
        }
        const accountId = body.openaiAccountId;
        if (!openaiAccountsService.getAccount(accountId)) {
          throw AppError.badRequest(`unknown openai account: '${accountId}'`);
        }
        assertCurrentAccess();
        repo.setOpenaiAccountId(session.id, accountId);
        repo.setOpenaiAccountSource(session.id, 'pinned');
        unmarkAutoAccountSession(session.id, 'openai');
        await new RouterGridAttemptsRepository().markPinned(session.id, 'openai', accountId);
        assertCurrentAccess();
        if (session.sdkSessionId) {
          openaiAccountsService.setRouting(session.sdkSessionId, accountId, { pinned: true });
        }
      }

      assertCurrentAccess();
      // Issue #601 — archive / unarchive via PATCH { archived: boolean }
      if (body.archived !== undefined) {
        if (typeof body.archived !== 'boolean') {
          throw AppError.badRequest('archived must be a boolean');
        }
        if (
          session.sdkSessionId &&
          typeof opencodeClient.updateSessionCatalogMetadata === 'function' &&
          !(await opencodeClient.updateSessionCatalogMetadata(
            session.sdkSessionId,
            { archived: body.archived },
          ))
        ) {
          throw new AppError(
            502,
            'SESSION_CATALOG_SYNC_FAILED',
            'OpenCode rejected the session archive update',
          );
        }
        assertCurrentAccess();
        const updated = repo.setArchived(session.id, body.archived);
        if (updated) broadcastSessionUpdated(updated);
        res.json(updated ?? repo.findById(session.id)!);
        return;
      }

      if (
        fields.name !== undefined &&
        session.sdkSessionId &&
        typeof opencodeClient.updateSessionCatalogMetadata === 'function' &&
        !(await opencodeClient.updateSessionCatalogMetadata(
          session.sdkSessionId,
          { title: fields.name },
        ))
      ) {
        throw new AppError(
          502,
          'SESSION_CATALOG_SYNC_FAILED',
          'OpenCode rejected the session rename',
        );
      }
      assertCurrentAccess();
      if (
        (fields.permissionMode !== undefined || fields.profileId !== undefined || requestedAgentKind !== undefined) &&
        session.sdkSessionId &&
        !(await opencodeClient.updateSessionPermissionMode(
          session.sdkSessionId,
          nextPermissionMode,
          nextTaskScope,
        ))
      ) {
        throw new AppError(
          502,
          'SESSION_PERMISSION_SYNC_FAILED',
          'OpenCode rejected the session permission-mode update',
        );
      }
      assertCurrentAccess();
      if (requestedAgentKind !== undefined) repo.updateAgentKind(session.id, requestedAgentKind);
      repo.updateFields(session.id, fields);
      const updated = repo.findById(session.id)!;
      broadcastSessionUpdated(updated);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  }

  // M3-4: return a session's working-tree diff via the typed getSessionDiff
  // wrapper (OPC-M1-1). The duck-typed probe that always returned [] has been
  // replaced — getSessionDiff calls the real SDK method.
  //
  // #743 — When the local row does not exist (session not yet persisted, e.g.
  // during a race between child session creation and the first diff poll), return
  // an empty list with a debug log instead of raising AppError.notFound(). This
  // stops the flood of ERROR-level NOT_FOUND logs while the child row is being
  // upserted by the stream bridge. The Flutter client already has diff-backoff
  // logic when the first poll returns [].
  async getDiff(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) {
        // Unknown session id — return empty list without ERROR flood.
        logger.info(
          `[AgentSessionsController] getDiff: session ${req.params.id} not found in local store — returning []`,
        );
        res.json([]);
        return;
      }
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        res.json([]);
        return;
      }
      const diff = await opencodeClient.getSessionDiff(opencodeId);
      res.json(diff);
    } catch (err) {
      next(err);
    }
  }

  // M3-6 / #608: respond to a permission prompt forwarded by the SDK.
  async respondPermission(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        throw AppError.badRequest('Session has no SDK mapping for permission.');
      }
      // OCU-01 (#1042) — accept allow|always|deny (legacy accept/deny still
      // honored for older Flutter builds). Map to the engine's modern
      // once|always|reject reply vocabulary.
      const decision = req.params.decision as string;
      const replyMap: Record<string, 'once' | 'always' | 'reject'> = {
        allow: 'once',
        accept: 'once',
        always: 'always',
        deny: 'reject',
      };
      const reply = replyMap[decision];
      if (!reply) {
        throw AppError.badRequest('decision must be allow, always, or deny');
      }
      const permissionId = req.params.permissionId;
      const message =
        typeof (req.body as Record<string, unknown> | undefined)?.message === 'string'
          ? ((req.body as Record<string, unknown>).message as string)
          : undefined;

      // Forward to the engine's modern /permission/:id/reply endpoint (falls
      // back to the deprecated per-session route only on a 404).
      const ok = await opencodeClient.replyToPermission(
        permissionId,
        reply,
        message,
        session.cwd,
        opencodeId,
      );

      if (!ok) {
        throw AppError.notFound('Permission request');
      }

      // Keep legacy clients on the same cleanup/dedup path as the canonical
      // reply route so pending metadata is preserved in the broadcast.
      streamBridge.markPermissionReplied(session.id, permissionId);

      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  async listPendingPermissions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const sdkSessionId = resolveSdkSessionId(session);
      if (!sdkSessionId) throw AppError.badRequest('Session has no SDK mapping for permission.');
      const qualificationTransport = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST !== undefined ||
        process.env.RHYTHM_QUALIFICATION_SANDBOX === '1';
      const generation = opencodeClient.catalogGeneration;
      if (qualificationTransport && !opencodeClient.hasOwnedEngine) {
        res.status(503).json({ error: 'Opencode engine not ready' });
        return;
      }
      const scope = { ownerUserId: session.ownerUserId, cwd: session.cwd, sdkSessionId };
      const pending = await opencodeClient.listPermissions(session.cwd);
      if (qualificationTransport) {
        // A restarted engine can reuse its port. Neither its predecessor's
        // pending rows nor an unavailable read is an authoritative empty list.
        const current = repo.findById(session.id);
        if (!current || current.ownerUserId !== scope.ownerUserId) throw AppError.notFound('AgentSession');
        if (!opencodeClient.hasOwnedEngine || opencodeClient.catalogGeneration !== generation ||
            current.cwd !== scope.cwd || resolveSdkSessionId(current) !== scope.sdkSessionId) {
          res.status(503).json({ error: 'Opencode engine not ready' });
          return;
        }
      }
      const createdAt = new Date().toISOString();
      res.json(
        pending
          .filter((permission) => permission.sessionID === sdkSessionId)
          .map((permission) => ({
            sessionId: session.id,
            permissionID: permission.id,
            directory: session.cwd,
            tool: permission.permission ?? '',
            patterns: permission.patterns ?? [],
            title: permission.title ?? permission.permission ?? '',
            createdAt,
          })),
      );
    } catch (err) {
      next(err);
    }
  }

  async replyPermission(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const sdkSessionId = resolveSdkSessionId(session);
      if (!sdkSessionId) throw AppError.badRequest('Session has no SDK mapping for permission.');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const reply = body.reply;
      if (reply !== 'once' && reply !== 'always' && reply !== 'reject') {
        throw AppError.badRequest('reply must be once, always, or reject');
      }
      const message = typeof body.message === 'string' ? body.message : undefined;
      const permissionID = req.params.permissionID;
      const ok = await opencodeClient.replyToPermission(
        permissionID,
        reply,
        message,
        session.cwd,
        sdkSessionId,
      );
      if (!ok) throw AppError.notFound('Permission request');
      streamBridge.markPermissionReplied(session.id, permissionID);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  /**
   * Answer (or dismiss) a pending `question` (AskUserQuestion) tool call.
   *
   * POST /agent-sessions/:id/question/:callId/:action  (action = reply | reject)
   *   reply body: { answers: string[][] }  — one string[] per question.
   *
   * The client only knows the tool `callId` it rendered; we resolve it to the
   * opencode `requestId` (the `que_…` id) via the stream bridge's pending-question
   * map, falling back to GET /question if the map was lost (server restart).
   * Then we POST to opencode's /question/{requestId}/{action}. Without this the
   * question tool stays status:running forever and the session hangs.
   */
  async respondQuestion(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const action = req.params.action;
      if (action !== 'reply' && action !== 'reject') {
        throw AppError.badRequest('action must be reply or reject');
      }
      const callId = req.params.callId;

      // Resolve the tool callId → opencode requestId.
      let pending = streamBridge.getPendingQuestionByCallId(session.id, callId);
      if (!pending) {
        // Fallback: the bridge map was lost (e.g. restart). Ask opencode.
        const list = await opencodeClient.listQuestions(session.cwd);
        const match = list.find((q) => q.tool?.callID === callId);
        if (match) {
          pending = {
            requestId: match.id,
            callId,
            sdkSessionId: match.sessionID,
            questions: [],
          };
        }
      }
      if (!pending) {
        throw AppError.notFound('No pending question for that callId');
      }

      let ok: boolean;
      if (action === 'reply') {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const answers = body.answers;
        if (
          !Array.isArray(answers) ||
          !answers.every(
            (a) => Array.isArray(a) && a.every((s) => typeof s === 'string'),
          )
        ) {
          throw AppError.badRequest('answers must be a string[][]');
        }
        ok = await opencodeClient.replyToQuestion(
          pending.requestId,
          answers as string[][],
          session.cwd,
        );
      } else {
        ok = await opencodeClient.rejectQuestion(pending.requestId, session.cwd);
      }

      // Clear locally + broadcast resolution (the question.replied/rejected
      // event will also fire, but this keeps every client snappy and idempotent).
      streamBridge.clearPendingQuestion(session.id, pending.requestId);
      const { broadcast } = await import('../services/ws_gateway');
      broadcast({
        v: 1,
        type: 'question.resolved',
        sessionId: session.id,
        requestId: pending.requestId,
        rejected: action === 'reject',
      });

      if (!ok) {
        console.warn(
          `[AgentSessionsController] respondQuestion: opencode returned false for session ${session.id}`,
        );
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  // M2-4: cancel an in-flight turn for a session.
  async cancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        throw AppError.badRequest('Session has no active SDK mapping; cannot cancel.');
      }
      const ok = await opencodeClient.abortSession(opencodeId, session.cwd);
      if (!ok) {
        throw AppError.badRequest('Cancel failed at the SDK level.');
      }
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  remove(req: Request, res: Response, next: NextFunction): void {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');

      // Stop any streaming for this session, clean up the SDK mapping, and mark it closed
      streamBridge.stopStream(session.id);
      opencodeSessionMap.delete(session.id);
      repo.markClosed(session.id);

      // Issue #605 — broadcast the status change so live clients update without polling.
      const closed = repo.findById(session.id);
      if (closed) broadcastSessionUpdated(closed);

      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  /**
   * Hard-delete a session row plus its messages (cascade). This is the
   * "clear from history" action — distinct from `remove`, which only flips
   * status to closed. See #598 follow-up; archive lives at #601.
   */
  async destroy(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const deletionDb = getDb();
      const deletionMode = env.dbClient;
      const deletionActor = workspaceProjectActorId(req);
      // Status/title/updatedAt can legitimately advance during the SDK await.
      // Identity, ownership and destructive path inputs cannot be rebased.
      const deletionAnchor = (row: AgentSession): string => JSON.stringify([
        row.id, row.sdkSessionId, row.ownerUserId, row.projectId, row.cwd,
        row.worktreePath, row.createdAt, row.parentSessionId,
      ]);
      const anchors = new Map([session, ...repo.listDescendantsDeepestFirst(session.id)]
        .map(row => [row.id, deletionAnchor(row)]));
      const assertArtifactAnchors = (): void => {
        if (env.dbClient !== deletionMode || getDb() !== deletionDb || workspaceProjectActorId(req) !== deletionActor) throw AppError.notFound('AgentSession');
        const current = repo.findById(session.id);
        if (!current || !canReadWorkspaceSession(current, deletionActor)) throw AppError.notFound('AgentSession');
        // SDK deletion is recursive. A missing/replaced/reparented row cannot
        // authorize another effect using its previously captured file paths.
        const rows = [current, ...repo.listDescendantsDeepestFirst(session.id)];
        if (rows.length !== anchors.size || rows.some(row => anchors.get(row.id) !== deletionAnchor(row))) throw AppError.notFound('AgentSession');
        for (const row of rows) repo.assertPrivateArtifactDeletionAllowed(row.id);
      };
      assertArtifactAnchors();

      const removeWorktreeFlag =
        (req.query.removeWorktree === 'true') ||
        ((req.body as Record<string, unknown> | undefined)?.removeWorktree === true);
      const retainsPrivateWorktree = [session, ...repo.listDescendantsDeepestFirst(session.id).filter(child => child.ownerUserId === session.ownerUserId)].some(row =>
        row.worktreePath && row.projectId && new ProjectsRepository().findById(row.projectId)?.ownerUserId != null);
      if (retainsPrivateWorktree && !removeWorktreeFlag) throw AppError.conflict('Remove the isolated workspace before deleting its private session');
      streamBridge.stopStream(session.id);


      // #1048 (OCU-07) — hard delete also removes the engine-side session so
      // messages/parts/snapshots don't leak forever. Engine delete is recursive
      // over child sessions, so this one call cleans the whole tree. Best-effort
      // and 404-tolerant: a failure here must never block clearing the local row
      // (soft delete / `remove` intentionally does NOT do this). Resolve the SDK
      // id before deleting the local row (deleteById does not touch it, but the
      // ordering keeps the read explicit).
      const sdkSessionId = resolveSdkSessionId(session);
      if (sdkSessionId) {
        try {
          await opencodeClient.deleteSession(sdkSessionId, session.cwd);
        } catch (err) {
          logger.warn(
            `[AgentSessionsController] destroy: engine session delete failed for ${session.id} (${sdkSessionId}) — continuing local delete: ${String(err)}`,
          );
        }
      }

      assertArtifactAnchors();
      // OCU-17 (#1058) — destructive cleanup remains opt-in. Delete the engine
      // session while its cwd still exists, then remove the linked worktree.
      // A failed worktree removal retains the local row and metadata for retry.
      if (removeWorktreeFlag && session.worktreePath) {
        const projectDir = resolveWorktreeEngineDirectory(session)!;
        assertArtifactAnchors();
        const ok = await opencodeClient.removeWorktree(projectDir, session.worktreePath);
        assertArtifactAnchors();
        if (!ok) throw new AppError(502, 'WORKTREE_REMOVE_FAILED', 'engine failed to remove worktree');
      }

      // The engine delete above is recursive, so the local rows of that tree must go too:
      // parent_session_id is ON DELETE SET NULL, and a surviving child would resurface as an
      // orphan root with no engine session. Owner-checked: only rows owned exactly like the
      // deleted session are removed; another owner's row is never deleted on this request.
      const descendants = repo.listDescendantsDeepestFirst(session.id)
        .filter((child) => child.ownerUserId === session.ownerUserId);
      if (removeWorktreeFlag) {
        for (const child of descendants) {
          if (!child.worktreePath) continue;
          assertArtifactAnchors();
          const ok = await opencodeClient.removeWorktree(resolveWorktreeEngineDirectory(child)!, child.worktreePath);
          assertArtifactAnchors();
          if (!ok) throw new AppError(502, 'WORKTREE_REMOVE_FAILED', 'engine failed to remove a child worktree');
        }
      }
      assertArtifactAnchors();
      // Memory receipts/provenance have no FK to agent_sessions; remove them with each row.
      const forgetMemory = (id: string) => {
        new AgentSessionMemoryProvenanceRepository().deleteBySession(id);
        new AgentMemoryTurnReceiptsRepository().deleteBySession(id);
      };
      for (const child of descendants) {
        streamBridge.stopStream(child.id);
        opencodeSessionMap.delete(child.id);
        forgetMemory(child.id);
        if (repo.deleteById(child.id) > 0) broadcastSessionRemoved(child.id, child);
      }

      opencodeSessionMap.delete(session.id);
      forgetMemory(session.id);
      const changes = repo.deleteById(session.id);
      if (changes === 0) throw AppError.notFound('AgentSession');

      // Issue #605 — broadcast row removal so live clients drop it from their cache.
      broadcastSessionRemoved(session.id, session);

      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  /**
   * OCU-18 (#1059) — reset an isolated session's worktree branch back to the
   * primary default branch. 400 when the session isn't isolated (no
   * worktreePath). Resolves the project directory the same way `destroy`'s
   * worktree cleanup does (session.projectId's cwd, falling back to the
   * worktree path itself for an unlinked project).
   */
  async resetWorktree(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      if (!session.worktreePath) {
        throw AppError.badRequest('Session is not running in an isolated worktree');
      }
      const projectDir = resolveWorktreeEngineDirectory(session)!;
      const ok = await opencodeClient.resetWorktree(projectDir, session.worktreePath);
      if (!ok) return next(new AppError(502, 'WORKTREE_RESET_FAILED', 'engine failed to reset worktree'));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }

  /**
   * OCU-18 (#1059) — remove an isolated session's git worktree. Clears the
   * worktree metadata from the session row (badge disappears) but does NOT
   * delete the session itself — that is the separate hard-delete flow (see
   * `destroy`'s `removeWorktree` flag for the delete-session-and-cleanup path).
   */
  async removeWorktree(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      if (!session.worktreePath) {
        throw AppError.badRequest('Session is not running in an isolated worktree');
      }
      const projectDir = resolveWorktreeEngineDirectory(session)!;
      const ok = await opencodeClient.removeWorktree(projectDir, session.worktreePath);
      if (!ok) return next(new AppError(502, 'WORKTREE_REMOVE_FAILED', 'engine failed to remove worktree'));
      repo.clearWorktree(session.id);
      const updated = repo.findById(session.id)!;
      broadcastSessionUpdated(updated);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  }

  /**
   * #1577 — POST /agent-sessions/:id/prompt
   *
   * Push a prompt into an EXISTING session, exactly as if it had been typed
   * into the app composer. Until this existed the only way in was the WS
   * gateway, which only the desktop UI drives: `POST /agent-sessions` creates
   * a new session, `/:id/resume` takes no prompt, and `/message-threads` is
   * the human messaging system. So an external caller could spawn children
   * under an orchestrator but could not instruct the orchestrator itself.
   *
   * Local agent server only (:4001). The engine, the session map and the
   * SQLite session rows are all in this process — production (api.vcrcapps.com,
   * behind Cloudflare) holds none of them, so there is nothing for a
   * Cloudflare-side route to prompt.
   *
   * Implementation: delegate to `handleInputFrame`, the WS gateway's own
   * `session.input` handler, with a shim that captures the error frames it
   * would have written back to a socket. That handler is ~400 lines of
   * per-turn behaviour — profile scope, MCP/skill allowlists, model
   * resolution, auto-resume, memory/skill prefaces, experiment enrollment.
   * Re-implementing any of it here would guarantee the two paths drift.
   *
   * AUTH: intentionally flat. Any session is promptable by any holder of the
   * Rhythm API key; there is no parentage check, because the main use case is
   * a caller prompting a session it did not create. The audit row below is
   * the compensating control — see the table comment in migrations.ts.
   *
   * 202 on accept (the turn is enqueued, not finished).
   */
  async prompt(req: Request, res: Response, next: NextFunction): Promise<void> {
    const audit = new AgentPromptInjectionsRepository();
    let auditId: number | null = null;
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');

      const body = (req.body ?? {}) as Record<string, unknown>;
      const isMcp = Object.prototype.hasOwnProperty.call(body, 'trustedCall');
      let args = body;
      let callerSdkSessionId: string | null = null;
      let callerSessionId: string | null = null;
      if (isMcp) {
        let verified;
        try {
          verified = await verifyTrustedMcpCall(body.trustedCall, 'rhythm_prompt_session');
        } catch {
          throw new AppError(403, 'FORBIDDEN', 'Invalid trusted MCP call');
        }
        args = verified.arguments;
        if (args.sessionId !== session.id) {
          throw new AppError(403, 'FORBIDDEN', 'Trusted MCP target mismatch');
        }
        callerSdkSessionId = verified.context.sdkSessionId;
        callerSessionId = resolveCallerSessionId({ callerSdkSessionId }) || null;
      }
      // ponytail: the target's stored profile always applies, including on signed MCP calls.
      if (Object.prototype.hasOwnProperty.call(args, 'agent') ||
          Object.prototype.hasOwnProperty.call(body, 'agent')) {
        throw AppError.badRequest('agent override is not supported for existing sessions');
      }
      const text = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!text) throw AppError.badRequest('prompt is required in the request body');

      auditId = audit.record({
        targetSessionId: session.id,
        callerSessionId,
        callerSdkSessionId,
        callerUserId: req.auth?.user.id ?? null,
        source: isMcp ? 'mcp' : 'http',
        prompt: text,
      });

      // ponytail: capture the gateway's error frames instead of duplicating
      // its logic. handleInputFrame only ever writes `{type:'error'}` frames.
      const errors: string[] = [];
      const socketShim = {
        send(raw: string): void {
          try {
            const frame = JSON.parse(raw) as { type?: string; message?: unknown };
            if (frame.type === 'error' && typeof frame.message === 'string') {
              errors.push(frame.message);
            }
          } catch {
            errors.push(raw);
          }
        },
      };

      await handleInputFrame(socketShim as unknown as Parameters<typeof handleInputFrame>[0], {
        type: 'session.input',
        id: session.id,
        data: text,
        // Optional per-turn passthroughs, same names the composer sends.
        ...(!isMcp && body.modelOverride ? { modelOverride: body.modelOverride } : {}),
        ...(!isMcp && body.thinking ? { thinking: body.thinking } : {}),
        ...(!isMcp && typeof body.fastMode === 'boolean' ? { fastMode: body.fastMode } : {}),
      }, { agent: session.profileId ?? undefined, origin: 'prompt_api', actorUserId: workspaceProjectActorId(req) });

      if (errors.length > 0) {
        audit.settle(auditId, false, errors[0]);
        throw new AppError(502, 'PROMPT_DISPATCH_FAILED', errors[0]);
      }

      audit.settle(auditId, true);
      logger.info(
        `[AgentSessionsController] prompt injected into session ${session.id} by ` +
          `${callerSessionId ?? callerSdkSessionId ?? 'unattributed caller'} (audit #${auditId})`,
      );
      res.status(202).json({
        sessionId: session.id,
        accepted: true,
        auditId,
      });
    } catch (err) {
      if (auditId !== null && !(err instanceof AppError && err.statusCode === 502)) {
        try {
          audit.settle(auditId, false, String(err));
        } catch {
          /* audit settle must never mask the original failure */
        }
      }
      next(err);
    }
  }

  /** #1577 — GET /agent-sessions/:id/prompt-log. Who prompted this session. */
  async promptLog(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const limitRaw = Number(req.query.limit);
      const injections = new AgentPromptInjectionsRepository().listForSession(
        session.id,
        Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50,
      );
      res.json({ sessionId: session.id, injections });
    } catch (err) {
      next(err);
    }
  }

  async resume(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');

      if (session.permissionMode === 'bypassPermissions' && isOrgReviewerSession(session)) {
        throw AppError.badRequest('Org Reviewer cannot resume with bypassPermissions');
      }

      // profileId is the authoritative Rhythm identity. agentId/agentKind are
      // retained as compatibility aliases for older desktop clients.
      const body = req.body as Record<string, unknown> | undefined ?? {};
      const requestedAgentId = (
        body.profileId ??
        body.agentId ??
        body.agentKind
      ) as string | undefined;
      if (requestedAgentId && typeof requestedAgentId === 'string') {
        if (body.agentKind && !body.agentId) {
          console.warn('[deprecated] agentKind is deprecated in resume body — use agentId instead');
        }
        const agentConfig = new AgentConfigsRepository().getById(requestedAgentId);
        if (!agentConfig) {
          throw AppError.badRequest(`agent not configured: '${requestedAgentId}'`);
        }
        const blockReason = agentConfigExecutionBlockReason(agentConfig);
        if (blockReason) {
          throw AppError.badRequest(blockReason);
        }
        // #858: mirror the create-path fix — persist the resolved ENGINE NAME
        // (ocAgent), not the raw agent_configs id, so a UUID-keyed profile
        // resumes with the same engine-resolvable agent_kind a fresh create
        // would produce. Falls back to the requested id when ocAgent is empty
        // (e.g. slug-keyed configs, or a profile agent_profile_sync hasn't
        // backfilled yet).
        const resolvedEngineAgentKind =
          agentConfig.ocAgent && agentConfig.ocAgent.trim() !== ''
            ? agentConfig.ocAgent
            : requestedAgentId;
        if (session.permissionMode === 'bypassPermissions' && isOrgReviewerSession({
          profileId: agentConfig.id,
          opencodeAgentId: resolvedEngineAgentKind,
        })) {
          throw AppError.badRequest('Org Reviewer cannot resume with bypassPermissions');
        }
        repo.updateFields(session.id, {
          profileId: asRhythmProfileId(agentConfig.id),
          opencodeAgentId: asOpenCodeAgentId(resolvedEngineAgentKind),
        });
      } else if (session.profileId || session.opencodeAgentId) {
        // A previously-created resumable session must not bypass a lock that
        // landed after it was created. agent_kind may hold either the profile
        // id or its resolved oc_agent name, so cover both representations.
        const configsRepo = new AgentConfigsRepository();
        const storedConfig =
          (session.profileId
            ? configsRepo.getById(session.profileId)
            : null) ??
          configsRepo.list().find(
            (config) => config.ocAgent === session.opencodeAgentId,
          );
        if (storedConfig) {
          const blockReason = agentConfigExecutionBlockReason(storedConfig);
          if (blockReason) throw AppError.badRequest(blockReason);
        }
      }

      // Resume may have just changed the stored profile identity above.
      const taskScopeSession = repo.findById(session.id) ?? session;
      const taskScope = isOrgReviewerSession(taskScopeSession) ? 'reviewer' : taskScopeForSession(taskScopeSession);

      if (session.status !== 'resumable' || !session.sessionToken) {
        throw AppError.badRequest(
          'Session is not resumable — status must be "resumable" and session_token must be present',
        );
      }

      // Auto-recover if the engine was disposed accidentally.
      if (!opencodeClient.isReady) {
        console.log(
          `[AgentSessionsController] Resume: engine status="${opencodeClient.statusMessage}" — attempting auto-recovery`,
        );
        if (!(await opencodeClient.ensureReady())) {
          throw AppError.badRequest(
            `Opencode engine is not ready (${opencodeClient.statusMessage})`,
          );
        }
      }

      // OPC-M1-5 — Real resume continuity: re-attach to the EXISTING SDK session
      // rather than creating a fresh one.
      //
      // Path 1 (happy path): sdk_session_id is set → verify the SDK session still
      //   exists via getSession → re-register in the session map → clear any error
      //   state → stream.
      // Path 2 (gone): SDK returns null → HTTP 410 naming the session. Client
      //   shows a "Start fresh" affordance; no session map entry is created.
      // Path 3 (legacy row with no sdk_session_id): fall back to the old create
      //   path so pre-migration sessions can still resume.

      assertWorkspaceSessionCurrent(session.id, req);
      let sdkSessionId: string;

      if (session.sdkSessionId) {
        // Path 1/2: attempt re-attach.
        const existingSession = await opencodeClient.getSession(session.sdkSessionId);
        assertWorkspaceSessionCurrent(session.id, req);

        if (!existingSession) {
          // Path 2: SDK session is gone.
          logger.warn(
            `[AgentSessionsController] resume: SDK session "${session.sdkSessionId}" no longer exists for local session ${session.id} ("${session.name}")`,
          );
          res.status(410).json({
            error: `SDK session "${session.name}" (${session.sdkSessionId}) no longer exists on the server. Use start-fresh to create a new session.`,
          });
          return;
        }

        // An old Reviewer SDK session can still carry native general/explore
        // allows. Append the Reviewer deny before exposing the reattached ID.
        if (taskScope === 'reviewer' && !(await opencodeClient.updateSessionPermissionMode(
          existingSession.id, session.permissionMode, taskScope,
        ))) {
          throw new AppError(502, 'SESSION_PERMISSION_SYNC_FAILED', 'Could not restore Org Reviewer task scope');
        }

        assertWorkspaceSessionCurrent(session.id, req);
        // Path 1: session still alive — re-attach.
        sdkSessionId = existingSession.id;
        logger.info(
          `[AgentSessionsController] resume: re-attaching to existing SDK session ${sdkSessionId} for local session ${session.id}`,
        );
      } else {
        // Path 3: legacy row (no sdk_session_id) — create a fresh SDK session to
        // maintain backward compatibility for sessions created before OPC-M1-5.
        logger.info(
          `[AgentSessionsController] resume: no sdk_session_id on session ${session.id} — creating fresh SDK session (legacy path)`,
        );
        const opencodeSession = await opencodeClient.createSession(
          session.name,
          session.cwd,
          undefined,
          undefined,
          undefined,
          undefined,
          session.permissionMode,
          taskScope,
        );
        // #1222 — check `.id` explicitly (see comment on the sibling create() path above).
        if (!opencodeSession.id) {
          throw AppError.badRequest('Failed to create Opencode session — check your AI account is authorized');
        }
        try { assertWorkspaceSessionCurrent(session.id, req); }
        catch (error) { try { await opencodeClient.deleteSession(opencodeSession.id, session.cwd); } catch { /* Retain exact failed setup. */ } throw error; }
        sdkSessionId = opencodeSession.id;
        // Persist for future resumes.
        repo.setSdkSessionId(session.id, sdkSessionId);
      }

      assertWorkspaceSessionCurrent(session.id, req);
      // Register in session map (both re-attach and legacy-create paths).
      opencodeSessionMap.set(session.id, sdkSessionId);

      // OPC-M1-4: clear persisted error status so errored sessions can resume cleanly.
      streamBridge.clearErrorStatus(session.id);

      // Start streaming Opencode events through the WebSocket gateway
      try {
        await streamBridge.streamSession(session.id, sdkSessionId, session.cwd);
      } catch (err) {
        console.error(`[AgentSessionsController] Stream bridge error for session ${session.id}:`, err);
      }

      try { assertWorkspaceSessionCurrent(session.id, req); } catch (error) { opencodeSessionMap.delete(session.id); streamBridge.stopStream(session.id); throw error; }
      repo.updateStatus(session.id, 'starting');
      const updated = repo.findById(session.id)!;
      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  }

  // OPC-M3-2: revert the session to a prior message (POST /:id/revert).
  async revert(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        throw AppError.badRequest('Session has no active SDK mapping; cannot revert.');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const messageId = body.messageId as string | undefined;
      if (!messageId || typeof messageId !== 'string') {
        throw AppError.badRequest('messageId is required in the request body');
      }
      const result = await opencodeClient.revertSession(opencodeId, messageId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }

  // OPC-M3-2: restore all reverted messages (POST /:id/unrevert).
  async unrevert(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        throw AppError.badRequest('Session has no active SDK mapping; cannot unrevert.');
      }
      const result = await opencodeClient.unrevertSession(opencodeId);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }

  // OPC-M3-3: trigger session compaction via POST /:id/summarize.
  async summarize(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        throw AppError.badRequest('Session has no active SDK mapping; cannot summarize.');
      }
      // session.summarize needs a model to write the summary. Resolve it the
      // same way a turn does (session's last model → agent default).
      const { resolveModelForSessionTurn } = await import(
        '../services/agent_model_resolver'
      );
      const model = await resolveModelForSessionTurn({
        agentId: session.agentKind,
        sessionProviderId: session.providerId,
        sessionModelId: session.modelId,
      });
      if (!model) {
        throw AppError.badRequest(
          'No model available to summarize this session — connect a provider or pick a model first.',
        );
      }
      await opencodeClient.summarizeSession(opencodeId, model, session.cwd);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }

  // OPC-M3-6: list child sessions via the typed listChildren wrapper.
  // Returns [] when there is no SDK mapping (same contract as getDiff).
  // The route is GET /:id/children — no auth is required at the route level
  // (agentLocal=true, same as all other agent-session routes).
  //
  // #861 — nested delegation: when this endpoint is called with a CHILD's own
  // SDK session id (grandchild lookup, e.g. parent → orchestrator → specialist),
  // `:id` will not match a local DB row because child/subagent sessions are
  // never persisted locally. In that case treat `:id` as already being a raw
  // SDK session id and call listChildren with it directly, instead of 404ing —
  // 404 is reserved for ids the SDK itself rejects (surfaced as a 502 below).
  async getChildren(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      let opencodeId: string | undefined;
      if (session) {
        opencodeId = resolveSdkSessionId(session);
        if (!opencodeId) {
          // No active SDK mapping — return empty array (same contract as getDiff).
          res.json([]);
          return;
        }
      } else {
        // No local row — assume `:id` is a child/grandchild SDK session id.
        opencodeId = req.params.id;
      }
      // #861 smoke fix: engine session reads are directory-scoped. Use the
      // local row's cwd when we have one; for nested hops (no local row) the
      // client passes the root session's cwd as ?cwd=.
      const queryCwd = (req.query as Record<string, unknown> | undefined)?.cwd;
      const directory =
        session?.cwd ??
        (typeof queryCwd === 'string' && queryCwd.trim() !== ''
          ? queryCwd
          : undefined);
      if (directory) requireWorkspacePathUse(directory, workspaceProjectActorId(req));
      await assertWorkspaceSdkRead(opencodeId, req);
      const children = await opencodeClient.listChildren(opencodeId, directory);
      await assertWorkspaceSdkRead(opencodeId, req);
      res.json(children);
    } catch (err) {
      next(err);
    }
  }

  // OPC-M3-6: get messages for a specific child session identified by its SDK
  // session id (GET /:id/children/:childSdkId/messages).
  //
  // The child's messages are fetched directly from the SDK via listMessages —
  // child sessions have no local DB row. The returned shape is the same
  // StructuredAgentSessionMessage-compatible format as M1-2 so the Flutter
  // client can reuse _rehydrateChatMessages / fromStructuredJson.
  //
  // Role mapping: SDK 'user' → 'input', SDK 'assistant' → 'output' (matches
  // the role convention used throughout the structured-message pipeline).
  //
  // #861 — nested delegation: `:id` here is only used to validate the parent
  // reference; the actual fetch always keys off `:childSdkId`. When `:id` is
  // itself a child/grandchild SDK session id (no local DB row — nested hop),
  // do not 404: children are never persisted locally by design, so absence of
  // a row is expected and not an error condition for this route.
  async getChildMessages(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { childSdkId } = req.params;
      // #861 smoke fix: directory-scoped read — resolve the cwd from the
      // parent's local row when `:id` is a local session id, else from the
      // client-provided ?cwd= (nested hop where `:id` is a raw SDK id).
      const parentRow = repo.findById(req.params.id);
      const queryCwd = (req.query as Record<string, unknown> | undefined)?.cwd;
      const directory =
        parentRow?.cwd ??
        (typeof queryCwd === 'string' && queryCwd.trim() !== ''
          ? queryCwd
          : undefined);
      if (directory) requireWorkspacePathUse(directory, workspaceProjectActorId(req));
      const parentSdkId = parentRow ? resolveSdkSessionId(parentRow) : req.params.id;
      if (!parentSdkId) throw AppError.notFound('AgentSession');
      await assertWorkspaceSdkRead(parentSdkId, req);
      await assertWorkspaceSdkRead(childSdkId, req, parentSdkId);
      const sdkMessages = await opencodeClient.listMessages(childSdkId, directory);
      await assertWorkspaceSdkRead(childSdkId, req, parentSdkId);
      // Map SDK Message[] → M1-2-compatible structured shape.
      const messages = sdkMessages.map((msg, idx) => {
        // SDK role 'user' → 'input', 'assistant' → 'output'
        const role: 'input' | 'output' = msg.info.role === 'user' ? 'input' : 'output';
        return {
          id: idx + 1,
          sessionId: `child-${childSdkId}`,
          role,
          rawText: '',
          strippedText: '',
          createdAt: msg.info.time?.created
            ? new Date(msg.info.time.created).toISOString()
            : new Date().toISOString(),
          sdkMessageId: msg.info.id,
          // Parts array passes through as-is (same shape as M1-2 parts_json).
          parts: msg.parts,
          tokens: null,
          cost: null,
        };
      });
      res.json({ messages });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Issue #862 — GET /:id/memory-provenance: "Memories used in this reply".
   *
   * Returns the LATEST turn's injected memory ids + originating vault note
   * paths for this session, e.g. `{ memoryIds: [...], notePaths: [...] }`.
   * `memoryIds: []` means the latest turn injected NO memories (an explicit,
   * meaningful state) — distinct from `recorded: false` (returned when no
   * turn has EVER been recorded for this session, e.g. memory injection is
   * disabled or the session predates this feature), so the desktop app can
   * render "no memories used" vs. "no data yet" correctly.
   */
  async getMemoryProvenance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const record = new AgentSessionMemoryProvenanceRepository().getLatest(req.params.id);
      if (!record) {
        res.json({ recorded: false, memoryIds: [], notePaths: [], items: [] });
        return;
      }
      res.json({
        recorded: true,
        memoryIds: record.memoryIds,
        notePaths: record.notePaths,
        items: record.items,
        semanticStatus: record.semanticStatus,
        semanticHitCount: record.semanticHitCount,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * #1576 S2 — GET /:id/model-provenance: which model(s) actually served this
   * session's steps, distinct from what was requested.
   */
  async getModelProvenance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      res.json(getModelProvenance(session.id, session.modelId));
    } catch (err) {
      next(err);
    }
  }

  // OPC-M3-5: get the session todo list (GET /:id/todo).
  async getTodo(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const opencodeId = resolveSdkSessionId(session);
      if (!opencodeId) {
        // No active SDK mapping — return empty array (same contract as getDiff).
        res.json([]);
        return;
      }
      // #861 smoke fix: directory-scoped read (session row always exists here).
      const todos = await opencodeClient.getTodo(opencodeId, session.cwd);
      res.json(todos);
    } catch (err) {
      next(err);
    }
  }

  async getMcpAppResource(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      if (Object.keys(req.query).length !== 0) {
        throw AppError.notFound('McpAppResource');
      }
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('McpAppResource');
      const sdkSessionId = resolveSdkSessionId(session);
      if (!sdkSessionId) throw AppError.notFound('McpAppResource');

      const resource = await opencodeClient.readSessionMcpAppResource(
        sdkSessionId,
        req.params.callId,
        session.cwd,
      );
      res.json(resource);
    } catch {
      next(AppError.notFound('McpAppResource'));
    }
  }

  async issueMcpAppCapability(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      if (
        Object.keys(req.query).length !== 0 ||
        !req.body ||
        typeof req.body !== 'object' ||
        Array.isArray(req.body) ||
        Object.keys(req.body as Record<string, unknown>).length !== 0
      ) {
        throw new McpAppCapabilityDenied();
      }
      const current = await resolveCurrentMcpAppBinding(
        req.params.id,
        req.params.callId,
      );
      const session = repo.findById(req.params.id);
      const sdkSessionId = session ? resolveSdkSessionId(session) : undefined;
      if (!session || !sdkSessionId) throw new McpAppCapabilityDenied();
      const engineProof = await opencodeClient.issueSessionMcpAppExecutionProof(
        sdkSessionId,
        req.params.callId,
        session.cwd,
      );
      const engineExpiresAt = Date.parse(engineProof.expiresAt);
      const expiresAt = Math.min(
        current.originExpiresAt,
        engineExpiresAt,
        Date.now() + 60_000,
      );
      if (!Number.isFinite(engineExpiresAt) || expiresAt <= Date.now()) {
        throw new McpAppCapabilityDenied();
      }
      const capability = mcpAppCapabilityBroker.issue({
        ...current,
        expiresAt,
        engineProof: engineProof.proof,
      });
      res.json({
        capability: capability.id,
        expiresAt: capability.expiresAt,
      });
    } catch {
      next(AppError.notFound('McpAppCapability'));
    }
  }

  async brokerMcpAppCapability(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (
        Object.keys(req.query).length !== 0 ||
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        Object.keys(body).some(
          (key) => !['capability', 'id', 'method', 'params'].includes(key),
        ) ||
        typeof body.capability !== 'string' ||
        typeof body.id !== 'string' ||
        (body.method !== 'host.next-gate' && body.method !== 'tools/call') ||
        !body.params ||
        typeof body.params !== 'object' ||
        Array.isArray(body.params)
      ) {
        throw new McpAppCapabilityDenied();
      }
      if (body.method === 'tools/call') {
        const params = body.params as Record<string, unknown>;
        if (
          Object.keys(params).some((key) => !['name', 'arguments'].includes(key)) ||
          typeof params.name !== 'string' ||
          !params.name ||
          !params.arguments ||
          typeof params.arguments !== 'object' ||
          Array.isArray(params.arguments)
        ) {
          throw new McpAppCapabilityDenied();
        }
      }

      // Reject malformed/replayed/cross-session requests before touching the
      // engine. The current persisted binding is read only after this gate.
      mcpAppCapabilityBroker.preflight(
        body.capability,
        body.id,
        req.params.id,
        req.params.callId,
      );
      const current = await resolveCurrentMcpAppBinding(
        req.params.id,
        req.params.callId,
      );
      const result = await mcpAppCapabilityBroker.consume(
        {
          capabilityId: body.capability,
          correlationId: body.id,
          binding: current,
          payload: { method: body.method, params: body.params },
        },
        async (_request, authority) => {
          if (body.method !== 'tools/call' || !authority.engineProof) {
            throw AppError.forbidden('MCP App execution requires authorization');
          }
          const session = repo.findById(req.params.id);
          const sdkSessionId = session ? resolveSdkSessionId(session) : undefined;
          if (!session || !sdkSessionId) throw new McpAppCapabilityDenied();
          const params = body.params as {
            name: string;
            arguments: Record<string, unknown>;
          };
          return opencodeClient.executeSessionMcpAppTool(
            sdkSessionId,
            req.params.callId,
            session.cwd,
            {
              proof: authority.engineProof,
              toolKey: params.name,
              arguments: params.arguments,
              requestId: body.id as string,
            },
          );
        },
      );
      res.json(result);
    } catch (error) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      next(AppError.notFound('McpAppCapability'));
    }
  }

  /**
   * #841 (tokens-01) — GET /agent-sessions/:id/tool-surface
   *
   * Computes and returns the estimated tool-surface cost (tool count +
   * chars/4-estimated schema tokens) for a session, broken down per MCP
   * server plus opencode builtins, plus a session total. Estimation source is
   * the session's OWN persisted scope (`mcp_role` / `mcp_allowed_tools_json`,
   * set at create time by #765/C1) — this reports what the session actually
   * was granted, not a live re-derivation. See
   * `services/tool_surface_estimator.ts` for why this is file-based rather
   * than a live per-tool-schema engine call.
   *
   * Logs exactly ONE structured line per call (no schema bodies — just the
   * counts/totals) so the report is auditable without bloating logs with the
   * very payload size the feature exists to measure.
   */
  async getToolSurface(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');

      let resolvedAllowedTools: Record<string, string[]> | null = null;
      if (session.mcpAllowedToolsJson) {
        try {
          resolvedAllowedTools = JSON.parse(session.mcpAllowedToolsJson) as Record<string, string[]>;
        } catch {
          resolvedAllowedTools = null;
        }
      }

      // Unscoped session: report against whatever MCP servers are actually
      // connected right now (best-effort; a stopped/not-ready engine yields
      // an empty connected list, so the report degrades to builtins-only
      // rather than throwing).
      let connectedServerNames: string[] = [];
      if (!session.mcpRole && !resolvedAllowedTools && opencodeClient.isReady) {
        try {
          const statusMap = await opencodeClient.listMcp();
          connectedServerNames = Object.keys(statusMap);
        } catch {
          connectedServerNames = [];
        }
      }

      const report = estimateToolSurface({
        mcpRole: session.mcpRole,
        resolvedAllowedTools,
        connectedServerNames,
      });

      logger.info(
        '[ToolSurface] session=%s mcpRole=%s servers=%s totalTools=%s totalEstimatedTokens=%s',
        session.id,
        session.mcpRole ?? '(unscoped)',
        report.servers.length,
        report.totalToolCount,
        report.totalEstimatedTokens,
      );

      res.json({
        sessionId: session.id,
        mcpRole: session.mcpRole,
        servers: report.servers,
        builtins: report.builtins,
        totalToolCount: report.totalToolCount,
        totalEstimatedTokens: report.totalEstimatedTokens,
      });
    } catch (err) {
      next(err);
    }
  }

  // OPC-M4-2: fork the session at the given message (POST /:id/fork).
  //
  // Flow:
  //   1. Look up the parent session and its SDK mapping.
  //   2. Call the typed forkSession wrapper (throws on SDK error).
  //   3. Insert a local DB row for the fork (name "<parent> (fork)", same cwd).
  //   4. Set sdk_session_id on the fork row + populate opencodeSessionMap.
  //   5. Register a stream for the fork.
  //   6. Copy parent messages up to and including the fork message.
  //   7. Return 201 with the new session row.
  //
  // Rollback: if the SDK call succeeds but any subsequent step throws, the
  // fork DB row (if created) is deleted so no orphan remains.
  async fork(req: Request, res: Response, next: NextFunction): Promise<void> {
    let forkLocalId: string | null = null;
    try {
      const parent = repo.findById(req.params.id);
      if (!parent) throw AppError.notFound('AgentSession');

      const parentSdkId = resolveSdkSessionId(parent);
      if (!parentSdkId) {
        throw AppError.badRequest('Session has no active SDK mapping; cannot fork.');
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const messageId = body.messageId as string | undefined;
      // messageId is required — the fork point must be explicit.
      if (!messageId || typeof messageId !== 'string') {
        throw AppError.badRequest('messageId is required in the request body');
      }

      // 1. Call SDK fork (throws on error → caught below, no row to rollback).
      const forkedSdkSession = await opencodeClient.forkSession(parentSdkId, messageId);
      if (!forkedSdkSession) {
        throw AppError.badRequest('forkSession returned no session — SDK may not support forking');
      }

      const currentParent = repo.findById(parent.id);
      if (!currentParent || !canReadWorkspaceSession(currentParent, workspaceProjectActorId(req))) {
        try { await opencodeClient.deleteSession(forkedSdkSession.id, parent.cwd); } catch { /* Retain exact failed fork for recovery. */ }
        throw AppError.notFound('AgentSession');
      }
      // 2. Insert local DB row.
      const forkDto = {
        agentKind: parent.agentKind,
        taskId: null,
        taskTitle: null,
        cwd: parent.cwd,
        name: `${parent.name} (fork)`,
        ownerUserId: parent.ownerUserId,
        projectId: parent.projectId ?? null,
        modelMode: parent.modelMode,
      };
      const forkSession = repo.insert(forkDto);
      forkLocalId = forkSession.id;

      // 3. Persist SDK session id on the fork row + register in session map.
      repo.setSdkSessionId(forkLocalId, forkedSdkSession.id);
      opencodeSessionMap.set(forkLocalId, forkedSdkSession.id);

      // 4. Start streaming for the fork session.
      try {
        await streamBridge.streamSession(forkLocalId, forkedSdkSession.id, parent.cwd);
      } catch (err) {
        logger.warn(`[AgentSessionsController] fork: stream bridge error for fork session ${forkLocalId}:`, err);
        // Non-fatal: streaming failure doesn't prevent the fork from being usable.
      }

      assertWorkspaceSessionCurrent(parent.id, req);
      // 5. Copy parent messages up to and including the fork message.
      //    Uses listBySessionStructured so parts_json is carried over intact.
      const parentMessages = messagesRepo.listBySessionStructured(parent.id, 500);
      for (const msg of parentMessages) {
        if (!msg.sdkMessageId) continue;
        const role = msg.role as 'output' | 'input' | 'system';
        const partsJson = JSON.stringify(msg.parts ?? []);
        const tokensJson = msg.tokens ? JSON.stringify(msg.tokens) : null;
        messagesRepo.upsertStructured(
          forkLocalId,
          msg.sdkMessageId,
          role,
          partsJson,
          tokensJson,
          msg.cost,
        );
        // Stop after the fork message (inclusive).
        if (msg.sdkMessageId === messageId) break;
      }

      // 6. Return 201 with the fork session row (re-fetch to get sdk_session_id populated).
      const updated = repo.findById(forkLocalId)!;
      res.status(201).json(updated);
    } catch (err) {
      // Rollback: remove the fork row if it was inserted before the error.
      if (forkLocalId) {
        try {
          streamBridge.stopStream(forkLocalId);
          opencodeSessionMap.delete(forkLocalId);
          repo.deleteById(forkLocalId);
        } catch (rollbackErr) {
          logger.warn(`[AgentSessionsController] fork rollback failed for ${forkLocalId}:`, rollbackErr);
        }
      }
      next(err);
    }
  }

  listMessages(req: Request, res: Response, next: NextFunction): void {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');

      // Preserve the legacy no-param window for deployed clients. New desktop
      // callers opt into smaller pages explicitly with limit=50.
      const limit = parseBoundedPositiveInt(req.query.limit, 200, 500);
      const before = parseBeforeCursor(req.query.before);

      // #999: the Session History transcript endpoint must send STRUCTURED
      // messages (tool calls, reasoning, step markers). listBySession() rebuilds
      // only text parts, so tool-using sessions rendered as "(empty message)".
      const page = messagesRepo.listBySessionStructuredPage(
        session.id,
        limit,
        before,
        {
          maxBytes: PAGE_BUDGET_BYTES,
          emptyPagedResponseBytes: serializedResponseBytes({
            messages: [],
            pageInfo: {
              nextCursor: null,
              hasMore: true,
            },
          }),
          emptyFinalResponseBytes: serializedResponseBytes({
            messages: [],
            pageInfo: {
              nextCursor: null,
              hasMore: false,
            },
          }),
        },
      );
      res.json({
        messages: page.messages,
        pageInfo: {
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  // ── File / find proxy (OCU-19 #1060) ───────────────────────────────────────
  //
  // Proxy the engine's find/file endpoints scoped to the session's directory
  // (worktree dir when isolated, else the base cwd). Path inputs are resolved
  // against that directory and REJECTED (400) if they escape it — a
  // path-traversal guard. Content responses are capped at ~2MB.

  /** Max relayed file-content payload — mirrors the issue's ~2MB cap. */
  private static readonly FILE_CONTENT_CAP_BYTES = 2 * 1024 * 1024;

  /**
   * Resolve the session's directory (worktree dir when isolated, else cwd) and
   * validate that `relPath` stays inside it. Returns the session's directory;
   * throws AppError(404) for an unknown session or AppError(400) on traversal.
   */
  private resolveSessionDir(sessionId: string, relPath?: string): string {
    const session = repo.findById(sessionId);
    if (!session) throw AppError.notFound('AgentSession');
    const dir = session.worktreePath ?? session.cwd;
    if (relPath !== undefined) {
      const resolved = path.resolve(dir, relPath);
      // containsReal canonicalizes both sides with realpath (fail-closed) so a
      // symlink living inside `dir` can't pass this check while pointing
      // outside it — see #1133.
      if (!containsReal(dir, resolved)) {
        throw new AppError(400, 'PATH_TRAVERSAL', `path '${relPath}' resolves outside the session directory`);
      }
    }
    return dir;
  }

  async findText(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      const pattern = String(req.query.pattern ?? '');
      if (!pattern) throw AppError.badRequest('pattern is required');
      res.json(await opencodeClient.findText(dir, pattern));
    } catch (err) {
      next(err);
    }
  }

  async findFiles(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      const query = String(req.query.query ?? '');
      if (!query) throw AppError.badRequest('query is required');
      const limitRaw = req.query.limit;
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
      const typeRaw = req.query.type;
      const type = typeRaw === 'file' || typeRaw === 'directory' ? typeRaw : undefined;
      res.json(await opencodeClient.findFiles(dir, query, { limit, type }));
    } catch (err) {
      next(err);
    }
  }

  async listFiles(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const relPath = typeof req.query.path === 'string' ? req.query.path : '.';
      const dir = this.resolveSessionDir(req.params.id, relPath);
      res.json(await opencodeClient.listFiles(dir, relPath));
    } catch (err) {
      next(err);
    }
  }

  async fileContent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!relPath) throw AppError.badRequest('path is required');
      const dir = this.resolveSessionDir(req.params.id, relPath);
      const content = await opencodeClient.readFileContent(dir, relPath);
      const resolvedPath = canonicalize(path.resolve(dir, relPath));
      if (!containsReal(dir, resolvedPath)) {
        throw new AppError(400, 'PATH_TRAVERSAL', `path '${relPath}' resolves outside the session directory`);
      }
      const response = {
        ...(content && typeof content === 'object' ? content : { content }),
        resolvedPath,
      };
      // 2MB cap on the relayed payload (defensive — the engine may return a
      // large file; a hard cap keeps the api_server response bounded).
      const size = Buffer.byteLength(JSON.stringify(response), 'utf8');
      if (size > AgentSessionsController.FILE_CONTENT_CAP_BYTES) {
        throw new AppError(413, 'PAYLOAD_TOO_LARGE', `file content exceeds the ${AgentSessionsController.FILE_CONTENT_CAP_BYTES}-byte cap`);
      }
      res.json(response);
    } catch (err) {
      next(err);
    }
  }

  async fileStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      res.json(await opencodeClient.fileStatus(dir));
    } catch (err) {
      next(err);
    }
  }

  // ── VCS proxy (OCU-22 #1063 / OCU-23 #1064) ────────────────────────────────

  async getVcs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      res.json(await opencodeClient.getVcs(dir));
    } catch (err) {
      next(err);
    }
  }

  async getVcsStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      res.json(await opencodeClient.getVcsStatus(dir));
    } catch (err) {
      next(err);
    }
  }

  async getVcsDiff(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      const mode = req.query.mode === 'branch' ? 'branch' : 'git';
      res.json(await opencodeClient.getVcsDiff(dir, mode));
    } catch (err) {
      next(err);
    }
  }

  async getVcsDiffRaw(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dir = this.resolveSessionDir(req.params.id);
      const raw = await opencodeClient.getVcsDiffRaw(dir);
      res.type('text/x-diff').send(raw);
    } catch (err) {
      next(err);
    }
  }

  // ── session.shell (OCU-24 #1065) ───────────────────────────────────────────

  async shell(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const sdkId = resolveSdkSessionId(session);
      if (!sdkId) throw AppError.badRequest('session has no engine session id');
      const command = (req.body as { command?: unknown })?.command;
      if (typeof command !== 'string' || command.trim() === '') {
        throw AppError.badRequest('command is required');
      }
      // Attribute the shell run to the session's agent (engine name). Falls back
      // to 'build' — the engine's default agent — when the session is agent-less.
      const agent = session.agentKind && session.agentKind.trim() !== '' ? session.agentKind : 'build';
      const result = await opencodeClient.sessionShell(sdkId, command, agent, session.cwd);
      res.json(result);
    } catch (err) {
      next(err);
    }
  }

  // ── session.init (OCU-25 #1066) ────────────────────────────────────────────

  async init(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const session = repo.findById(req.params.id);
      if (!session) throw AppError.notFound('AgentSession');
      const sdkId = resolveSdkSessionId(session);
      if (!sdkId) throw AppError.badRequest('session has no engine session id');
      const body = (req.body ?? {}) as { providerID?: unknown; modelID?: unknown; messageID?: unknown };
      // The init flow needs the model that writes AGENTS.md + a message id. Fall
      // back to the session's persisted provider/model when the caller omits
      // them; a fresh messageID is generated when absent.
      const providerID = typeof body.providerID === 'string' ? body.providerID : (session.providerId ?? '');
      const modelID = typeof body.modelID === 'string' ? body.modelID : (session.modelId ?? '');
      if (!providerID || !modelID) {
        throw AppError.badRequest('providerID and modelID are required (session has no persisted model)');
      }
      const messageID =
        typeof body.messageID === 'string' && body.messageID.trim() !== ''
          ? body.messageID
          : `msg_${Date.now().toString(36)}`;
      const ok = await opencodeClient.sessionInit(sdkId, { providerID, modelID, messageID }, session.cwd);
      res.json({ ok });
    } catch (err) {
      next(err);
    }
  }

}
