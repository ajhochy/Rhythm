import { isDeepStrictEqual } from 'node:util';
import { env } from '../config/env';
import { workspaceArtifactAccess } from '../security/workspace_artifact_access';
import { canReadWorkspaceSession } from '../security/workspace_project_access';
import { getDb } from '../database/db';
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors/app_error';
import { initializeMobileOpenCodeOwnershipSchema } from './mobile_opencode_ownership_repository';
import type {
  AgentSession,
  AgentSessionStatus,
  CreateAgentSessionDto,
  OpenCodeAgentId,
  PermissionMode,
  RhythmProfileId,
  SessionModelMode,
  SessionScope,
} from '../models/agent_session';
import {
  asOpenCodeAgentId,
  asRhythmProfileId,
  isUntitledSessionName,
  normalizeSessionModelMode,
  PERMISSION_MODES,
} from '../models/agent_session';
import {
  appendRelayDelete,
  appendRelayUpsert,
} from './relay_outbox_repository';

/**
 * The subset of a session that decides which agent profile owns it — see
 * `listOwnershipFacets`. Deliberately narrower than `AgentSession` so an
 * uncapped read stays cheap.
 */
export interface SessionOwnershipFacet {
  id: string;
  status: AgentSessionStatus;
  scheduledTaskId: string | null;
  mcpRole: string | null;
  agentKind: AgentSession['agentKind'];
}

interface AgentSessionRow {
  id: string;
  task_id: string | null;
  task_title: string | null;
  agent_kind: string;
  profile_id: string | null;
  status: string;
  status_message: string | null;
  session_token: string | null;
  /** OPC-M1-5: Opencode SDK session id for resume re-attachment. */
  sdk_session_id: string | null;
  cwd: string;
  name: string;
  project_id: string | null;
  provider_id: string | null;
  model_id: string | null;
  model_mode: string | null;
  router_decided_at?: string | null;
  router_variant?: string | null;
  agent_mode: string | null;
  permission_mode: string | null;
  approval_bypass_explicit: number;
  thinking_budget: number | null;
  fast_mode: number;
  last_preview: string | null;
  last_activity_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  /** C1 — MCP role slug (e.g. "church-admin"). Null when no role was requested. */
  mcp_role: string | null;
  /** C1 — JSON Record<serverName, string[]> of resolved per-server allowedTools. */
  mcp_allowed_tools_json: string | null;
  /** Agent-loop tracking: FK to agent_scheduled_tasks.id. Null for interactive sessions. */
  scheduled_task_id: string | null;
  /** #743 — Local id of the parent agent_sessions row (for delegated subagent sessions). */
  parent_session_id: string | null;
  /** #747 — 1 when this is a background/system session (curator, scheduler, memory). */
  is_system: number;
  /** Task D — Anthropic account id this session is routed to. Null = engine default. */
  anthropic_account_id: string | null;
  /** OpenAI (ChatGPT) account id this session is routed to. Null = store default. */
  openai_account_id: string | null;
  anthropic_account_source: string | null;
  openai_account_source: string | null;
  owner_user_id: number | null;
  delegation_depth: number | null;
  /** USO B1 (#1028) — session classification. Legacy rows coalesce to a derived value. */
  category: string | null;
  /** OCU-17 (#1058) — isolated-worktree metadata (all null for normal sessions). */
  worktree_name: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
}

interface ParentSessionScopeRow {
  id: string;
  task_id: string | null;
  task_title: string | null;
  agent_kind: string;
  permission_mode: PermissionMode;
  project_id: string | null;
  scheduled_task_id: string | null;
  is_system: number;
  anthropic_account_id: string | null;
  openai_account_id: string | null;
  anthropic_account_source: string | null;
  openai_account_source: string | null;
  owner_user_id: number | null;
  delegation_depth: number | null;
  category: string;
  worktree_name: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
}

interface PendingChildSessionRow {
  child_sdk_session_id: string;
  parent_sdk_session_id: string;
  title: string;
  cwd: string;
  mcp_allowed_tools_json: string | null;
}

/**
 * Display fallback for an untitled session: the first line of its first user
 * prompt, trimmed and capped. One indexed lookup, and only for untitled rows.
 */
function firstPromptFor(sessionId: string): string | null {
  try {
    const row = getDb()
      .prepare(
        `SELECT stripped_text FROM agent_session_messages
          WHERE session_id = ? AND role = 'input' AND trim(stripped_text) <> ''
          ORDER BY created_at, id LIMIT 1`,
      )
      .get(sessionId) as { stripped_text: string } | undefined;
    const line = row?.stripped_text.split('\n').map((l) => l.trim()).find(Boolean);
    if (!line) return null;
    return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
  } catch {
    return null;
  }
}

function rowToModel(row: AgentSessionRow): AgentSession {
  return {
    id: row.id,
    taskId: row.task_id,
    taskTitle: row.task_title ?? null,
    profileId: row.profile_id ? asRhythmProfileId(row.profile_id) : null,
    opencodeAgentId: row.agent_kind
      ? asOpenCodeAgentId(row.agent_kind)
      : null,
    agentKind: row.agent_kind as AgentSession['agentKind'],
    status: row.status as AgentSessionStatus,
    statusMessage: row.status_message ?? null,
    sessionToken: row.session_token,
    sdkSessionId: row.sdk_session_id ?? null,
    cwd: row.cwd,
    name: row.name,
    projectId: row.project_id ?? null,
    providerId: row.provider_id ?? null,
    modelId: row.model_id ?? null,
    modelMode: normalizeSessionModelMode(row.model_mode),
    routerDecidedAt: row.router_decided_at ?? null,
    routerVariant: row.router_variant ?? null,
    agentMode: row.agent_mode ?? null,
    permissionMode: (row.permission_mode ?? 'default') as PermissionMode,
    approvalBypassExplicit: row.approval_bypass_explicit === 1,
    thinkingBudget: row.thinking_budget ?? null,
    fastMode: row.fast_mode === 1,
    lastPreview: row.last_preview,
    firstPrompt: isUntitledSessionName(row.name) ? firstPromptFor(row.id) : null,
    lastActivityAt: row.last_activity_at,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mcpRole: row.mcp_role ?? null,
    mcpAllowedToolsJson: row.mcp_allowed_tools_json ?? null,
    scheduledTaskId: row.scheduled_task_id ?? null,
    parentSessionId: row.parent_session_id ?? null,
    isSystem: row.is_system === 1,
    anthropicAccountId: row.anthropic_account_id ?? null,
    anthropicAccountSource: row.anthropic_account_source === 'router' || row.anthropic_account_source === 'pinned' ? row.anthropic_account_source : null,
    openaiAccountId: row.openai_account_id ?? null,
    openaiAccountSource: row.openai_account_source === 'router' || row.openai_account_source === 'pinned' ? row.openai_account_source : null,
    ownerUserId: row.owner_user_id ?? null,
    delegationDepth: row.delegation_depth ?? 0,
    // USO B1 (#1028): read-time coalesce for any row the migration backfill
    // missed (defensive — the migration sets a NOT NULL default + backfill).
    category: (row.category as AgentSession['category']) ??
      (row.scheduled_task_id ? 'scheduled' : 'chat'),
    worktreeName: row.worktree_name ?? null,
    worktreePath: row.worktree_path ?? null,
    worktreeBranch: row.worktree_branch ?? null,
  };
}

/** Same visibility rule as the paged history (listPage): the caller's rows plus ownerless rows. */
function ownerScope(ownerUserId: number | undefined): { root: string; child: string; params: unknown[] } {
  return ownerUserId === undefined
    ? { root: '', child: '', params: [] }
    : { root: ' AND (owner_user_id IS NULL OR owner_user_id = ?)', child: ' AND (child.owner_user_id IS NULL OR child.owner_user_id = ?)', params: [ownerUserId] };
}

export function flattenAgentSessionTree(sessions: AgentSession[]): AgentSession[] {
  return sessions.flatMap((session) => [
    session,
    ...flattenAgentSessionTree(session.children ?? []),
  ]);
}

export interface SessionHistoryQuery {
  limit?: number;
  cursor?: string;
  search?: string;
  scope?: SessionScope;
  projectId?: string | null;
  scheduledTaskId?: string;
  includeArchived?: boolean;
  archivedOnly?: boolean;
  ownerUserId?: number;
  parentId?: string;
}

type HistorySession = AgentSession & {
  hasChildren: boolean;
  childCount: number;
  runningChildCount: number;
};
export interface SessionHistoryPage {
  sessions: HistorySession[];
  ancestors: HistorySession[];
  pageInfo: { limit: number; hasMore: boolean; nextCursor: string | null; expiresAt: string };
}

// ponytail: freeze only IDs, not full rows or a long-lived SQLite transaction.
// O(matches) memory per snapshot, max 32 for 10 minutes; durable snapshots if
// catalogs/concurrency outgrow local desktop use. Eviction/restart returns 400.
const historySnapshots = new Map<string, {
  db: ReturnType<typeof getDb>;
  key: string;
  ids: string[];
  expires: number;
}>();

/** Explicit history mode only. Never changes the legacy tree/list callers. */
export function listPage(opts: SessionHistoryQuery = {}): SessionHistoryPage {
  const limit = opts.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw AppError.badRequest('limit must be an integer from 1 to 100');
  }
  const search = (opts.search ?? '').trim();
  if (search.length > 500) throw AppError.badRequest('search must be at most 500 characters');
  const scope = opts.scope ?? (opts.scheduledTaskId !== undefined ? 'scheduled' : 'chats');
  if (!['chats', 'scheduled', 'self_improvement'].includes(scope)) {
    throw AppError.badRequest('Invalid scope');
  }
  const db = getDb();
  const clauses = [scope === 'chats' ? "category = 'chat' AND is_system = 0" : 'category = ?'];
  const params: unknown[] = scope === 'chats' ? [] : [scope];
  if (opts.archivedOnly) clauses.push('archived_at IS NOT NULL');
  else if (!opts.includeArchived) clauses.push('archived_at IS NULL');
  if (opts.projectId === null) clauses.push('project_id IS NULL');
  else if (opts.projectId !== undefined) { clauses.push('project_id = ?'); params.push(opts.projectId); }
  if (opts.scheduledTaskId !== undefined) { clauses.push('scheduled_task_id = ?'); params.push(opts.scheduledTaskId); }
  if (opts.ownerUserId !== undefined) {
    clauses.push('(owner_user_id IS NULL OR owner_user_id = ?)');
    params.push(opts.ownerUserId);
  }
  const filter = clauses.join(' AND ');
  const parent = opts.parentId;
  if (parent !== undefined) {
    if (!parent || parent.length > 200) throw AppError.badRequest('Invalid parentId');
    const row = db.prepare(`SELECT id FROM agent_sessions WHERE id = ? AND ${filter}`).get(parent, ...params);
    if (!row) throw AppError.notFound('AgentSession');
  }
  const matchClauses = [...clauses];
  const matchParams = [...params];
  if (parent !== undefined) { matchClauses.push('parent_session_id = ?'); matchParams.push(parent); }
  else if (!search) matchClauses.push('parent_session_id IS NULL');
  if (search) {
    // instr is literal (%, _ are not wildcards); SQLite lower provides ASCII folding.
    matchClauses.push(`(${['name', 'last_preview', 'cwd', 'task_title', 'project_id', 'sdk_session_id'].map(column =>
      `instr(lower(COALESCE(${column}, '')), lower(?)) > 0`).join(' OR ')}
      OR project_id IN (SELECT id FROM projects WHERE instr(lower(name), lower(?)) > 0 OR instr(lower(cwd), lower(?)) > 0))`);
    matchParams.push(...Array(8).fill(search));
  }
  const key = JSON.stringify([matchClauses, matchParams]);
  const now = Date.now();
  for (const [id, snapshot] of historySnapshots) {
    if (snapshot.expires <= now || snapshot.db !== db) historySnapshots.delete(id);
  }
  let snapshotId: string;
  let offset = 0;
  if (opts.cursor !== undefined) {
    const invalid = () => AppError.badRequest('Invalid or expired history cursor; restart pagination');
    if (typeof opts.cursor !== 'string' || opts.cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(opts.cursor)) throw invalid();
    let decoded: unknown;
    try { decoded = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')); } catch { throw invalid(); }
    if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string' || !Number.isSafeInteger(decoded[1]) || decoded[1] < 1) throw invalid();
    [snapshotId, offset] = decoded as [string, number];
    const snapshot = historySnapshots.get(snapshotId);
    if (!snapshot || snapshot.key !== key || offset >= snapshot.ids.length) throw invalid();
  } else {
    snapshotId = randomUUID();
    const ids = db.prepare(`SELECT id FROM agent_sessions WHERE ${matchClauses.join(' AND ')}
      ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC, id DESC`).all(...matchParams) as { id: string }[];
    while (historySnapshots.size >= 32) historySnapshots.delete(historySnapshots.keys().next().value!);
    historySnapshots.set(snapshotId, { db, key, ids: ids.map(row => row.id), expires: now + 600_000 });
  }
  const snapshot = historySnapshots.get(snapshotId)!;
  const read = db.prepare(`SELECT * FROM agent_sessions WHERE id = ? AND ${matchClauses.join(' AND ')}`);
  const sessionRows: AgentSessionRow[] = [];
  let nextOffset = offset;
  // Recheck filters/access on each read. Deletions/changed eligibility may remove
  // snapshot members, but inserts or activity reordering cannot add duplicates.
  for (; offset < snapshot.ids.length; offset++) {
    const row = read.get(snapshot.ids[offset], ...matchParams) as AgentSessionRow | undefined;
    if (!row) continue;
    if (sessionRows.length === limit) break;
    sessionRows.push(row);
    nextOffset = offset + 1;
  }
  const hasMore = offset < snapshot.ids.length;
  const ancestorRows = new Map<string, AgentSessionRow>();
  const seen = new Set(sessionRows.map(session => session.id));
  const readAncestor = db.prepare(`SELECT * FROM agent_sessions WHERE id = ? AND ${filter}`);
  for (const session of sessionRows) {
    let ancestorId = session.parent_session_id;
    while (ancestorId && !seen.has(ancestorId)) {
      seen.add(ancestorId);
      const row = readAncestor.get(ancestorId, ...params) as AgentSessionRow | undefined;
      if (!row) break;
      ancestorRows.set(row.id, row);
      ancestorId = row.parent_session_id;
    }
  }
  const rows = [...sessionRows, ...ancestorRows.values()];
  const childStats = new Map<string, { childCount: number; runningChildCount: number }>();
  if (rows.length > 0) {
    const placeholders = rows.map(() => '?').join(', ');
    const stats = db.prepare(`SELECT parent_session_id,
        COUNT(*) AS child_count,
        SUM(CASE WHEN status = 'working' THEN 1 ELSE 0 END) AS running_child_count
      FROM agent_sessions
      WHERE parent_session_id IN (${placeholders}) AND ${filter}
      GROUP BY parent_session_id`).all(...rows.map(row => row.id), ...params) as {
        parent_session_id: string;
        child_count: number;
        running_child_count: number;
      }[];
    for (const row of stats) childStats.set(row.parent_session_id, {
      childCount: row.child_count,
      runningChildCount: row.running_child_count,
    });
  }
  const model = (row: AgentSessionRow): HistorySession => {
    const stats = childStats.get(row.id) ?? { childCount: 0, runningChildCount: 0 };
    return { ...rowToModel(row), ...stats, hasChildren: stats.childCount > 0 };
  };
  return {
    sessions: sessionRows.map(model),
    ancestors: [...ancestorRows.values()].map(model),
    pageInfo: {
      limit, hasMore,
      nextCursor: hasMore ? Buffer.from(JSON.stringify([snapshotId, nextOffset])).toString('base64url') : null,
      expiresAt: new Date(snapshot.expires).toISOString(),
    },
  };
}

export function listChildrenPage(parentId: string, opts: Omit<SessionHistoryQuery, 'parentId'> = {}): SessionHistoryPage {
  return listPage({ ...opts, parentId });
}

export class AgentSessionsRepository {
  private attachChildren(
    rootRows: AgentSessionRow[],
    childPredicate: string,
    childParams: unknown[] = [],
  ): AgentSession[] {
    if (rootRows.length === 0) return [];
    const placeholders = rootRows.map(() => '?').join(', ');
    const childRows = getDb()
      .prepare(
        `WITH RECURSIVE descendant_ids(id) AS (
           SELECT child.id FROM agent_sessions child
           WHERE child.parent_session_id IN (${placeholders}) AND (${childPredicate})
           UNION
           SELECT child.id FROM agent_sessions child
           JOIN descendant_ids parent ON child.parent_session_id = parent.id
           WHERE ${childPredicate}
         )
         SELECT session.* FROM agent_sessions session
         JOIN descendant_ids descendant ON descendant.id = session.id
         ORDER BY session.created_at ASC
         LIMIT 500`,
      )
      .all(...rootRows.map((row) => row.id), ...childParams, ...childParams) as AgentSessionRow[];
    const rootSessions = rootRows.map((row) => ({
      ...rowToModel(row),
      children: [] as AgentSession[],
    }));
    const childSessions = childRows.map((row) => ({
      ...rowToModel(row),
      children: [] as AgentSession[],
    }));
    const byId = new Map([...rootSessions, ...childSessions].map((session) => [session.id, session]));
    for (const child of childSessions) {
      byId.get(child.parentSessionId ?? '')?.children?.push(child);
    }
    return rootSessions;
  }

  private mutateAndReplicate(
    id: string,
    mutation: (db: ReturnType<typeof getDb>) => number,
  ): number {
    const db = getDb();
    return db.transaction(() => {
      const changes = mutation(db);
      if (changes > 0) appendRelayUpsert(db, 'agent_sessions', id);
      return changes;
    })();
  }

  private upsertMobileOwnershipForPersistedSession(
    db: ReturnType<typeof getDb>,
    localSessionId: string,
    sdkSessionId: string,
    now: string,
  ): void {
    const owner = db.prepare(
      `SELECT owner_user_id, project_id
         FROM agent_sessions
        WHERE id = ?
          AND owner_user_id IS NOT NULL
          AND project_id IS NOT NULL
        LIMIT 1`,
    ).get(localSessionId) as {
      owner_user_id: number;
      project_id: string;
    } | undefined;
    if (!owner) return;

    db.prepare(
      `INSERT INTO mobile_opencode_resource_owners
         (resource_kind, resource_id, owner_user_id, project_id, created_at)
       VALUES ('session', ?, ?, ?, ?)
       ON CONFLICT(resource_kind, resource_id) DO NOTHING`,
    ).run(sdkSessionId, owner.owner_user_id, owner.project_id, now);

    const claimed = db.prepare(
      `SELECT 1
         FROM mobile_opencode_resource_owners
        WHERE resource_kind = 'session'
          AND resource_id = ?
          AND owner_user_id = ?
          AND project_id = ?`,
    ).get(sdkSessionId, owner.owner_user_id, owner.project_id);
    if (!claimed) {
      throw new Error(
        `OpenCode session ownership conflict for ${sdkSessionId}`,
      );
    }
  }

  private findParentScopeBySdkSessionId(
    db: ReturnType<typeof getDb>,
    parentSdkSessionId: string,
  ): ParentSessionScopeRow | undefined {
    return db
      .prepare(
        `SELECT id, task_id, task_title, agent_kind, permission_mode, project_id,
                scheduled_task_id, is_system, anthropic_account_id,
                openai_account_id, anthropic_account_source, openai_account_source,
                owner_user_id, delegation_depth, category,
                worktree_name, worktree_path, worktree_branch
           FROM agent_sessions
          WHERE sdk_session_id = ?
          LIMIT 1`,
      )
      .get(parentSdkSessionId) as ParentSessionScopeRow | undefined;
  }

  private upsertResolvedChildSession(
    db: ReturnType<typeof getDb>,
    parentRow: ParentSessionScopeRow,
    childSdkSessionId: string,
    title: string,
    cwd: string,
    mcpAllowedToolsJson: string | null,
    now: string,
  ): AgentSession | null {
    // A native Task child must retain the canonical parent's execution mode.
    // Invalid stored policy cannot be interpreted as default or new consent.
    if (!PERMISSION_MODES.includes(parentRow.permission_mode)) return null;
    // #867: the engine's task title is the only carrier of a native task
    // child's specialist identity. Scope comes from the parent, identity does
    // not, so keep the parsed specialist agent kind child-owned.
    const specialistMatch = /\(@([^)\s]+) subagent\)\s*$/.exec(title ?? '');
    const inheritedAgentKind =
      specialistMatch?.[1] ?? parentRow.agent_kind ?? 'claude-code';
    const childDelegationDepth = (parentRow.delegation_depth ?? 0) + 1;
    const existingRow = db
      .prepare(
        `SELECT id FROM agent_sessions WHERE sdk_session_id = ? LIMIT 1`,
      )
      .get(childSdkSessionId) as { id: string } | undefined;

    if (existingRow) {
      // A repeated stream event is also a repair opportunity. Parent scope is
      // authoritative, except that child-owned worktree metadata must survive
      // a late/replayed event. An already-persisted child MCP allowlist also
      // wins over a missing/replayed event payload.
      db.prepare(
        `UPDATE agent_sessions
            SET task_id = ?,
                task_title = ?,
                project_id = ?,
                scheduled_task_id = ?,
                parent_session_id = ?,
                is_system = ?,
                anthropic_account_id = ?,
                openai_account_id = ?,
                anthropic_account_source = ?,
                openai_account_source = ?,
                owner_user_id = ?,
                delegation_depth = ?,
                category = ?,
                worktree_name = COALESCE(worktree_name, ?),
                worktree_path = COALESCE(worktree_path, ?),
                worktree_branch = COALESCE(worktree_branch, ?),
                mcp_allowed_tools_json =
                  COALESCE(mcp_allowed_tools_json, ?),
                updated_at = ?
          WHERE id = ?`,
      ).run(
        parentRow.task_id,
        parentRow.task_title,
        parentRow.project_id,
        parentRow.scheduled_task_id,
        parentRow.id,
        parentRow.is_system,
        parentRow.anthropic_account_id,
        parentRow.openai_account_id,
        parentRow.anthropic_account_source,
        parentRow.openai_account_source,
        parentRow.owner_user_id,
        childDelegationDepth,
        parentRow.category,
        parentRow.worktree_name,
        parentRow.worktree_path,
        parentRow.worktree_branch,
        mcpAllowedToolsJson,
        now,
        existingRow.id,
      );
      appendRelayUpsert(db, 'agent_sessions', existingRow.id);
      this.upsertMobileOwnershipForPersistedSession(
        db,
        existingRow.id,
        childSdkSessionId,
        now,
      );
      return this.findById(existingRow.id)!;
    }

    const childLocalId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO agent_sessions
         (id, task_id, task_title, agent_kind, status, cwd, name, project_id,
          sdk_session_id, parent_session_id, mcp_allowed_tools_json,
          scheduled_task_id, is_system, anthropic_account_id, openai_account_id,
          anthropic_account_source, openai_account_source, owner_user_id, delegation_depth, category, worktree_name, worktree_path,
          worktree_branch, permission_mode, approval_bypass_explicit, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      childLocalId,
      parentRow.task_id,
      parentRow.task_title,
      inheritedAgentKind,
      cwd,
      title || 'Subagent task',
      parentRow.project_id,
      childSdkSessionId,
      parentRow.id,
      mcpAllowedToolsJson,
      parentRow.scheduled_task_id,
      parentRow.is_system,
      parentRow.anthropic_account_id,
      parentRow.openai_account_id,
      parentRow.anthropic_account_source,
      parentRow.openai_account_source,
      parentRow.owner_user_id,
      childDelegationDepth,
      parentRow.category,
      parentRow.worktree_name,
      parentRow.worktree_path,
      parentRow.worktree_branch,
      parentRow.permission_mode,
      now,
      now,
    );
    appendRelayUpsert(db, 'agent_sessions', childLocalId);
    this.upsertMobileOwnershipForPersistedSession(
      db,
      childLocalId,
      childSdkSessionId,
      now,
    );
    return this.findById(childLocalId)!;
  }

  insert(dto: CreateAgentSessionDto): AgentSession {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    // USO B1 (#1028): stamp category at creation. Explicit category wins
    // (e.g. 'self_improvement' from a curator run); otherwise derive
    // 'scheduled' when a scheduled task drives the run, else 'chat'.
    const category = dto.category ?? (dto.scheduledTaskId ? 'scheduled' : 'chat');
    const db = getDb();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO agent_sessions
           (id, task_id, task_title, agent_kind, profile_id, status, cwd, name, project_id,
            permission_mode, mcp_role, mcp_allowed_tools_json, scheduled_task_id, is_system,
            anthropic_account_id, openai_account_id, anthropic_account_source, openai_account_source, owner_user_id, parent_session_id,
            delegation_depth, category, approval_bypass_explicit, model_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        dto.taskId ?? null,
        dto.taskTitle ?? null,
        dto.opencodeAgentId ?? dto.agentKind,
        dto.profileId ?? null,
        dto.cwd,
        dto.name,
        dto.projectId ?? null,
        dto.permissionMode ?? 'default',
        dto.mcpRole ?? null,
        dto.mcpAllowedToolsJson ?? null,
        dto.scheduledTaskId ?? null,
        dto.isSystem ? 1 : 0,
        dto.anthropicAccountId ?? null,
        dto.openaiAccountId ?? null,
        dto.anthropicAccountSource ?? null,
        dto.openaiAccountSource ?? null,
        dto.ownerUserId ?? null,
        dto.parentSessionId ?? null,
        dto.delegationDepth ?? 0,
        category,
        dto.approvalBypassExplicit ? 1 : 0,
        normalizeSessionModelMode(dto.modelMode),
        now,
        now,
      );
      appendRelayUpsert(db, 'agent_sessions', id);
    })();
    return this.findById(id)!;
  }

  listByProject(
    projectId: string | null,
    limit = 100,
    opts: { includeArchived?: boolean; archivedOnly?: boolean; ownerUserId?: number } = {},
  ): AgentSession[] {
    const archiveClause = opts.archivedOnly
      ? ' AND archived_at IS NOT NULL'
      : opts.includeArchived
        ? ''
        : ' AND archived_at IS NULL';
    const owner = ownerScope(opts.ownerUserId);
    // #747: exclude background/system sessions from the normal session list.
    const sql = projectId === null
      ? `SELECT * FROM agent_sessions WHERE project_id IS NULL AND is_system = 0 AND parent_session_id IS NULL${archiveClause}${owner.root} ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC LIMIT ?`
      : `SELECT * FROM agent_sessions WHERE project_id = ? AND is_system = 0 AND parent_session_id IS NULL${archiveClause}${owner.root} ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC LIMIT ?`;
    const rows = projectId === null
      ? (getDb().prepare(sql).all(...owner.params, limit) as AgentSessionRow[])
      : (getDb().prepare(sql).all(projectId, ...owner.params, limit) as AgentSessionRow[]);
    const childArchiveClause = opts.archivedOnly
      ? 'child.archived_at IS NOT NULL'
      : opts.includeArchived
        ? '1 = 1'
        : 'child.archived_at IS NULL';
    const childProjectClause = projectId === null ? 'child.project_id IS NULL' : 'child.project_id = ?';
    return this.attachChildren(
      rows,
      `${childProjectClause} AND child.is_system = 0 AND ${childArchiveClause}${owner.child}`,
      [...(projectId === null ? [] : [projectId]), ...owner.params],
    );
  }

  /**
   * #904 — every run of a scheduled task, most recent first. Scheduled runs
   * are recorded with is_system=1 (hidden from the normal chat list) so this
   * intentionally does NOT apply the is_system=0 filter listAll/listByProject
   * use — this is the one place background-loop runs are meant to surface.
   */
  listByScheduledTaskId(scheduledTaskId: string, limit = 20, ownerUserId?: number): AgentSession[] {
    const owner = ownerScope(ownerUserId);
    const rows = getDb()
      .prepare(
        `SELECT * FROM agent_sessions WHERE scheduled_task_id = ?${owner.root} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(scheduledTaskId, ...owner.params, limit) as AgentSessionRow[];
    return rows.map(rowToModel);
  }

  /**
   * Backfill for scheduledRunOwnerUserId: runs (and their inheriting children)
   * stored before scheduled sessions took the local operator as owner. Rows that
   * already have an owner are never reassigned.
   */
  attributeOwnerlessScheduledSessions(ownerUserId: number): number {
    return getDb()
      .prepare(
        `UPDATE agent_sessions SET owner_user_id = ?
         WHERE owner_user_id IS NULL AND scheduled_task_id IS NOT NULL`,
      )
      .run(ownerUserId).changes;
  }

  findById(id: string): AgentSession | null {
    const row = getDb()
      .prepare(`SELECT * FROM agent_sessions WHERE id = ?`)
      .get(id) as AgentSessionRow | undefined;
    return row ? rowToModel(row) : null;
  }

  /**
   * #751 — Resolve a local session by its Opencode SDK session id.
   *
   * `sdk_session_id` is the durable counterpart to the ephemeral in-memory
   * `opencodeSessionMap`: it is persisted at session-create / resume time and
   * survives api_server restarts. The stream bridge uses this as a fallback so
   * engine events are never orphaned when the in-memory map misses (a wiped or
   * unpopulated map would otherwise drop status/parts/child events, leaving the
   * session stuck on the 'starting' badge).
   */
  findBySdkSessionId(sdkSessionId: string): AgentSession | null {
    if (!sdkSessionId) return null;
    const row = getDb()
      .prepare(`SELECT * FROM agent_sessions WHERE sdk_session_id = ? LIMIT 1`)
      .get(sdkSessionId) as AgentSessionRow | undefined;
    return row ? rowToModel(row) : null;
  }

  listAll(
    limit = 100,
    opts: { includeArchived?: boolean; archivedOnly?: boolean; scope?: SessionScope; ownerUserId?: number } = {},
  ): AgentSession[] {
    // USO B1 (#1028): the `scope` selects which slice of sessions to return,
    // filtered on the persisted `category` column (upgraded from A1's
    // is_system/scheduled_task_id placeholder).
    //   - no scope (internal callers) → the legacy non-system Chat roots.
    //   - 'chats' → root category = 'chat' rows only. The is_system guard is
    //     retained so a stray is_system=1 row can never leak into Chats even if
    //     its category were 'chat'.
    //   - 'scheduled' → category = 'scheduled'.
    //   - 'self_improvement' → category = 'self_improvement'.
    const scope = opts.scope;
    const scopeClause =
      scope === undefined
        ? "category = 'chat' AND is_system = 0"
        : scope === 'scheduled'
        ? "category = 'scheduled'"
        : scope === 'self_improvement'
          ? "category = 'self_improvement'"
          : "category = 'chat' AND is_system = 0";
    const archiveClause = opts.archivedOnly
      ? ' AND archived_at IS NOT NULL'
      : opts.includeArchived
        ? ''
        : ' AND archived_at IS NULL';
    // Omitted owner = internal whole-catalog callers (org audit/reviewer, workflow signals).
    const owner = ownerScope(opts.ownerUserId);
    const rows = getDb()
      .prepare(`SELECT * FROM agent_sessions WHERE ${scopeClause} AND parent_session_id IS NULL${archiveClause}${owner.root} ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC LIMIT ?`)
      .all(...owner.params, limit) as AgentSessionRow[];
    const childScopeClause = scope === 'scheduled'
      ? "child.category = 'scheduled'"
      : scope === 'self_improvement'
        ? "child.category = 'self_improvement'"
        : "child.category = 'chat' AND child.is_system = 0";
    const childArchiveClause = opts.archivedOnly
      ? 'child.archived_at IS NOT NULL'
      : opts.includeArchived
        ? '1 = 1'
        : 'child.archived_at IS NULL';
    return this.attachChildren(rows, `${childScopeClause} AND ${childArchiveClause}${owner.child}`, owner.params);
  }

  /**
   * Every chat session's ownership-relevant fields, UNCAPPED and unordered.
   *
   * `listAll` is `ORDER BY created_at DESC LIMIT ?`, which is right for a UI
   * list and wrong for a total. The org audit used it to build per-profile
   * session COUNTS that gate the tighten-scope observation floor
   * (sessionCount >= 10): past the limit the read is newest-first truncated, so
   * an older-but-qualifying profile's runs fall outside it, its count reads
   * low, the floor is never met, and the audit reports zero proposals — "we
   * didn't look" indistinguishable from "nothing to improve". A count must be
   * taken over the whole population, so this read has no cap.
   *
   * Only the five columns the ownership resolver actually reads are selected,
   * so the uncapped row set stays small even on a database with hundreds of
   * thousands of sessions. Callers needing full session rows should keep using
   * the bounded `listAll`.
   */
  listOwnershipFacets(): SessionOwnershipFacet[] {
    return getDb()
      .prepare(
        `SELECT id, status, scheduled_task_id, mcp_role, agent_kind
           FROM agent_sessions
          WHERE category = 'chat' AND is_system = 0`,
      )
      .all()
      .map((row) => {
        const r = row as Pick<
          AgentSessionRow,
          'id' | 'status' | 'scheduled_task_id' | 'mcp_role' | 'agent_kind'
        >;
        return {
          id: r.id,
          status: r.status as AgentSessionStatus,
          scheduledTaskId: r.scheduled_task_id ?? null,
          mcpRole: r.mcp_role ?? null,
          agentKind: r.agent_kind as AgentSession['agentKind'],
        };
      });
  }

  listActive(): AgentSession[] {
    const rows = getDb()
      .prepare(
        `SELECT * FROM agent_sessions WHERE status IN ('starting','working','idle') ORDER BY created_at DESC`,
      )
      .all() as AgentSessionRow[];
    return rows.map(rowToModel);
  }

  listResumable(ownerUserId?: number): AgentSession[] {
    const owner = ownerScope(ownerUserId);
    const rows = getDb()
      .prepare(
        `SELECT * FROM agent_sessions WHERE status = 'resumable' AND session_token IS NOT NULL${owner.root} ORDER BY created_at DESC`,
      )
      .all(...owner.params) as AgentSessionRow[];
    return rows.map(rowToModel);
  }

  findByTaskId(taskId: string): AgentSession[] {
    const rows = getDb()
      .prepare(
        `SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY created_at DESC`,
      )
      .all(taskId) as AgentSessionRow[];
    return rows.map(rowToModel);
  }

  updateStatus(id: string, status: AgentSessionStatus): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, now, id).changes);
  }

  updateToken(id: string, token: string): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET session_token = ?, updated_at = ? WHERE id = ?`,
      )
      .run(token, now, id).changes);
  }

  /**
   * OPC-M1-5 — Store the Opencode SDK session id for resume re-attachment.
   * Called at session create time so resume() can look up the SDK session
   * without calling createSession() again.
   */
  setSdkSessionId(id: string, sdkSessionId: string): void {
    const now = new Date().toISOString();
    const db = getDb();
    initializeMobileOpenCodeOwnershipSchema(db);
    db.transaction(() => {
      let verifyAnchors: (() => void) | undefined;
      const original = db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(id) as Record<string, unknown> | undefined;
      const oldSdk = typeof original?.sdk_session_id === 'string' ? original.sdk_session_id : null;
      if (original && oldSdk && oldSdk !== sdkSessionId) {
        const decision = workspaceArtifactAccess(db, { sessionId: id, projectId: original.project_id as string | null }, original.owner_user_id as number | undefined);
        if (decision.privateScope) {
          const designs = db.prepare('SELECT * FROM agent_designs WHERE session_id IN (?,?) ORDER BY id').all(oldSdk,id) as Array<Record<string,unknown>>;
          const media = db.prepare('SELECT * FROM media_artifacts WHERE session IN (?,?) ORDER BY id').all(oldSdk,id) as Array<Record<string,unknown>>;
          const linked = designs.some(row=>row.session_id===oldSdk) || media.some(row=>row.session===oldSdk);
          if (linked) {
            const association = db.prepare('SELECT id FROM agent_sessions WHERE id=? OR sdk_session_id=? LIMIT 2').all(oldSdk,oldSdk) as Array<{id:string}>;
            if (!decision.allowed || association.length!==1 || association[0].id!==id) throw AppError.conflict('Private artifact session association is unavailable');
            for (const row of media.filter(row=>row.session===oldSdk)) {
              if (db.prepare('SELECT 1 FROM media_artifacts WHERE project=? AND session=? AND checksum=? AND id<>?').get(row.project,id,row.checksum,row.id)) throw AppError.conflict('Private artifact references conflict with the local session');
            }
            const assertRotationContext = (): void => {
              if (env.dbClient !== 'sqlite' || getDb() !== db) throw AppError.conflict('Private artifact rotation context changed');
              const current = workspaceArtifactAccess(db, { sessionId: id, projectId: original.project_id as string | null }, original.owner_user_id as number | undefined);
              if (!current.privateScope || !current.allowed) throw AppError.conflict('Private artifact rotation access changed');
            };
            const expectedDesigns = designs.map(row=>row.session_id===oldSdk?{...row,session_id:id}:row);
            const expectedMedia = media.map(row=>row.session===oldSdk?{...row,session:id}:row);
            const referencesCurrent = (): boolean =>
              isDeepStrictEqual(db.prepare('SELECT * FROM agent_designs WHERE session_id IN (?,?) ORDER BY id').all(oldSdk,id),expectedDesigns) &&
              isDeepStrictEqual(db.prepare('SELECT * FROM media_artifacts WHERE session IN (?,?) ORDER BY id').all(oldSdk,id),expectedMedia);
            assertRotationContext();
            db.prepare('UPDATE agent_designs SET session_id=? WHERE session_id=?').run(id,oldSdk);
            assertRotationContext();
            db.prepare('UPDATE media_artifacts SET session=? WHERE session=?').run(id,oldSdk);
            assertRotationContext();
            if (!referencesCurrent() || !isDeepStrictEqual(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(id),original)) throw AppError.conflict('Private artifact binding changed during session rotation');
            const expectedSession = { ...original, sdk_session_id: sdkSessionId, updated_at: now };
            verifyAnchors = () => {
              assertRotationContext();
              if (!referencesCurrent() || !isDeepStrictEqual(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(id),expectedSession)) throw AppError.conflict('Private artifact binding changed during session rotation');
            };
          }
        }
      }
      db.prepare(
        `UPDATE agent_sessions SET sdk_session_id = ?, updated_at = ? WHERE id = ?`,
      ).run(sdkSessionId, now, id);
      verifyAnchors?.();
      appendRelayUpsert(db, 'agent_sessions', id);
      this.upsertMobileOwnershipForPersistedSession(
        db,
        id,
        sdkSessionId,
        now,
      );
      const parentRow = this.findParentScopeBySdkSessionId(db, sdkSessionId);
      if (!parentRow) { verifyAnchors?.(); return; }
      const pendingChildren = db
        .prepare(
          `SELECT child_sdk_session_id, parent_sdk_session_id, title, cwd,
                  mcp_allowed_tools_json
             FROM agent_pending_child_sessions
            WHERE parent_sdk_session_id = ?
            ORDER BY created_at, child_sdk_session_id`,
        )
        .all(sdkSessionId) as PendingChildSessionRow[];
      for (const pending of pendingChildren) {
        this.upsertResolvedChildSession(
          db,
          parentRow,
          pending.child_sdk_session_id,
          pending.title,
          pending.cwd,
          pending.mcp_allowed_tools_json,
          now,
        );
        db.prepare(
          `DELETE FROM agent_pending_child_sessions
            WHERE child_sdk_session_id = ?`,
        ).run(pending.child_sdk_session_id);
      }
      verifyAnchors?.();
    })();
  }

  /**
   * #1231 — Adopt or refresh a mobile-created engine session into the one
   * authoritative Rhythm catalog. The SDK id is the durable identity key, so
   * repeated gateway refreshes update one row instead of copying transcripts
   * or creating duplicate chats.
   */
  reconcileMobileSession(input: {
    sdkSessionId: string;
    ownerUserId: number;
    projectId: string;
    cwd: string;
    name: string;
    archivedAt: string | null;
    profileId?: RhythmProfileId | null;
    opencodeAgentId?: OpenCodeAgentId | null;
    providerId?: string | null;
    modelId?: string | null;
    updatedAt?: string;
  }): AgentSession | null {
    if (
      !input.sdkSessionId ||
      !Number.isSafeInteger(input.ownerUserId) ||
      input.ownerUserId <= 0 ||
      !input.projectId ||
      !input.cwd
    ) {
      return null;
    }
    const db = getDb();
    return db.transaction(() => {
      const existing = db.prepare(
        `SELECT id, owner_user_id, project_id
           FROM agent_sessions
          WHERE sdk_session_id = ?
          LIMIT 1`,
      ).get(input.sdkSessionId) as {
        id: string;
        owner_user_id: number | null;
        project_id: string | null;
      } | undefined;
      if (
        existing &&
        (existing.owner_user_id !== input.ownerUserId ||
          existing.project_id !== input.projectId)
      ) {
        return null;
      }

      const now = input.updatedAt ?? new Date().toISOString();
      if (existing) {
        db.prepare(
          `UPDATE agent_sessions
              SET name = ?,
                  cwd = ?,
                  archived_at = ?,
                  profile_id = COALESCE(?, profile_id),
                  agent_kind = COALESCE(NULLIF(?, ''), agent_kind),
                  provider_id = COALESCE(?, provider_id),
                  model_id = COALESCE(?, model_id),
                  updated_at = ?
            WHERE id = ?`,
        ).run(
          input.name || 'Untitled chat',
          input.cwd,
          input.archivedAt,
          input.profileId ?? null,
          input.opencodeAgentId ?? null,
          input.providerId ?? null,
          input.modelId ?? null,
          now,
          existing.id,
        );
        appendRelayUpsert(db, 'agent_sessions', existing.id);
        return this.findById(existing.id);
      }

      const id = crypto.randomUUID();
      db.prepare(
        `INSERT INTO agent_sessions
           (id, task_id, task_title, agent_kind, profile_id, status, cwd, name, project_id,
            sdk_session_id, owner_user_id, provider_id, model_id, model_mode, category, archived_at, created_at,
            updated_at)
         VALUES (?, NULL, NULL, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, 'auto', 'chat', ?, ?, ?)`,
      ).run(
        id,
        input.opencodeAgentId ?? '',
        input.profileId ?? null,
        input.cwd,
        input.name || 'Untitled chat',
        input.projectId,
        input.sdkSessionId,
        input.ownerUserId,
        input.providerId ?? null,
        input.modelId ?? null,
        input.archivedAt,
        now,
        now,
      );
      appendRelayUpsert(db, 'agent_sessions', id);
      return this.findById(id);
    })();
  }

  /**
   * OCU-17 (#1058) — persist the isolated-worktree metadata on the session row.
   * Called after the worktree is created (before the session cwd is set to it).
   */
  setWorktree(
    id: string,
    worktree: { name: string; path: string; branch: string | null },
  ): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions
           SET worktree_name = ?, worktree_path = ?, worktree_branch = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(worktree.name, worktree.path, worktree.branch, now, id).changes);
  }

  /**
   * OCU-18 (#1059) — clear the isolated-worktree metadata after the engine
   * worktree has been removed (the "Remove worktree" Changes-tab action).
   * The session row itself is untouched — only the badge-driving fields go null.
   */
  clearWorktree(id: string): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions
           SET worktree_name = NULL, worktree_path = NULL, worktree_branch = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, id).changes);
  }

  setAnthropicAccountSource(id: string, source: 'router' | 'pinned' | null): void {
    const now = new Date().toISOString(); this.mutateAndReplicate(id, db => db.prepare(
      `UPDATE agent_sessions SET anthropic_account_source=?, updated_at=? WHERE id=?`).run(source, now, id).changes);
  }
  setOpenaiAccountSource(id: string, source: 'router' | 'pinned' | null): void {
    const now = new Date().toISOString(); this.mutateAndReplicate(id, db => db.prepare(
      `UPDATE agent_sessions SET openai_account_source=?, updated_at=? WHERE id=?`).run(source, now, id).changes);
  }

  /** OpenAI sibling of {@link setAnthropicAccountId} (codex plugin spillover, PATCH). */
  setOpenaiAccountId(id: string, accountId: string | null): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET openai_account_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(accountId, now, id).changes);
  }

  /**
   * Task D — Update the Anthropic account a session is routed to. Called by
   * the spillover intake when the engine plugin fails over in place.
   */
  setAnthropicAccountId(id: string, accountId: string | null): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET anthropic_account_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(accountId, now, id).changes);
  }

  /**
   * #765 — Persist the resolved MCP scope (role slug + per-server allowed-tools
   * map JSON) onto the session row. Used by the interactive (ws_gateway) path,
   * where the session is created agent-less and the actual profile (e.g.
   * "secretary") is chosen per-turn in the composer; the scope must be recorded
   * on the row so it is auditable and survives a later resume.
   *
   * Both args may be null to clear the scope (unrestricted profile / no profile).
   */
  setMcpScope(id: string, mcpRole: string | null, mcpAllowedToolsJson: string | null): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET mcp_role = ?, mcp_allowed_tools_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(mcpRole, mcpAllowedToolsJson, now, id).changes);
  }

  updatePreview(id: string, preview: string, lastActivityAt: string): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET last_preview = ?, last_activity_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(preview, lastActivityAt, now, id).changes);
  }

  markClosed(id: string): void {
    this.updateStatus(id, 'closed');
  }

  /**
   * Persist the actual provider/model a session ran with — but ONLY when the
   * row has none yet. Sessions created without an explicit model pick (e.g.
   * instant "+ New") leave provider_id/model_id empty; opencode still runs a
   * default model (the bridged account), and the assistant message reports it.
   * Backfilling lets the context panel + the model-derived session icon show
   * the real model. Never overrides an explicit user selection.
   * Returns the updated row when a write happened, else null.
   */
  backfillModel(id: string, providerId: string, modelId: string): AgentSession | null {
    if (!providerId || !modelId) return null;
    const now = new Date().toISOString();
    const changes = this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions
           SET provider_id = ?, model_id = ?, updated_at = ?
         WHERE id = ? AND (provider_id IS NULL OR provider_id = '')`,
      )
      .run(providerId, modelId, now, id).changes);
    return changes > 0 ? this.findById(id) : null;
  }

  /**
   * #1485 S3a-2 — durably marks a freshly-created session as workflow-owned,
   * atomically and BEFORE any engine work (called from the workflow stage
   * dispatcher's `onSessionCreated`). `WHERE workflow_run_id IS NULL` makes
   * this a one-shot write per session row (each dispatch attempt always
   * creates a brand-new session, so this guards against an unexpected repeat
   * call rather than a real steady-state race). Returns false when the
   * binding could not be persisted — callers must fail the dispatch closed
   * before the model is ever called.
   */
  bindWorkflowSession(id: string, workflowRunId: string, workflowStageExecutionId: string): boolean {
    const changes = this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions
           SET workflow_run_id = ?, workflow_stage_execution_id = ?, updated_at = ?
         WHERE id = ? AND workflow_run_id IS NULL`,
      )
      .run(workflowRunId, workflowStageExecutionId, new Date().toISOString(), id).changes);
    return changes > 0;
  }

  /** #1485 S3b — is this session (or would a completion for it be) workflow-owned? */
  getWorkflowBinding(id: string): { workflowRunId: string; workflowStageExecutionId: string } | null {
    const row = getDb()
      .prepare(`SELECT workflow_run_id, workflow_stage_execution_id FROM agent_sessions WHERE id = ?`)
      .get(id) as { workflow_run_id: string | null; workflow_stage_execution_id: string | null } | undefined;
    if (!row?.workflow_run_id || !row.workflow_stage_execution_id) return null;
    return { workflowRunId: row.workflow_run_id, workflowStageExecutionId: row.workflow_stage_execution_id };
  }

  /**
   * OPC-M1-4 — Persist error state on the session row.
   * Replaces the in-memory setTimeout sentinel: error is now durable and
   * survives bridge restarts. Clearing happens only on an explicit user action.
   */
  setErrorStatus(id: string, message: string): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET status = 'error', status_message = ?, updated_at = ? WHERE id = ?`,
      )
      .run(message, now, id).changes);
  }

  /**
   * OPC-M1-4 — Clear error state on explicit user action (new prompt / resume).
   * Transitions status to 'working' and nulls out status_message.
   * No-op if the session is not in status='error'.
   */
  clearErrorStatus(id: string): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET status = 'working', status_message = NULL, updated_at = ? WHERE id = ? AND status = 'error'`,
      )
      .run(now, id).changes);
  }

  /** Hard-delete a single session row. Foreign-key cascade removes messages. */
  /**
   * Every local descendant of `id` (delegated, task-tool and nested children), deepest first,
   * so a caller deleting the tree never leaves a row whose parent is already gone.
   */
  listDescendantsDeepestFirst(id: string): AgentSession[] {
    const rows = getDb()
      .prepare(
        `WITH RECURSIVE tree(id, depth) AS (
           SELECT id, 1 FROM agent_sessions WHERE parent_session_id = ?
           UNION
           SELECT child.id, tree.depth + 1 FROM agent_sessions child
           JOIN tree ON child.parent_session_id = tree.id
           WHERE tree.depth < 64
         )
         SELECT session.* FROM agent_sessions session
         JOIN (SELECT id, MAX(depth) AS depth FROM tree GROUP BY id) ranked ON ranked.id = session.id
         ORDER BY ranked.depth DESC, session.created_at DESC`,
      )
      .all(id) as AgentSessionRow[];
    return rows.map(rowToModel);
  }

  /** Retain the only durable private design/media owner/project authorization link. */
  assertPrivateArtifactDeletionAllowed(id: string): void {
    const session = this.findById(id);
    if (!session || canReadWorkspaceSession(session, undefined)) return;
    const db = getDb();
    const ids = [session.id, session.sdkSessionId];
    const referenced = db.prepare('SELECT 1 FROM agent_designs WHERE session_id IN (?,?) LIMIT 1').get(...ids) ||
      db.prepare('SELECT 1 FROM media_artifacts WHERE session IN (?,?) LIMIT 1').get(...ids);
    if (referenced) throw AppError.conflict('Remove the private session artifact records before deleting its authorization link');
  }

  deleteById(id: string): number {
    const db = getDb();
    initializeMobileOpenCodeOwnershipSchema(db);
    return db.transaction(() => {
      this.assertPrivateArtifactDeletionAllowed(id);
      const session = db.prepare(
        `SELECT sdk_session_id, owner_user_id, project_id
           FROM agent_sessions
          WHERE id = ?`,
      ).get(id) as {
        sdk_session_id: string | null;
        owner_user_id: number | null;
        project_id: string | null;
      } | undefined;
      if (
        session?.sdk_session_id &&
        session.owner_user_id !== null &&
        session.project_id !== null
      ) {
        db.prepare(
          `DELETE FROM mobile_opencode_resource_owners
            WHERE resource_kind = 'session'
              AND resource_id = ?
              AND owner_user_id = ?
              AND project_id = ?`,
        ).run(
          session.sdk_session_id,
          session.owner_user_id,
          session.project_id,
        );
      }
      const changes = db.prepare(`DELETE FROM agent_sessions WHERE id = ?`).run(id).changes;
      if (changes > 0) appendRelayDelete('agent_sessions', id);
      return changes;
    })();
  }

  /** #602 — update agent_kind for agent-less sessions on first model pick. */
  updateAgentKind(id: string, agentKind: string): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET agent_kind = ?, updated_at = ? WHERE id = ?`,
      )
      .run(agentKind, now, id).changes);
  }

  updatePermissionMode(id: string, mode: PermissionMode): void {
    const now = new Date().toISOString();
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET permission_mode = ?, updated_at = ? WHERE id = ?`,
      )
      .run(mode, now, id).changes);
  }

  updateFields(
    id: string,
    fields: {
      name?: string;
      profileId?: RhythmProfileId | null;
      opencodeAgentId?: OpenCodeAgentId | null;
      providerId?: string | null;
      modelId?: string | null;
      modelMode?: SessionModelMode;
      routerVariant?: string | null;
      agentMode?: string | null;
      permissionMode?: PermissionMode;
      approvalBypassExplicit?: boolean;
      thinkingBudget?: number | null;
      fastMode?: boolean;
    },
  ): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (fields.routerVariant !== undefined) {
      sets.push('router_variant = ?');
      values.push(fields.routerVariant);
    } else {
      const current = fields.providerId !== undefined || fields.modelId !== undefined ? this.findById(id) : null;
      if (fields.modelMode !== undefined || fields.providerId !== undefined && fields.providerId !== current?.providerId ||
          fields.modelId !== undefined && fields.modelId !== current?.modelId) sets.push('router_variant = NULL');
    }
    if (fields.name !== undefined) {
      sets.push('name = ?');
      values.push(fields.name);
    }
    if (fields.profileId !== undefined) {
      sets.push('profile_id = ?');
      values.push(fields.profileId);
    }
    if (fields.opencodeAgentId !== undefined) {
      sets.push('agent_kind = ?');
      values.push(fields.opencodeAgentId ?? '');
    }
    if (fields.providerId !== undefined) {
      sets.push('provider_id = ?');
      values.push(fields.providerId);
    }
    if (fields.modelId !== undefined) {
      sets.push('model_id = ?');
      values.push(fields.modelId);
    }
    if (fields.modelMode !== undefined) {
      sets.push('model_mode = ?');
      values.push(normalizeSessionModelMode(fields.modelMode));
      // Choosing Auto again forgets the router's earlier pick.
      if (normalizeSessionModelMode(fields.modelMode) === 'auto') sets.push('router_decided_at = NULL');
    }
    if (fields.agentMode !== undefined) {
      sets.push('agent_mode = ?');
      values.push(fields.agentMode);
    }
    if (fields.permissionMode !== undefined) {
      sets.push('permission_mode = ?');
      values.push(fields.permissionMode);
    }
    if (fields.approvalBypassExplicit !== undefined) {
      sets.push('approval_bypass_explicit = ?');
      values.push(fields.approvalBypassExplicit ? 1 : 0);
    }
    if (fields.thinkingBudget !== undefined) {
      sets.push('thinking_budget = ?');
      values.push(fields.thinkingBudget);
    }
    if (fields.fastMode !== undefined) {
      sets.push('fast_mode = ?');
      values.push(fields.fastMode ? 1 : 0);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(id);
    this.mutateAndReplicate(id, (db) => db
      .prepare(`UPDATE agent_sessions SET ${sets.join(', ')} WHERE id = ?`)
      .run(...values).changes);
  }

  /** Persist the router's pick for an auto session; modelMode stays 'auto'. */
  setRouterDecision(
    id: string,
    pick: { providerId: string; modelId: string; decidedAt: string; variant?: string | null },
  ): void {
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET provider_id = ?, model_id = ?, router_variant = ?, router_decided_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(pick.providerId, pick.modelId, pick.variant ?? null, pick.decidedAt, new Date().toISOString(), id).changes);
  }

  /** C2-only Grid commit: compare the entire captured root route/authority row before any account or model write. */
  commitGuardedGridRoute(
    id: string,
    expected: AgentSession,
    pick: { providerId: string; modelId: string; variant: string | null; accountProvider: 'anthropic' | 'openai' | null; accountId: string | null },
    applyAccount: () => void,
  ): boolean {
    const currentAccountId = pick.accountProvider === 'anthropic' ? expected.anthropicAccountId
      : pick.accountProvider === 'openai' ? expected.openaiAccountId : null;
    const currentAccountSource = pick.accountProvider === 'anthropic' ? expected.anthropicAccountSource
      : pick.accountProvider === 'openai' ? expected.openaiAccountSource : null;
    if (currentAccountId && currentAccountSource !== 'router' && currentAccountId !== pick.accountId) return false;
    const accountColumn = pick.accountProvider === 'anthropic' ? 'anthropic_account_id'
      : pick.accountProvider === 'openai' ? 'openai_account_id' : null;
    const sourceColumn = pick.accountProvider === 'anthropic' ? 'anthropic_account_source'
      : pick.accountProvider === 'openai' ? 'openai_account_source' : null;
    const accountUpdate = accountColumn && sourceColumn && pick.accountId
      ? `, ${accountColumn} = ?, ${sourceColumn} = ?` : '';
    const accountValues = accountUpdate ? [pick.accountId, currentAccountId && currentAccountSource !== 'router' ? 'pinned' : 'router'] : [];
    const now = new Date().toISOString();
    const changes = this.mutateAndReplicate(id, (db) => {
      const updated = db.prepare(`UPDATE agent_sessions SET provider_id = ?, model_id = ?, router_variant = ?,
        router_decided_at = ?, updated_at = ? ${accountUpdate}
        WHERE id = ? AND model_mode = 'auto' AND owner_user_id IS ? AND project_id IS ?
          AND profile_id IS ? AND sdk_session_id IS ? AND cwd IS ?
          AND parent_session_id IS NULL AND is_system = 0 AND category = 'chat' AND archived_at IS NULL
          AND provider_id IS ? AND model_id IS ? AND router_decided_at IS ? AND router_variant IS ?
          AND anthropic_account_id IS ? AND anthropic_account_source IS ?
          AND openai_account_id IS ? AND openai_account_source IS ?
          AND permission_mode IS ? AND approval_bypass_explicit = ?
          AND thinking_budget IS ? AND fast_mode = ?`)
        .run(pick.providerId, pick.modelId, pick.variant, now, now, ...accountValues,
          id, expected.ownerUserId, expected.projectId, expected.profileId, expected.sdkSessionId, expected.cwd,
          expected.providerId, expected.modelId, expected.routerDecidedAt, expected.routerVariant,
          expected.anthropicAccountId, expected.anthropicAccountSource, expected.openaiAccountId, expected.openaiAccountSource,
          expected.permissionMode, expected.approvalBypassExplicit ? 1 : 0,
          expected.thinkingBudget, expected.fastMode ? 1 : 0).changes;
      if (updated) applyAccount();
      return updated;
    });
    return changes === 1;
  }

  /** Forget the router's pick so the next prompt is routed again. */
  clearRouterDecision(id: string): void {
    this.mutateAndReplicate(id, (db) => db
      .prepare(`UPDATE agent_sessions SET router_decided_at = NULL, router_variant = NULL, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id).changes);
  }

  /** Set or clear archived_at. Returns the updated row or null if not found. */
  setArchived(id: string, archived: boolean): AgentSession | null {
    const now = new Date().toISOString();
    const archivedAt = archived ? now : null;
    this.mutateAndReplicate(id, (db) => db
      .prepare(
        `UPDATE agent_sessions SET archived_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(archivedAt, now, id).changes);
    return this.findById(id);
  }

  /**
   * #743 — Upsert a local row for a delegated child (subagent) session.
   *
   * Called by the stream bridge when a `session.created` event arrives with
   * a non-null parentID in `properties.info`. The parent is identified by its
   * SDK session id; we look up the local parent row and store its local id as
   * `parent_session_id` on the child row.
   *
   * The upsert key is the child's SDK session id (`sdk_session_id`). Repeated
   * events repair the parent's authoritative scope without duplicating the
   * row. When the parent SDK id is not mapped yet, the unresolved edge is
   * stored durably and this call returns null; setSdkSessionId drains it when
   * the parent identity arrives.
   */
  upsertChildSession(
    childSdkSessionId: string,
    parentSdkSessionId: string,
    title: string,
    cwd: string,
    mcpAllowedToolsJson?: string | null,
  ): AgentSession | null {
    const db = getDb();
    initializeMobileOpenCodeOwnershipSchema(db);
    return db.transaction(() => {
      // Look up the local parent row by its SDK session id. Stream-created
      // children are part of the same user/project catalog as their parent.
      const now = new Date().toISOString();
      const parentRow = this.findParentScopeBySdkSessionId(
        db,
        parentSdkSessionId,
      );
      if (!parentRow) {
        // session.created can beat the caller's setSdkSessionId. Persist the
        // unresolved edge instead of relying on a process-local retry; the
        // parent-arrival path above drains it transactionally.
        db.prepare(
          `INSERT INTO agent_pending_child_sessions
             (child_sdk_session_id, parent_sdk_session_id, title, cwd,
              mcp_allowed_tools_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(child_sdk_session_id) DO UPDATE SET
             parent_sdk_session_id = excluded.parent_sdk_session_id,
             title = excluded.title,
             cwd = excluded.cwd,
             mcp_allowed_tools_json = COALESCE(
               excluded.mcp_allowed_tools_json,
               agent_pending_child_sessions.mcp_allowed_tools_json
             ),
             updated_at = excluded.updated_at`,
        ).run(
          childSdkSessionId,
          parentSdkSessionId,
          title,
          cwd,
          mcpAllowedToolsJson ?? null,
          now,
          now,
        );
        return null;
      }

      const child = this.upsertResolvedChildSession(
        db,
        parentRow,
        childSdkSessionId,
        title,
        cwd,
        mcpAllowedToolsJson ?? null,
        now,
      );
      db.prepare(
        `DELETE FROM agent_pending_child_sessions
          WHERE child_sdk_session_id = ?`,
      ).run(childSdkSessionId);
      return child;
    })();
  }

  deleteOlderThan(cutoffIso: string): number {
    const db = getDb();
    return db.transaction(() => {
      const rows = db
        .prepare(`SELECT id FROM agent_sessions WHERE status = 'closed' AND created_at < ?`)
        .all(cutoffIso) as Array<{ id: string }>;
      // Preflight the entire set before any deletion: no partial count or quiet skip.
      for (const row of rows) this.assertPrivateArtifactDeletionAllowed(row.id);
      const changes = db
        .prepare(`DELETE FROM agent_sessions WHERE status = 'closed' AND created_at < ?`)
        .run(cutoffIso).changes;
      for (const row of rows) appendRelayDelete('agent_sessions', row.id);
      return changes;
    })();
  }

  /**
   * #738-fix — Return the most-recently-used {providerID, modelID} pair from
   * any agent session that has both columns populated.
   *
   * Source: agent_sessions.provider_id + model_id, ordered by created_at DESC.
   * Used by AgentRunner.resolveRunModel() when the agent config has no preferred
   * model set and no hardcoded default has been provided by the caller.
   */
  findMostRecentlyUsedModel(): { providerID: string; modelID: string } | null {
    const row = getDb()
      .prepare(
        `SELECT provider_id, model_id FROM agent_sessions
         WHERE provider_id IS NOT NULL AND model_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as { provider_id: string; model_id: string } | undefined;
    if (!row) return null;
    return { providerID: row.provider_id, modelID: row.model_id };
  }

  /**
   * #738-fix — Reset orphaned 'running' sessions to 'error' on server restart.
   * Sessions left in status='running' from a previous crash would stay stuck
   * forever. Called by the scheduler on boot.
   */
  resetStaleRunning(message = 'Server restarted — run interrupted'): number {
    // #738-fix / #1002 — Reset orphaned in-flight sessions to 'error' on boot.
    // A headless run that dies BEFORE it enters 'running' stays stuck at
    // 'starting' forever (resetStaleRunning historically only freed 'running').
    // This runs boot-only (startAgentSchedulerJob), when nothing is genuinely
    // in-flight, so both 'running' and 'starting' orphans are safe to recover.
    const now = new Date().toISOString();
    const db = getDb();
    return db.transaction(() => {
      const rows = db
        .prepare(`SELECT id FROM agent_sessions WHERE status IN ('running', 'starting')`)
        .all() as Array<{ id: string }>;
      const changes = db.prepare(
        `UPDATE agent_sessions
         SET status = 'error', status_message = ?, updated_at = ?
         WHERE status IN ('running', 'starting')`,
      )
        .run(message, now).changes;
      for (const row of rows) appendRelayUpsert(db, 'agent_sessions', row.id);
      return changes;
    })();
  }

  /**
   * #1039 Cause C — runtime reaper for post-boot orphans. resetStaleRunning is
   * boot-only; a run that dies mid-flight AFTER boot (crash, killed process,
   * unhandled reject) leaves its row stuck in 'starting'/'running' until the
   * NEXT restart. Called each scheduler tick to recover those without a restart.
   * Only rows whose updated_at is older than `maxAgeMs` are reset, so a run that
   * is legitimately in-flight (bounded by AGENT_RUN_TIMEOUT_MS, default 600s) is
   * never killed — pass a cutoff comfortably beyond that bound.
   */
  reapStuckSessions(
    maxAgeMs: number,
    message = 'Run interrupted — no result before reaper cutoff',
  ): number {
    const now = Date.now();
    const cutoff = new Date(now - maxAgeMs).toISOString();
    const db = getDb();
    return db.transaction(() => {
      const rows = db.prepare(
        `SELECT id FROM agent_sessions
         WHERE status IN ('running', 'starting') AND updated_at < ?`,
      ).all(cutoff) as Array<{ id: string }>;
      const changes = db.prepare(
        `UPDATE agent_sessions
         SET status = 'error', status_message = ?, updated_at = ?
         WHERE status IN ('running', 'starting') AND updated_at < ?`,
      )
        .run(message, new Date(now).toISOString(), cutoff).changes;
      for (const row of rows) appendRelayUpsert(db, 'agent_sessions', row.id);
      return changes;
    })();
  }
}
