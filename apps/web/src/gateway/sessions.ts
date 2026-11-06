import { invalidateWorkspaceAccess } from './workspace-access';
import type { Profile, Session, TranscriptBlock, TranscriptMessage } from '../types';
import type { GatewayMode } from '.';

export type SessionWireEvent = {
  v?: number;
  type: string;
  id?: string;
  data?: unknown;
  session?: unknown;
  messageId?: string;
  partId?: string;
  field?: string;
  delta?: string;
  working?: boolean;
  status?: string;
  attempt?: number;
  reason?: string;
  part?: unknown;
  info?: unknown;
  message?: string;
  // notification.push frame — apps/api_server/src/controllers/notifications_agent_controller.ts:6-32;
  // broadcast shape {v:1,type:'notification.push',id,title,body} at apps/api_server/src/app.ts:155-157.
  title?: string;
  body?: string;
  // post-m1-phase-5: permission.asked/permission.replied and question.asked/question.resolved
  // frames — canonical shapes only, never a raw engine literal. sessionId here is the LOCAL
  // session id (never the SDK id). apps/api_server/src/services/opencode_stream_bridge.ts:359-391,535-556;
  // apps/api_server/src/controllers/agent_sessions_controller.ts:1369-1417,1423-1502.
  sessionId?: string;
  permissionID?: string;
  directory?: string;
  tool?: string;
  patterns?: string[];
  createdAt?: string;
  requestId?: string;
  callId?: string;
  questions?: unknown[];
  rejected?: boolean;
  // session.spillover — apps/api_server/src/services/turn_redispatch.ts
  // (cross-provider cascade hop) and routes/opencode_spillover_routes.ts
  // (same-provider Anthropic account failover). `reason` is shared above.
  fromAccountId?: string | null;
  toAccountId?: string | null;
  toProvider?: string;
  toModel?: string;
  toTier?: string;
};
export type SessionSocket = { send(frame: unknown): void; close(): void };
export type TranscriptPageInfo = { nextCursor: string | null; hasMore: boolean };
// E20 extends the existing view model locally, without changing shared store contracts.
export type SessionCatalogEntry = Session & {
  lastActivityAt?: string | null;
  lastPreview?: string | null;
  category?: string;
  archivedAt?: string | null;
  hasChildren?: boolean;
  childCount?: number;
  runningChildCount?: number;
};
export type SessionListQuery = {
  scope?: Session['scope'] | 'self_improvement';
  projectId?: string;
  search?: string;
  archivedOnly?: boolean;
  parentId?: string;
  cursor?: string;
};
export type SessionListPage = { sessions: SessionCatalogEntry[]; ancestors: SessionCatalogEntry[]; pageInfo: TranscriptPageInfo };
export type SessionSort = 'newest' | 'oldest' | 'name' | 'activity' | 'status';
export type IdentityProfile = Profile & { autoApproveActions?: boolean; reasoningEffort?: string | null; revision?: number };
// needsVerification: mirrors the #1572 catalog contract's available:'unknown' rows — the
// provider is authorized and the model is not known-unavailable, but entitlement could not
// be confirmed. Selectable, but the curation UI must show it as unverified rather than solid.
export type ModelChoice = { providerId: string; modelId: string; label: string; contextLimit?: number; needsVerification?: boolean };
export type AccountChoice = { id: string; label: string; status: string; isDefault?: boolean; email?: string };
// Shared "<label> · default" / "<label> · needs sign-in" wording for every account picker
// (session settings, new-session, Profiles). Marks default from the API's defaultAccountId
// (via AccountChoice.isDefault), never from an account id that happens to spell "default".
export const accountOptionLabel = (a: AccountChoice) => a.isDefault ? `${a.label} · default` : a.status && a.status !== 'ok' ? `${a.label} · needs sign-in` : a.label;
export type ModelVisibilityEntry = { provider: string; modelId: string; visible: boolean };
// #1580 S2 — one row per provider/model from GET /agents/models/catalog/full (unfiltered: includes
// hidden and unavailable rows, unlike models()/gateway's picker-facing catalog). This is the
// provider-first curation screen's data source; `visible` here already folds in the persisted
// agent_model_visibility override, so it doubles as the switch's current on/off state.
export type ModelCatalogEntry = {
  provider: string; modelId: string; displayName: string;
  authorized: boolean; available: boolean | 'unknown'; visible: boolean;
  availabilityReason: string; connectUrl?: string;
};
export type CustomProviderInput = { providerId: string; name: string; baseURL: string; apiKey?: string };
export type CustomProviderTestResult = { ok: true; providerId: string; modelCount: number; models: Array<{ id: string; name: string }> };
export type SessionSettings = { modelMode?: 'auto' | 'fixed'; name?: string; profileId?: string | null; providerId?: string | null; modelId?: string | null; thinkingBudget?: number | null; permissionMode?: string; fastMode?: boolean; anthropicAccountId?: string; openaiAccountId?: string };
export type RouterPick = { providerId: string; modelId: string; source: string };
export type RouterBackend = 'local' | 'jev' | 'custom' | 'systemone' | 'openai_decisions';
export type RouterFeatureMode = 'default' | 'off' | 'shadow' | 'on';
export type RouterFeatureKey = 'model_routing' | 'tool_ranking' | 'memory_ranking' | 'capacity_routing';
export type RouterScoreScale = 'auto' | 'probability' | 'logit';
export type RouterTier = 'cheap' | 'standard' | 'frontier';
export type RouterTierSource = 'cost' | 'heuristic' | 'override';
export type RouterCatalogModel = {
  providerID: string; modelID: string; name: string; family?: string | null;
  tier: RouterTier; tierSource: RouterTierSource;
  costOutputUsd?: number | null; costInputUsd?: number | null;
  releaseDate?: string | null; contextLimit?: number | null; excluded: boolean;
  /** false = available but not enabled in Models curation, so not routable. Absent (older engines) = enabled. */
  enabled?: boolean;
  /** Effort variants the engine exposes for this model (Grid clamps to these). */
  variants?: string[];
};
export type RouterTierMode = 'auto' | 'manual';
export type RouterTierThresholds = { mode?: RouterTierMode; cheapMaxOutputUsd: number; frontierMinOutputUsd: number; derivedFromModels?: number };
/** PUT shape: numbers are sent only in manual mode. */
export type RouterTierInput = { mode: 'auto' } | { mode: 'manual'; cheapMaxOutputUsd: number; frontierMinOutputUsd: number };
export type RouterCatalog = { fetchedAt?: string | null; models: RouterCatalogModel[]; tiers: RouterTierThresholds; curatedCount?: number; reason?: 'no_curated_models' };
export type RouterConfig = {
  backend: RouterBackend;
  local: { baseUrl: string; model: string; scoreScale: RouterScoreScale };
  jev: { baseUrl: string; model: string; hasApiKey: boolean };
  custom: { baseUrl: string; model: string; scoreScale: RouterScoreScale; hasApiKey: boolean };
  /** Absent on servers that predate the System One backend. */
  systemone?: { baseUrl: string; model: string; hasApiKey: boolean };
  openaiDecisions?: { baseUrl: string; model: string; hasApiKey: boolean };
  timeoutMs: number;
  remoteDataConsent: boolean;
  features: Record<RouterFeatureKey, RouterFeatureMode>;
  routing?: { engine: 'legacy' | 'grid' };
  lockedByEnv: string[];
  /** Live model catalog the router chooses among; absent/empty when the engine is not running. */
  catalog?: RouterCatalog | null;
  effective?: { backend: string; baseUrl: string; model: string; features?: Record<string, string> };
};
/** Partial write shape; apiKey is write-only ('' clears). */
export type RouterConfigInput = {
  backend?: RouterBackend;
  local?: Partial<RouterConfig['local']>;
  jev?: { baseUrl?: string; model?: string; apiKey?: string };
  custom?: Partial<Omit<RouterConfig['custom'], 'hasApiKey'>> & { apiKey?: string };
  systemone?: { baseUrl?: string; model?: string; apiKey?: string };
  openaiDecisions?: { baseUrl?: string; model?: string; apiKey?: string };
  timeoutMs?: number;
  remoteDataConsent?: boolean;
  features?: Partial<Record<RouterFeatureKey, RouterFeatureMode>>;
  routing?: { engine?: 'legacy' | 'grid' };
  tiers?: RouterTierInput;
  /** Keyed "provider/model"; replaces the saved overrides. */
  tierOverrides?: Record<string, RouterTier>;
  excludedModels?: string[];
};
export type GridCategory = 'coding' | 'design' | 'knowledge';
export type GridTier = 1 | 2 | 3 | 4;
export type GridCandidate = { model: string; effort: string; cost_per_task: number };
export type GridFallback = { action: 'queue_or_degrade'; degraded_model: string } | { models: string[] };
/** GET /agent-decisions/grid — the router-grid.json policy the Grid engine loads per turn. */
export type RouterGridView = {
  source: 'file' | 'defaults' | 'defaults_after_invalid_file'; invalidReason: string | null; version: string;
  reserve_pct: number; coding_t1_prefer_astra: boolean;
  classifier: { model: string; tier_thresholds: [number, number, number]; can_queue_min_p: number; security_min_p: number; rules_default_tier: GridTier };
  models: Record<string, { price_in: number; price_out: number; long_prompt_threshold?: number; peak?: 'weekday' }>;
  routing: Record<GridCategory, Record<GridTier, GridCandidate[]>>;
  openrouter_fallback: Record<GridCategory, Record<GridTier, GridFallback>>;
  aliases: Partial<Record<GridCategory, GridCategory>>;
  efforts: string[];
  accounts: Array<{ provider: 'anthropic' | 'openai'; id: string; label: string | null; status: string | null }>;
  exhaustion: Array<{ provider: 'anthropic' | 'openai'; accountId: string; exhaustedUntil: number }>;
};
/** PUT body: routing/fallback replace whole categories; classifier merges. */
export type RouterGridInput = {
  routing?: Partial<Record<GridCategory, Record<GridTier, GridCandidate[]> | `SAME_AS:${GridCategory}`>>;
  openrouter_fallback?: Partial<Record<GridCategory, Record<GridTier, GridFallback>>>;
  reserve_pct?: number; coding_t1_prefer_astra?: boolean;
  classifier?: Partial<RouterGridView['classifier']>;
};
export type GridTraceStep = { action: string; tier: number; model?: string; accountId?: string; reason?: string };
export type RouterGridDecision = {
  at: string; mode: string; status: string; applied: boolean; sessionId: string | null;
  kind: string | null; reason: string | null; category: string | null; tier: number | null; tierUsed: number | null;
  classifierSource: string | null; classifierReason: string | null;
  model: string | null; provider: string | null; effortRequested: string | null; effortApplied: string | null;
  accountId: string | null; accountSource: string | null; degraded: boolean; errorName: string | null;
  trace: GridTraceStep[]; served: { servedModelId: string; requestModelId: string | null; at: string } | null;
};
export type RouterTestResult = { ok: boolean; backend?: string; model?: string; latencyMs?: number; ranked?: Array<{ text: string; score: number }>; message?: string; tier?: string; probabilities?: Record<string, number> };
export type TurnOverride = { profileId?: string; modelOverride?: { providerId: string; modelId: string } };
const statusOrder: Record<Session['status'], number> = { working: 0, starting: 1, idle: 2, error: 3, closed: 4, resumable: 5 };
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const timestamp = (value: string) => Date.parse(value) || 0;
export function compareSessions(a: SessionCatalogEntry, b: SessionCatalogEntry, sort: SessionSort): number {
  const activity = () => timestamp(b.lastActivityAt ?? b.createdAt) - timestamp(a.lastActivityAt ?? a.createdAt);
  const order = sort === 'name' ? compareText(a.name.toLowerCase(), b.name.toLowerCase())
    : sort === 'status' ? statusOrder[a.status] - statusOrder[b.status] || activity()
      : sort === 'activity' ? activity()
        : (timestamp(a.createdAt) - timestamp(b.createdAt)) * (sort === 'oldest' ? 1 : -1);
  return order || compareText(a.id, b.id);
}
// apps/api_server/src/services/tool_surface_estimator.ts:39-52.
export type ToolSurfaceServerEntry = { name: string; toolCount: number; estimatedTokens: number };
export type ToolSurfaceReport = { mcpRole: string | null; servers: ToolSurfaceServerEntry[]; builtins: ToolSurfaceServerEntry; totalToolCount: number; totalEstimatedTokens: number };

// post-m1-phase-6: canonical file/diff/worktree boundary shapes. Field vocabulary verified
// against apps/api_server/src/routes/agent_sessions_routes.ts:86-94,110-112,121-122 and
// apps/api_server/src/controllers/agent_sessions_controller.ts:2441-2539 (files/vcs proxy),
// :1616-1659 (worktree reset/remove), :1817-1846 (revert/unrevert).
export interface SessionFileEntry { name: string; type?: string }
export interface SessionFileStatusEntry { path: string; status?: string }
// GET /:id/files/content response spreads the engine body + a server-added `resolvedPath`
// (secret-bearing absolute path) — the gateway strips that field before it ever reaches a
// component; never forward it to the renderer (post-m1-p6-c2b).
export interface SessionFileContent { content?: string; type?: string; mimeType?: string; encoding?: string }
// GET /:id/diff — exactly @opencode-ai/sdk's FileDiff shape (node_modules/@opencode-ai/sdk/gen/types.gen.d.ts:32-38).
export interface SessionFileDiffEntry { file: string; before?: string; after?: string; patch?: string; patchOmitted?: string; additions: number; deletions: number }
// GET /:id/vcs/diff?mode=git|branch — canonical {file,patch?,additions,deletions,status?} (post-m1-p6-c2d).
export interface SessionVcsDiffEntry { file: string; patch?: string; additions: number; deletions: number; status?: string }
// GET /projects/:id/branches — apps/api_server/src/controllers/projects_controller.ts:161-175.
export interface ProjectBranches { current: string | null; local: string[]; recent: string[] }
export interface AgentProject { id: string; name: string; cwd?: string; vcsBranch?: string | null; archivedAt?: string | null; ownerUserId?: number | null }
export interface WorkspaceProjectMember { userId: number; name: string; email: string }

function mapAgentProject(value: unknown): AgentProject {
  const row = record(value);
  return { id: string(row.id), name: string(row.name), cwd: string(row.cwd),
    vcsBranch: typeof row.vcsBranch === 'string' ? row.vcsBranch : null,
    archivedAt: typeof row.archivedAt === 'string' ? row.archivedAt : null,
    ownerUserId: Number.isSafeInteger(row.ownerUserId) && Number(row.ownerUserId) > 0 ? Number(row.ownerUserId) : null };
}

export interface SessionGateway {
  readonly mode: GatewayMode;
  profiles(): Promise<IdentityProfile[]>;
  models?(): Promise<ModelChoice[]>;
  // #1580 — GET/PATCH /agent-models/visibility (issue #609 endpoints). The curation screen
  // reads current per-model visibility and writes it back as an exact {updates:[...]} batch;
  // callers must re-run models() afterward to refresh every picker (see store.refreshModels).
  modelVisibility?(): Promise<ModelVisibilityEntry[]>;
  setModelVisibility?(updates: ModelVisibilityEntry[]): Promise<void>;
  // #1580 S2 — GET /agents/models/catalog/full for the provider-first curation screen.
  modelCatalogFull?(): Promise<ModelCatalogEntry[]>;
  testCustomProvider?(input: CustomProviderInput): Promise<CustomProviderTestResult>;
  saveCustomProvider?(input: CustomProviderInput): Promise<{ ok: true; pending?: boolean; providerId: string; modelCount: number }>;
  accounts?(): Promise<AccountChoice[]>;
  startAccountLogin?(input: { accountId: string; label: string }): Promise<{ authorizationUrl: string }>;
  completeAccountLogin?(input: { accountId: string; code: string }): Promise<void>;
  setDefaultAccount?(accountId: string): Promise<void>;
  removeAccount?(accountId: string): Promise<void>;
  renameAccount?(accountId: string, label: string): Promise<void>;
  // Multi-account OpenAI (ChatGPT/Codex OAuth) — /opencode/auth/openai/accounts. The default is
  // the one account the engine uses for ALL OpenAI requests (no per-session selection).
  openaiAccounts?(): Promise<AccountChoice[]>;
  startOpenAIAccountLogin?(input: { accountId: string; label?: string }): Promise<{ authorizationUrl: string }>;
  completeOpenAIAccountLogin?(input: { accountId: string; code: string }): Promise<void>;
  setDefaultOpenAIAccount?(accountId: string): Promise<{ engineUpdated: boolean }>;
  renameOpenAIAccount?(accountId: string, label: string): Promise<void>;
  removeOpenAIAccount?(accountId: string): Promise<void>;
  // Provider auth — apps/api_server/src/routes/opencode_auth_routes.ts:17-105.
  authProviders?(): Promise<string[]>;
  authorizeProvider?(provider: string, method: number): Promise<{ authUrl: string; instructions: string }>;
  completeProviderAuth?(provider: string, code: string, method: number): Promise<void>;
  saveProviderApiKey?(provider: string, apiKey: string): Promise<void>;
  patchSettings?(localId: string, input: SessionSettings): Promise<Session>;
  // Auto mode: the model the router actually used last (latest dispatch of GET .../model-provenance).
  // Resolves null when unavailable (Postgres, no dispatches yet, old server).
  modelProvenance?(localId: string): Promise<RouterPick | null>;
  // Router backend settings — /agent-decisions/config (local-only, agent-execution gated).
  getRouterConfig?(): Promise<RouterConfig>;
  saveRouterConfig?(input: RouterConfigInput): Promise<RouterConfig>;
  testRouterConfig?(draft: RouterConfigInput): Promise<RouterTestResult>;
  // Grid routing policy — /agent-decisions/grid (same file the Grid engine reads per turn).
  getRouterGrid?(): Promise<RouterGridView>;
  saveRouterGrid?(input: RouterGridInput): Promise<RouterGridView>;
  lastGridDecision?(): Promise<RouterGridDecision | null>;
  archive?(localId: string, archived: boolean): Promise<void>;
  fork?(localId: string, messageId: string): Promise<Session>;
  summarize?(localId: string): Promise<void>;
  init?(localId: string): Promise<void>;
  list(): Promise<Session[]>;
  listPage?(query: SessionListQuery): Promise<SessionListPage>;
  projectLabels?(): Promise<AgentProject[]>;
  projectMembers?(id: string): Promise<WorkspaceProjectMember[]>;
  projectShareOptions?(id: string): Promise<WorkspaceProjectMember[]>;
  shareProject?(id: string, userId: number): Promise<WorkspaceProjectMember[]>;
  revokeProjectMember?(id: string, userId: number): Promise<void>;
  createProject?(input: { name: string; cwd: string }): Promise<AgentProject>;
  detail(localId: string): Promise<Session>;
  create(input: { profileId: string; cwd: string; name: string; projectId?: string; isolateWorktree: boolean; worktreeName?: string; branch?: string; createBranch?: boolean; stash?: 'stash' | 'discard'; taskId?: string; taskTitle?: string; anthropicAccountId?: string }): Promise<Session>;
  // post-m1-phase-6 c1b/c2a: GET /:id/files/find-files?query&limit&type — returns relative paths.
  findFiles(localId: string, query: string, opts?: { limit?: number; type?: 'file' | 'directory' }): Promise<string[]>;
  // GET /:id/files/list?path — engine-shaped entries scoped to the session/worktree directory.
  listFiles(localId: string, path?: string): Promise<SessionFileEntry[]>;
  // GET /:id/files/content?path — never exposes the server's `resolvedPath`.
  fileContent(localId: string, path: string): Promise<SessionFileContent>;
  // GET /:id/files/status
  fileStatus(localId: string): Promise<SessionFileStatusEntry[]>;
  // GET /:id/diff — canonical session FileDiff[] (post-m1-p6-c2c).
  sessionDiff(localId: string): Promise<SessionFileDiffEntry[]>;
  // GET /:id/vcs/diff?mode=git|branch (post-m1-p6-c2d).
  vcsDiff(localId: string, mode: 'git' | 'branch'): Promise<SessionVcsDiffEntry[]>;
  // GET /:id/vcs/diff/raw — raw text/x-diff patch, never re-encoded (post-m1-p6-c2e).
  vcsDiffRaw(localId: string): Promise<string>;
  // POST /:id/revert {messageId} / POST /:id/unrevert (post-m1-p6-c2f).
  revert(localId: string, messageId: string): Promise<{ revertedMessageId?: string } | void>;
  unrevert(localId: string): Promise<{ revertedMessageId?: string } | void>;
  // POST /:id/worktree/reset — surfaces the bounded 502 WORKTREE_RESET_FAILED (post-m1-p6-c3d).
  resetWorktree(localId: string): Promise<void>;
  // POST /:id/worktree/remove — surfaces the bounded 502 WORKTREE_REMOVE_FAILED; returns the
  // updated session with worktree metadata cleared (post-m1-p6-c3e).
  removeWorktreeSession(localId: string): Promise<Session>;
  // GET /projects/:id/branches (post-m1-p6-c3a).
  branches(projectId: string): Promise<ProjectBranches>;
  // #841 — GET /:id/tool-surface — apps/api_server/src/controllers/agent_sessions_controller.ts:2199-2260,
  // apps/api_server/src/services/tool_surface_estimator.ts:39-52 (post-m1-p5-c3f).
  toolSurface(localId: string): Promise<ToolSurfaceReport>;
  // post-m1-p5-c3f: real and callable, but always rejects. The opencode engine has no primitive
  // to execute a single MCP tool for a session outside a model-originated MCP App interactive
  // binding (client.session.mcpAppExecution needs a live callId+proof issued FOR that specific
  // model-created request — opencode_client_service.ts:2741-2764); there is no generic "run this
  // tool now" endpoint (checked the full tool.*/mcp.* surface in
  // services/mobile_opencode_operations.generated.ts). Honest rejection here, not a fabricated
  // success, until the engine gains that capability.
  dispatchMcp(localId: string, server: string, tool: string, args: Record<string, unknown>): Promise<never>;
  createProfile(input: ProfileMutation): Promise<IdentityProfile>;
  patchProfile(id: string, input: Partial<ProfileMutation>, expectedRevision?: number): Promise<IdentityProfile>;
  deleteProfile(id: string): Promise<void>;
  hardDelete(localId: string): Promise<void>;
  cancel(localId: string): Promise<void>;
  resume(localId: string): Promise<Session>;
  // post-m1-phase-5 c1e: the ONLY supported values are the canonical default|acceptEdits|plan|
  // bypassPermissions — display labels never cross this boundary. PATCH body is exactly
  // {permissionMode}. apps/api_server/src/models/agent_session.ts:22-34,92.
  updatePermissionMode(localId: string, mode: string): Promise<void>;
  childMessages(parentLocalId: string, childSdkId: string): Promise<TranscriptMessage[]>;
  // post-m1-phase-4 c2f: canonical older-page pagination.
  // apps/api_server/src/controllers/agent_sessions_controller.ts:2365-2393 — GET .../messages?limit=&before=
  // returns { messages, pageInfo: { nextCursor, hasMore } }.
  pageOlder(localId: string, before: string): Promise<{ messages: TranscriptMessage[]; pageInfo: TranscriptPageInfo }>;
  /** onReconnect fires after every OPEN that is not the first — never on initial connect. */
  connect(onEvent: (event: SessionWireEvent) => void, onError: () => void, onReconnect?: () => void): SessionSocket;
}

export interface ProfileMutation {
  autoApproveActions?: boolean;
  reasoningEffort?: string | null;
  label: string;
  icon: string;
  enabled: boolean;
  isAgent: boolean;
  isManager: boolean;
  systemPrompt: string | null;
  allowedMcpsJson: string | null;
  allowedSkillsJson: string | null;
  corePermissionsJson: string | null;
  allowedDelegatesJson: string | null;
  presetId: string | null;
  sortOrder: number;
  modelProvider: string | null;
  modelId: string | null;
  ocAgent: string | null;
  sessionSelectable: boolean;
  modelTierHint: string | null;
  defaultAnthropicAccountId: string | null;
  defaultOpenaiAccountId: string | null;
}

// #1580 — discards a response that started before a newer one began (a gateway or account
// switch mid-flight). Mirrors the `generation` fencing already used by the transcript reducer:
// begin() hands the caller a token to check with isCurrent() once its request resolves.
export function createGenerationGuard() {
  let generation = 0;
  return {
    begin: (): number => ++generation,
    isCurrent: (token: number): boolean => token === generation,
  };
}

export class SessionGatewayError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const failureText = (status: number, operation: string) => {
  const label: Record<number, string> = { 0: 'Session service unavailable', 401: 'Authentication required', 403: 'Forbidden', 404: 'Session not found' };
  return label[status] ?? `${operation} failed (${status})`;
};

async function response<T>(operation: string, request: Promise<Response>): Promise<T> {
  try {
    const result = await request;
    if (!result.ok) {
      // Prefer the server's own explanation (e.g. the 410 "SDK session ... no longer
      // exists" body) over a generic label — callers (resume's start-fresh state)
      // need the honest, specific text, not a collapsed "Session not found".
      let detail: string | undefined;
      try {
        const body = await result.clone().json();
        if (body && typeof body === 'object' && typeof (body as Record<string, unknown>).error === 'string') {
          detail = (body as Record<string, unknown>).error as string;
        }
      } catch { /* body is not JSON — fall back to the generic label */ }
      throw new SessionGatewayError(result.status, detail ?? failureText(result.status, operation));
    }
    return result.status === 204 ? undefined as T : await result.json() as T;
  } catch (error) {
    if (error instanceof SessionGatewayError) throw error;
    throw new SessionGatewayError(0, failureText(0, operation));
  }
}

async function customProviderResponse<T>(request: Promise<Response>): Promise<T> {
  try {
    const result = await request;
    if (!result.ok) {
      const body = record(await result.clone().json().catch(() => null));
      throw new SessionGatewayError(result.status, string(body.message, 'The provider request failed. Check the fields and try again.'));
    }
    return await result.json() as T;
  } catch (error) {
    if (error instanceof SessionGatewayError) throw error;
    throw new SessionGatewayError(0, 'The local provider service is unavailable. Try again after the local runtime reconnects.');
  }
}

async function routerConfigResponse<T>(request: Promise<Response>): Promise<T> {
  try {
    const result = await request;
    if (!result.ok) {
      const body = record(await result.clone().json().catch(() => null));
      throw new SessionGatewayError(result.status, string(body.message, string(body.error, 'The router settings request failed.')));
    }
    return await result.json() as T;
  } catch (error) {
    if (error instanceof SessionGatewayError) throw error;
    throw new SessionGatewayError(0, 'The local decision service is unavailable. Try again after the local runtime reconnects.');
  }
}

const string = (value: unknown, fallback = '') => typeof value === 'string' ? value : fallback;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
// A persisted message's canonical identity is its (possibly numeric) `sdkMessageId`/`id` —
// `string()` above intentionally rejects numbers, so message-id resolution needs its own
// coercion instead of silently collapsing every numeric id to ''.
const idOf = (value: unknown): string | undefined => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined;
const nonnegativeInteger = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// c2j (child-session navigation) only: a `tool` part whose `tool` is `task` names the
// child SDK session it delegated to inline in its output text ("task_id: <id> (for
// resuming...)"). Surface it as a clickable `children` block carrying that id so the
// transcript can open the child by its own SDK identity — never the local row id.
// Every other part kind still falls through to the plain-markdown mapping below;
// richer per-type rendering (reasoning/tool/file/agent) is a separate concern.
const TASK_ID_PATTERN = /task_id:\s*(\S+)/;

// Shared with the artifact host: retain the envelope, never interpret HTML here.
export type McpContent = { type: string; text?: string; resource?: { uri: string; mimeType?: string; text?: string; blob?: string }; [key: string]: unknown };
export type ToolAttachment = { mime: string; url: string; filename?: string; artifactId?: string; artifactProject?: string; size?: number };
export type CanonicalTool = {
  name: string; callId: string; status: string; input?: unknown; output?: unknown; error?: unknown;
  metadata?: Record<string, unknown> & { content?: McpContent[] };
  attachments?: ToolAttachment[];
};
export type RichTranscriptBlock = TranscriptBlock & { tool?: CanonicalTool; streaming?: boolean; terminal?: boolean };
export type RichTranscriptMessage = TranscriptMessage & {
  seq?: number;
  cost?: number; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
};
export const canonicalText = (value: unknown): string => typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2);
export const blockSource = (block: RichTranscriptBlock): string =>
  block.kind === 'step-start' || block.kind === 'step-finish'
    ? ''
    : block.tool ? canonicalText(block.tool) : block.content;

// A deferred builtin `task` execution: outer tool `mcp_dispatch` whose dispatcher input is
// {family:'builtin', name:'task', action:'execute'|omitted}. Search/describe, MCP family, other
// builtins and malformed input are not task executions.
function isDeferredTaskExecution(raw: Record<string, unknown>, state: Record<string, unknown>): boolean {
  if (raw.type !== 'tool' || raw.tool !== 'mcp_dispatch') return false;
  const input = state.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const dispatch = input as Record<string, unknown>;
  return dispatch.family === 'builtin' && dispatch.name === 'task' && (dispatch.action === undefined || dispatch.action === 'execute');
}

export function mapPart(raw: Record<string, unknown>, id: string): RichTranscriptBlock {
  const state = record(raw.state);
  // Hosted attachments a tool result carries (e.g. `read` on an image) — state.attachments is a
  // list of the same {type:'file',mime,url,artifactId,artifactProject,size} shape as a file part.
  const rawAttachments = Array.isArray(state.attachments) ? state.attachments : [];
  const attachments: ToolAttachment[] = rawAttachments
    .map((entry) => record(entry))
    .filter((entry) => string(entry.mime) && string(entry.url))
    .map((entry) => ({ mime: string(entry.mime), url: string(entry.url), filename: string(entry.filename) || undefined, artifactId: string(entry.artifactId) || undefined, artifactProject: string(entry.artifactProject) || undefined, size: nonnegativeInteger(entry.size) }));
  const tool: CanonicalTool | undefined = raw.type === 'tool' ? {
    name: string(raw.tool, 'Tool'), callId: string(raw.callID), status: string(state.status, 'unknown'),
    input: state.input, output: state.output, error: state.error,
    metadata: state.metadata && typeof state.metadata === 'object' ? record(state.metadata) : undefined,
    attachments: attachments.length ? attachments : undefined,
  } : undefined;
  const nativeTask = raw.type === 'tool' && raw.tool === 'task';
  if (nativeTask || isDeferredTaskExecution(raw, state)) {
    const outputId = TASK_ID_PATTERN.exec(string(state.output))?.[1];
    // Deferred tasks keep the outer `mcp_dispatch` part; the real task still reports its child via
    // metadata.sessionId and `task_id:` output. Two disagreeing ids link nothing rather than guess.
    const metadataId = nativeTask ? '' : string(record(state.metadata).sessionId);
    const childSessionId = nativeTask ? outputId : metadataId && outputId && metadataId !== outputId ? undefined : metadataId || outputId;
    const terminal = state.status === 'completed' || state.status === 'error';
    return { id, kind: 'children', content: string(state.title, 'Child session'), meta: string(state.status), childSessionId, tool, terminal, streaming: !terminal };
  }
  // post-m1-phase-4 c2d: preserve every other canonical part type instead of collapsing it to
  // markdown. Field vocabulary from apps/api_server/src/services/opencode_stream_bridge.ts:1250-1339.
  if (raw.type === 'reasoning') return { id, kind: 'reasoning', title: 'Reasoning', content: raw.text === '[REDACTED]' ? '' : string(raw.text), terminal: typeof record(raw.time).end === 'number', streaming: typeof record(raw.time).end !== 'number' };
  if (raw.type === 'tool') {
    return { id, kind: 'tool', title: string(state.title, string(raw.tool, 'Tool')), content: canonicalText(state.output), meta: state.status === 'error' && record(state.metadata).interrupted === true ? 'Interrupted' : tool?.status, tool, terminal: state.status === 'completed' || state.status === 'error' };
  }
  if (raw.type === 'step-start') return { id, kind: 'step-start', content: '' };
  if (raw.type === 'step-finish') return { id, kind: 'step-finish', content: '', meta: string(raw.reason) };
  if (raw.type === 'compaction') return { id, kind: 'compaction', content: raw.auto === true ? 'Context compacted automatically' : 'Context compacted' };
  if (raw.type === 'file') return { id, kind: 'file', title: string(raw.filename), content: string(raw.url), meta: string(raw.mime), artifactId: string(raw.artifactId) || undefined, artifactProject: string(raw.artifactProject) || undefined };
  if (raw.type === 'agent') { const source = record(raw.source); return { id, kind: 'agent', title: string(raw.name, 'Agent'), content: string(source.value) }; }
  return { id, kind: 'markdown', content: string(raw.text, string(raw.content)), terminal: typeof record(raw.time).end === 'number', streaming: raw.type === 'text' && typeof record(raw.time).end !== 'number' };
}

export function mapMessage(value: unknown): RichTranscriptMessage {
  const source = record(value);
  const info = record(source.info);
  const parts = Array.isArray(source.parts) ? source.parts : [];
  const wireRole = string(info.role, string(source.role));
  const role = wireRole === 'input' ? 'user' : wireRole === 'output' ? 'assistant' : wireRole;
  // c2f/c2d: prefer the canonical SDK message id (stable across reload) over the internal
  // numeric row id, and over the raw-SDK `info.id` shape used by live (non-REST) frames.
  const id = idOf(source.sdkMessageId) ?? idOf(info.id) ?? idOf(source.id) ?? '';
  // Structured REST rows expose their monotonic database row id; live SDK frames carry only the
  // string engine id, so they omit seq and the reducer keeps the existing row's value.
  const seq = nonnegativeInteger(source.seq) ?? nonnegativeInteger(source.id);
  return {
    id,
    ...(seq !== undefined ? { seq } : {}),
    role: ['user', 'assistant', 'system'].includes(role) ? role as TranscriptMessage['role'] : 'system',
    createdAt: typeof record(info.time).created === 'number' && Number.isFinite(record(info.time).created) && Math.abs(record(info.time).created as number) <= 8640000000000000
      ? new Date(record(info.time).created as number).toISOString() : string(source.createdAt, new Date(0).toISOString()),
    interrupted: record(info.error).name === 'MessageAbortedError',
    ...messageMetadata({ ...source, ...info }),
    blocks: parts.map((part, index) => mapPart(record(part), string(record(part).id, `${id}-${index}`))),
  };
}

function messageMetadata(info: Record<string, unknown>): Pick<RichTranscriptMessage, 'cost' | 'tokens'> {
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const tokens = record(info.tokens); const cache = record(tokens.cache);
  return {
    ...(count(info.cost) !== undefined ? { cost: count(info.cost) } : {}),
    ...(info.tokens && typeof info.tokens === 'object' ? { tokens: { input: count(tokens.input), output: count(tokens.output), reasoning: count(tokens.reasoning), cache: { read: count(cache.read), write: count(cache.write) } } } : {}),
  };
}

export function reconcileMessageInfo(existing: TranscriptMessage | undefined, info: Record<string, unknown>): RichTranscriptMessage {
  const mapped = mapMessage({ info });
  return { ...existing, ...mapped, ...messageMetadata(info),
    cost: mapped.cost ?? (existing as RichTranscriptMessage | undefined)?.cost,
    tokens: mapped.tokens ?? (existing as RichTranscriptMessage | undefined)?.tokens,
    role: typeof info.role === 'string' ? mapped.role : existing?.role ?? mapped.role,
    createdAt: record(info.time).created === undefined ? existing?.createdAt ?? mapped.createdAt : mapped.createdAt,
    blocks: existing?.blocks ?? [],
  };
}

/** Names that mean "no real title yet" (blank, client placeholders, the engine's default title). */
const UNTITLED_SESSION_NAME = /^(|Untitled chat|Untitled session|Resumed|New session|(New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

/**
 * Display label for a session: its name; else the first line of its first
 * user prompt; else "New session". `fallback` marks the latter two so the UI
 * can style them muted — an untitled session never renders as a blank row.
 */
export function sessionLabel(session: Pick<Session, 'name' | 'firstPrompt'>): { label: string; fallback: boolean } {
  const name = session.name?.trim() ?? '';
  if (!UNTITLED_SESSION_NAME.test(name)) return { label: name, fallback: false };
  const prompt = session.firstPrompt?.split('\n').map((line) => line.trim()).find(Boolean);
  if (prompt) return { label: prompt.length > 80 ? `${prompt.slice(0, 79).trimEnd()}…` : prompt, fallback: true };
  return { label: 'New session', fallback: true };
}

export function toSessionViewModel(value: unknown, messages: unknown[] = [], transcriptPage?: unknown): SessionCatalogEntry {
  const source = record(value);
  const status = string(source.status, source.working === true ? 'working' : 'idle');
  const page = record(transcriptPage);
  const parentSessionId = typeof source.parentSessionId === 'string' && source.parentSessionId ? source.parentSessionId : undefined;
  const category = string(source.category, string(source.scope, 'chats'));
  const childCount = nonnegativeInteger(source.childCount);
  const runningChildCount = nonnegativeInteger(source.runningChildCount);
  return {
    id: string(source.id), name: string(source.name, 'Untitled session'), scope: category === 'scheduled' ? 'scheduled' : category === 'self_improvement' || category === 'background' ? 'background' : 'chats',
    category, lastActivityAt: typeof source.lastActivityAt === 'string' ? source.lastActivityAt : null,
    lastPreview: typeof source.lastPreview === 'string' ? source.lastPreview : null,
    ...(typeof source.firstPrompt === 'string' && source.firstPrompt.trim() ? { firstPrompt: source.firstPrompt.trim() } : {}),
    archivedAt: typeof source.archivedAt === 'string' ? source.archivedAt : null,
    hasChildren: source.hasChildren === true || childCount !== undefined && childCount > 0 || Array.isArray(source.children) && source.children.length > 0,
    ...(childCount !== undefined ? { childCount } : {}),
    ...(runningChildCount !== undefined ? { runningChildCount } : {}),
    group: source.archivedAt != null || source.archived === true ? 'archived' : status === 'resumable' ? 'resumable' : 'active',
    status: ['starting', 'working', 'idle', 'resumable', 'closed', 'error'].includes(status) ? status as Session['status'] : 'idle',
    statusMessage: typeof source.statusMessage === 'string' ? source.statusMessage : undefined,
    connectionState: 'online', profileId: string(source.profileId, string(source.profile_id)), projectId: string(source.projectId, string(source.project_id)), projectName: string(source.projectName),
    cwd: string(source.cwd), branch: string(source.branch, 'main'), dirtyCount: 0, isolateWorktree: source.isolateWorktree === true || Boolean(source.worktreePath), account: string(source.anthropicAccountId), openaiAccount: string(source.openaiAccountId),
    // post-m1-phase-6 c3b/c3d/c3e: the resolved isolated-worktree identity — never defaulted
    // to 'main' or synthesized client-side. apps/api_server/src/__tests__/post_m1_phase_6_files_worktrees_contract.test.ts:96-100.
    worktreeName: typeof source.worktreeName === 'string' && source.worktreeName ? source.worktreeName : undefined,
    worktreePath: typeof source.worktreePath === 'string' && source.worktreePath ? source.worktreePath : undefined,
    worktreeBranch: typeof source.worktreeBranch === 'string' && source.worktreeBranch ? source.worktreeBranch : undefined,
    model: string(source.modelId, 'Configured model'), modelId: string(source.modelId) || undefined, providerId: string(source.providerId) || undefined, modelMode: source.modelMode === 'auto' ? 'auto' as const : 'fixed' as const, sdkSessionId: string(source.sdkSessionId) || undefined, thinkingBudget: typeof source.thinkingBudget === 'number' ? String(source.thinkingBudget) : '', permissionMode: string(source.permissionMode, 'default'), fastMode: source.fastMode === true,
    createdAt: string(source.createdAt, new Date(0).toISOString()), updatedAt: string(source.updatedAt, string(source.createdAt, new Date(0).toISOString())), cost: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalBudget: 0,
    // post-m1-phase-5 c2d: preserve canonical delegation identity instead of dropping it — a
    // child's canonical parentSessionId is normalized into the web model's parentId; both fields
    // remain aligned for consumers that still read the API-shaped name.
    parentId: parentSessionId,
    parentSessionId,
    opencodeAgentId: string(source.opencodeAgentId) || undefined,
    delegationDepth: typeof source.delegationDepth === 'number' ? source.delegationDepth : undefined,
    childIds: [], messages: messages.map(mapMessage), artifacts: [],
    transcriptCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null,
    transcriptHasMore: page.hasMore === true,
  };
}

function flattenSessionTree(value: unknown): Session[] {
  const source = record(value);
  const session = toSessionViewModel(source);
  const children = Array.isArray(source.children) ? source.children : [];
  return [session, ...children.flatMap(flattenSessionTree)];
}

function mapProfile(value: unknown): IdentityProfile {
  const source = record(value);
  const modelProvider = typeof source.modelProvider === 'string' ? source.modelProvider : null;
  const modelId = typeof source.modelId === 'string' ? source.modelId : null;
  const parseList = (raw: unknown) => {
    try { const parsed = JSON.parse(string(raw, '[]')); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; }
    catch { return []; }
  };
  const parsePermissions = (raw: unknown): Profile['permissionRules'] => {
    try { return record(JSON.parse(string(raw, '{}'))) as Profile['permissionRules']; }
    catch { return {}; }
  };
  return {
    autoApproveActions: source.autoApproveActions === true,
    reasoningEffort: typeof source.reasoningEffort === 'string' ? source.reasoningEffort : null,
    id: string(source.id), icon: string(source.icon, 'AG'), label: string(source.label, string(source.id)),
    systemPrompt: string(source.systemPrompt), managerAgent: source.isManager === true,
    allowedDelegates: parseList(source.allowedDelegatesJson), selectable: source.sessionSelectable !== false,
    enabled: source.enabled !== false, modelProvider, modelId,
    provider: modelProvider ?? 'Configured', model: modelId ?? 'Configured model', defaultAccount: '',
    mcps: parseList(source.allowedMcpsJson), skills: parseList(source.allowedSkillsJson),
    permissionRules: parsePermissions(source.corePermissionsJson), managedSkills: false,
    isDefault: source.isDefault === true, updatedAt: string(source.updatedAt, new Date(0).toISOString()),
    ...(typeof source.revision === 'number' && Number.isSafeInteger(source.revision) && source.revision >= 0
      ? { revision: source.revision } : {}),
    isAgent: source.isAgent !== false, isManager: source.isManager === true,
    allowedMcpsJson: typeof source.allowedMcpsJson === 'string' ? source.allowedMcpsJson : null,
    allowedSkillsJson: typeof source.allowedSkillsJson === 'string' ? source.allowedSkillsJson : null,
    corePermissionsJson: typeof source.corePermissionsJson === 'string' ? source.corePermissionsJson : null,
    allowedDelegatesJson: typeof source.allowedDelegatesJson === 'string' ? source.allowedDelegatesJson : null,
    presetId: typeof source.presetId === 'string' ? source.presetId : null,
    sortOrder: typeof source.sortOrder === 'number' ? source.sortOrder : 0,
    ocAgent: typeof source.ocAgent === 'string' ? source.ocAgent : null,
    sessionSelectable: source.sessionSelectable !== false,
    modelTierHint: typeof source.modelTierHint === 'string' ? source.modelTierHint : null,
    defaultAnthropicAccountId: typeof source.defaultAnthropicAccountId === 'string' ? source.defaultAnthropicAccountId : null,
    defaultOpenaiAccountId: typeof source.defaultOpenaiAccountId === 'string' ? source.defaultOpenaiAccountId : null,
  };
}

export function createFixtureSessionsGateway(_fetcher?: typeof fetch): SessionGateway {
  const unsupported = async (): Promise<never> => { throw new SessionGatewayError(0, 'Fixture sessions gateway is unsupported'); };
  return {
    mode: 'fixture', profiles: unsupported, list: unsupported, detail: unsupported, create: unsupported, createProfile: unsupported, patchProfile: unsupported, deleteProfile: unsupported, hardDelete: unsupported, cancel: unsupported, resume: unsupported, childMessages: unsupported, pageOlder: unsupported, updatePermissionMode: unsupported,
    findFiles: unsupported, listFiles: unsupported, fileContent: unsupported, fileStatus: unsupported, sessionDiff: unsupported, vcsDiff: unsupported, vcsDiffRaw: unsupported, revert: unsupported, unrevert: unsupported, resetWorktree: unsupported, removeWorktreeSession: unsupported, branches: unsupported, toolSurface: unsupported, dispatchMcp: unsupported,
    connect: () => ({ send: () => undefined, close: () => undefined }),
  };
}

export function createLiveSessionsGateway(apiBase: string, token: string | undefined, fetcher: typeof fetch = fetch, WebSocketImpl: typeof WebSocket = WebSocket, privateFetcher: typeof fetch = fetcher): SessionGateway {
  if (!token?.trim()) throw new Error('Live configuration error: an explicit live token is required');
  let authenticationRetired = false;
  const request = (path: string, init: RequestInit = {}) => (/^\/(projects|agent-sessions)(?:[/?]|$)/.test(path) ? privateFetcher : fetcher)(`${apiBase}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
  // One physical authenticated transport belongs to this gateway identity.
  // Consumers lease it; a synchronous private-view remount must not create
  // another handshake and another remount. Last-lease closure is finite.
  type Consumer = { active: boolean; onEvent: (event: SessionWireEvent) => void; onError: () => void; onReconnect?: () => void };
  const consumers = new Set<Consumer>();
  const queued: Array<{ owner: Consumer; frame: unknown }> = [];
  let socket: WebSocket | undefined, authenticated = false, previouslyAcknowledged = false;
  let socketAttempts = 0, retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let authTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const live = (consumer: Consumer) => consumer.active && consumers.has(consumer);
  const errors = () => { for (const consumer of [...consumers]) if (live(consumer)) consumer.onError(); };
  const flush = () => {
    while (authenticated && queued.length && socket?.readyState === WebSocketImpl.OPEN) {
      const next = queued.shift()!;
      if (live(next.owner)) socket.send(JSON.stringify(next.frame));
    }
  };
  const openSocket = () => {
    if (!consumers.size || authenticationRetired) return;
    clearTimeout(retryTimer); clearTimeout(authTimer);
    authenticated = false;
    const owned = new WebSocketImpl(`${apiBase.replace(/^http:/, 'ws:')}/ws/agents`);
    const retried = socketAttempts++ > 0;
    socket = owned;
    const current = () => socket === owned && !authenticationRetired;
    owned.addEventListener('open', () => {
      if (current()) owned.send(JSON.stringify({ v: 1, type: 'session.authenticate', bearer: token }));
    });
    authTimer = setTimeout(() => {
      if (current() && !authenticated) { errors(); owned.close(4000, 'Authentication acknowledgement timed out'); }
    }, 5000);
    owned.addEventListener('message', event => {
      if (!current() || owned.readyState !== WebSocketImpl.OPEN) return;
      let frame: SessionWireEvent & { projectId?: unknown };
      try { frame = JSON.parse(String(event.data)); } catch { errors(); return; }
      if (!frame || typeof frame.type !== 'string') { errors(); return; }
      if (frame.type === 'session.authenticated') {
        if (authenticated) return;
        clearTimeout(authTimer); authenticated = true; retryAttempt = 0;
        const reconnect = previouslyAcknowledged || retried; previouslyAcknowledged = true;
        const priorConsumers = [...consumers];
        const pendingCancelled = queued.length; queued.length = 0;
        if (pendingCancelled) errors();
        // Even the first ACK can follow private REST data and a missed revoke.
        // A gateway with no consumers has no view to invalidate or disclose to.
        if (priorConsumers.length) invalidateWorkspaceAccess({ reason: reconnect ? 'reconnected' : 'connected', pendingCancelled });
        if (reconnect) for (const consumer of priorConsumers) if (live(consumer)) consumer.onReconnect?.();
        return;
      }
      if (!authenticated || !consumers.size) { if (frame.type === 'error') errors(); return; }
      if (frame.type === 'project.access.revoked' && typeof frame.projectId === 'string') {
        authenticated = false; queued.length = 0;
        owned.close(4003, 'Project access changed');
        invalidateWorkspaceAccess({ reason: 'revoked' });
        return;
      }
      for (const consumer of [...consumers]) if (live(consumer)) {
        try { consumer.onEvent(frame); } catch { consumer.onError(); }
      }
    });
    owned.addEventListener('error', () => { if (current()) errors(); });
    owned.addEventListener('close', event => {
      if (socket !== owned) return;
      clearTimeout(authTimer); authenticated = false;
      if (event.code === 1008) {
        if (!authenticationRetired) {
          authenticationRetired = true; queued.length = 0; errors();
          if (consumers.size) invalidateWorkspaceAccess({ reason: 'authentication-denied' });
        }
        return;
      }
      if (consumers.size && !authenticationRetired)
        retryTimer = setTimeout(openSocket, Math.min(250 * 2 ** Math.min(retryAttempt++, 8), 30000));
    });
  };
  const leaseSocket = (onEvent: Consumer['onEvent'], onError: Consumer['onError'], onReconnect?: Consumer['onReconnect']): SessionSocket => {
    clearTimeout(closeTimer);
    const consumer: Consumer = { active: true, onEvent, onError, onReconnect };
    consumers.add(consumer);
    if (authenticationRetired) queueMicrotask(() => { if (live(consumer)) onError(); });
    else if (!socket || socket.readyState === WebSocketImpl.CLOSED) openSocket();
    return {
      send(frame) {
        if (!live(consumer) || authenticationRetired) return;
        queued.push({ owner: consumer, frame }); if (queued.length > 50) queued.shift(); flush();
      },
      close() {
        if (!consumer.active) return;
        consumer.active = false; consumers.delete(consumer);
        for (let index = queued.length - 1; index >= 0; index--) if (queued[index].owner === consumer) queued.splice(index, 1);
        if (!consumers.size) {
          clearTimeout(retryTimer);
          closeTimer = setTimeout(() => {
            if (consumers.size) return;
            clearTimeout(retryTimer); clearTimeout(authTimer);
            const owned = socket; socket = undefined; authenticated = false; owned?.close();
          }, 250);
        }
      },
    };
  };
  return {
    mode: 'live',
    archive: async (id, archived) => { await response('Archive session', request(`/agent-sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ archived }) })); },
    fork: async (id, messageId) => toSessionViewModel(await response('Fork session', request(`/agent-sessions/${encodeURIComponent(id)}/fork`, { method: 'POST', body: JSON.stringify({ messageId }) }))),
    summarize: async id => { await response('Compact session', request(`/agent-sessions/${encodeURIComponent(id)}/summarize`, { method: 'POST' })); },
    init: async id => {
      const result = await response<{ ok?: boolean }>('Prepare project', request(`/agent-sessions/${encodeURIComponent(id)}/init`, { method: 'POST' }));
      if (result.ok !== true) throw new Error('Project initialization was not confirmed by the engine');
    },
    // #1580: a row is selectable only when its provider is authorized AND the model itself
    // is not known-unavailable — `available` is the #1572 tri-state (true/'unknown'/false).
    // Previously this only checked `authorized`, so a disconnected or ineligible model still
    // showed up as choosable; unavailable rows must instead fall through to the '(unavailable)'
    // fallback option the pickers already render for a stale current selection.
    models: async () => {
      const rows = await response<unknown[]>('Load models', request('/agents/models/catalog'));
      const choices = rows.map(record)
        .filter(row => row.authorized === true && row.available !== false && string(row.provider) && string(row.modelId))
        .map(row => ({
          providerId: string(row.provider), modelId: string(row.modelId), label: string(row.displayName, string(row.modelId)),
          needsVerification: row.available === 'unknown',
          ...(typeof row.contextLimit === 'number' && Number.isFinite(row.contextLimit) && row.contextLimit > 0 ? { contextLimit: row.contextLimit } : {}),
        }));
      return [...new Map(choices.map(row => [`${row.providerId}/${row.modelId}`, row])).values()];
    },
    modelVisibility: async () => {
      const rows = await response<unknown[]>('Load model visibility', request('/agent-models/visibility'));
      return rows.map(record).map(row => ({ provider: string(row.provider), modelId: string(row.modelId), visible: row.visible === true }));
    },
    setModelVisibility: async (updates) => {
      await response<unknown>('Save model visibility', request('/agent-models/visibility', { method: 'PATCH', body: JSON.stringify({ updates }) }));
    },
    // #1580 S2: de-duplicated by provider+modelId — the server fans one model out to several
    // `agent` rows (claude-code/codex/gemini-cli/opencode); the curation screen only needs one
    // row per actual model.
    modelCatalogFull: async () => {
      const rows = await response<unknown[]>('Load full model catalog', request('/agents/models/catalog/full'));
      const seen = new Map<string, ModelCatalogEntry>();
      for (const raw of rows.map(record)) {
        const provider = string(raw.provider);
        if (!provider) continue;
        const modelId = string(raw.modelId);
        const key = `${provider}\0${modelId}`;
        if (seen.has(key)) continue;
        seen.set(key, {
          provider, modelId, displayName: string(raw.displayName, modelId || provider),
          authorized: raw.authorized === true, available: raw.available === 'unknown' ? 'unknown' : raw.available === true,
          visible: raw.visible !== false, availabilityReason: string(raw.availabilityReason),
          ...(typeof raw.connectUrl === 'string' && raw.connectUrl ? { connectUrl: raw.connectUrl } : {}),
        });
      }
      return [...seen.values()];
    },
    testCustomProvider: async (input) => customProviderResponse<CustomProviderTestResult>(request('/opencode/providers/test', { method: 'POST', body: JSON.stringify(input) })),
    saveCustomProvider: async (input) => customProviderResponse<{ ok: true; pending?: boolean; providerId: string; modelCount: number }>(request('/opencode/providers', { method: 'PUT', body: JSON.stringify(input) })),
    accounts: async () => {
      const body = await response<{ accounts?: unknown[]; defaultAccountId?: string }>('Load accounts', request('/opencode/auth/accounts'));
      return (body.accounts ?? []).map(record).map(row => ({
        id: string(row.id),
        label: string(row.label, string(row.id)),
        status: string(row.status),
        isDefault: string(row.id) === body.defaultAccountId,
      }));
    },
    startAccountLogin: async (input) => {
      const result = await response<{ authorizeUrl: string }>('Start account authorization', request('/opencode/auth/accounts/login-start', { method: 'POST', body: JSON.stringify(input) }));
      return { authorizationUrl: result.authorizeUrl };
    },
    completeAccountLogin: async (input) => { await response<unknown>('Complete account authorization', request('/opencode/auth/accounts/login-complete', { method: 'POST', body: JSON.stringify(input) })); },
    setDefaultAccount: async (accountId) => { await response<unknown>('Set default account', request('/opencode/auth/accounts/default', { method: 'PATCH', body: JSON.stringify({ accountId }) })); },
    removeAccount: async (accountId) => { await response<unknown>('Remove account', request(`/opencode/auth/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' })); },
    renameAccount: async (accountId, label) => { await response<unknown>('Rename account', request(`/opencode/auth/accounts/${encodeURIComponent(accountId)}`, { method: 'PATCH', body: JSON.stringify({ label }) })); },
    openaiAccounts: async () => {
      const body = await response<{ accounts?: unknown[]; defaultAccountId?: string }>('Load OpenAI accounts', request('/opencode/auth/openai/accounts'));
      return (body.accounts ?? []).map(record).map(row => ({
        id: string(row.id),
        label: string(row.label, string(row.id)),
        status: string(row.status),
        isDefault: string(row.id) === body.defaultAccountId,
        ...(string(row.email) ? { email: string(row.email) } : {}),
      }));
    },
    startOpenAIAccountLogin: async (input) => {
      const result = await response<{ authorizeUrl: string }>('Start OpenAI account authorization', request('/opencode/auth/openai/accounts/login-start', { method: 'POST', body: JSON.stringify(input) }));
      return { authorizationUrl: result.authorizeUrl };
    },
    completeOpenAIAccountLogin: async (input) => { await response<unknown>('Complete OpenAI account authorization', request('/opencode/auth/openai/accounts/login-complete', { method: 'POST', body: JSON.stringify(input) })); },
    setDefaultOpenAIAccount: async (accountId) => {
      const body = await response<{ engineUpdated?: boolean }>('Set default OpenAI account', request('/opencode/auth/openai/accounts/default', { method: 'PATCH', body: JSON.stringify({ accountId }) }));
      return { engineUpdated: body.engineUpdated === true };
    },
    renameOpenAIAccount: async (accountId, label) => { await response<unknown>('Rename OpenAI account', request(`/opencode/auth/openai/accounts/${encodeURIComponent(accountId)}`, { method: 'PATCH', body: JSON.stringify({ label }) })); },
    removeOpenAIAccount: async (accountId) => { await response<unknown>('Remove OpenAI account', request(`/opencode/auth/openai/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' })); },
    authProviders: async () => {
      const body = await response<{ providers?: unknown[] }>('Load provider authorizations', request('/opencode/auth'));
      return (body.providers ?? []).map((entry) => string(entry));
    },
    authorizeProvider: async (provider, method) => {
      const body = await response<{ authUrl?: string; instructions?: string }>('Start provider authorization', request(`/opencode/auth/${encodeURIComponent(provider)}/authorize?method=${method}`));
      return { authUrl: string(body.authUrl), instructions: string(body.instructions, '') };
    },
    completeProviderAuth: async (provider, code, method) => { await response<unknown>('Complete provider authorization', request(`/opencode/auth/${encodeURIComponent(provider)}/callback?code=${encodeURIComponent(code)}&method=${method}`)); },
    saveProviderApiKey: async (provider, apiKey) => { await response<unknown>('Save provider API key', request(`/opencode/auth/${encodeURIComponent(provider)}`, { method: 'POST', body: JSON.stringify({ apiKey }) })); },
    patchSettings: async (id, input) => {
      await response<unknown>('Save session settings', request(`/agent-sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }));
      const body = await response<{ session: unknown; messages?: unknown[]; transcriptPage?: unknown }>('Read session settings', request(`/agent-sessions/${encodeURIComponent(id)}?transcriptLimit=50`));
      return toSessionViewModel(body.session, body.messages ?? [], body.transcriptPage);
    },
    modelProvenance: async (id) => {
      try {
        const result = await request(`/agent-sessions/${encodeURIComponent(id)}/model-provenance`);
        if (!result.ok) return null;
        const body = record(await result.json().catch(() => null));
        if (body.available === false || !Array.isArray(body.dispatches) || !body.dispatches.length) return null;
        const last = record(body.dispatches[body.dispatches.length - 1]);
        const modelId = string(last.finalModelId);
        if (!modelId) return null;
        return { providerId: string(last.finalProviderId), modelId, source: string(last.requestedSource) };
      } catch { return null; }
    },
    getRouterConfig: async () => routerConfigResponse<RouterConfig>(request('/agent-decisions/config')),
    saveRouterConfig: async (input) => {
      await routerConfigResponse<unknown>(request('/agent-decisions/config', { method: 'PUT', body: JSON.stringify(input) }));
      return routerConfigResponse<RouterConfig>(request('/agent-decisions/config'));
    },
    testRouterConfig: async (draft) => routerConfigResponse<RouterTestResult>(request('/agent-decisions/config/test', { method: 'POST', body: JSON.stringify(draft) })),
    getRouterGrid: async () => routerConfigResponse<RouterGridView>(request('/agent-decisions/grid')),
    saveRouterGrid: async (input) => routerConfigResponse<RouterGridView>(request('/agent-decisions/grid', { method: 'PUT', body: JSON.stringify(input) })),
    lastGridDecision: async () => (await routerConfigResponse<{ decision: RouterGridDecision | null }>(request('/agent-decisions/grid/last-decision'))).decision,
    projectMembers: (id) => response<WorkspaceProjectMember[]>('Load project sharing', request(`/projects/${encodeURIComponent(id)}/members`)),
    projectShareOptions: (id) => response<WorkspaceProjectMember[]>('Load people', request(`/projects/${encodeURIComponent(id)}/share-options`)),
    shareProject: (id, userId) => response<WorkspaceProjectMember[]>('Share project', request(`/projects/${encodeURIComponent(id)}/members`, { method: 'POST', body: JSON.stringify({ userId }) })),
    revokeProjectMember: async (id, userId) => { await response('Remove project access', request(`/projects/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' })); },
    projectLabels: async () => (await response<unknown[]>('Load projects', request('/projects?includeArchived=true')))
      .map(mapAgentProject),
    createProject: async (input) => {
      // ProjectsController uses the canonical AppError envelope, {error:{code,message}}.
      // Adapt it here without changing error semantics for other session operations.
      const pending = request('/projects', { method: 'POST', body: JSON.stringify({ name: input.name, cwd: input.cwd }) }).then(async (result) => {
        if (!result.ok) {
          const body = await result.clone().json().catch(() => null);
          const message = record(record(body).error).message;
          if (typeof message === 'string') throw new SessionGatewayError(result.status, message);
        }
        return result;
      });
      return mapAgentProject(await response<unknown>('Create project', pending));
    },
    listPage: async (query) => {
      const params = new URLSearchParams({ limit: '100', scope: query.scope === 'background' ? 'self_improvement' : query.scope ?? 'chats' });
      if (query.projectId) params.set('projectId', query.projectId);
      if (query.search?.trim()) params.set('search', query.search.trim());
      if (query.archivedOnly) params.set('archivedOnly', 'true');
      if (query.parentId) params.set('parentId', query.parentId);
      if (query.cursor) params.set('cursor', query.cursor);
      const body = await response<{ sessions?: unknown[]; resumable?: unknown[]; ancestors?: unknown[]; pageInfo?: TranscriptPageInfo }>('Load session history', request(`/agent-sessions?${params}`));
      const rows = [...(body.sessions ?? []), ...(body.resumable ?? [])].flatMap(flattenSessionTree);
      return {
        sessions: [...new Map(rows.map((session) => [session.id, session])).values()],
        ancestors: (body.ancestors ?? []).map((value) => toSessionViewModel(value)),
        pageInfo: body.pageInfo ?? { nextCursor: null, hasMore: false },
      };
    },
    profiles: async () => (await response<unknown[]>('Load profiles', request('/agent-configs'))).map(mapProfile),
    list: async () => {
      const body = await response<{ sessions?: unknown[] }>('Load sessions', request('/agent-sessions?scope=chats'));
      return (body.sessions ?? []).flatMap(flattenSessionTree);
    },
    detail: async (localId) => {
      const body = await response<{ session: unknown; messages?: unknown[]; transcriptPage?: unknown }>('Load session', request(`/agent-sessions/${encodeURIComponent(localId)}?transcriptLimit=50`));
      // Context usage is the latest persisted model response, not a guessed subtraction.
      // The API supplies parsed SDK tokens on structured messages; no budget is invented.
      const latest = [...(body.messages ?? [])].reverse().map(record).find(message => message.tokens && (message.role === 'output' || message.role === 'assistant'));
      const tokens = record(latest?.tokens);
      const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
      return { ...toSessionViewModel(body.session, body.messages ?? [], body.transcriptPage), inputTokens: count(tokens.input), outputTokens: count(tokens.output), cachedTokens: count(record(tokens.cache).read) };
    },
    // post-m1-phase-4 c2f: exclusive `before` cursor, canonical `pageInfo.nextCursor`/`hasMore`.
    pageOlder: async (localId, before) => {
      const body = await response<{ messages?: unknown[]; pageInfo?: TranscriptPageInfo }>(
        'Load older messages',
        request(`/agent-sessions/${encodeURIComponent(localId)}/messages?limit=50&before=${encodeURIComponent(before)}`),
      );
      return { messages: (body.messages ?? []).map(mapMessage), pageInfo: body.pageInfo ?? { nextCursor: null, hasMore: false } };
    },
    create: async (input) => toSessionViewModel(await response<unknown>('Create session', request('/agent-sessions', { method: 'POST', body: JSON.stringify(input) }))),
    createProfile: async (input) => mapProfile(await response<unknown>('Create profile', request('/agent-configs', { method: 'POST', body: JSON.stringify(input) }))),
    patchProfile: async (id, input, expectedRevision) => mapProfile(await response<unknown>('Update profile', request(`/agent-configs/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(expectedRevision === undefined ? input : { expectedRevision, ...input }),
    }))),
    deleteProfile: async (id) => response<void>('Delete profile', request(`/agent-configs/${encodeURIComponent(id)}`, { method: 'DELETE' })),
    hardDelete: async (localId) => response<void>('Delete session', request(`/agent-sessions/${encodeURIComponent(localId)}/hard`, { method: 'DELETE', body: JSON.stringify({ removeWorktree: true }) })),
    cancel: async (localId) => response<void>('Cancel session', request(`/agent-sessions/${encodeURIComponent(localId)}/cancel`, { method: 'POST' })),
    // post-m1-phase-5 c1e: exactly {permissionMode} — no other fields ride along.
    updatePermissionMode: async (localId, mode) => response<void>('Update permission mode', request(`/agent-sessions/${encodeURIComponent(localId)}`, { method: 'PATCH', body: JSON.stringify({ permissionMode: mode }) })),
    // OPC-M1-5 resume: re-attaches the persisted sdkSessionId server-side. A 410 (the
    // SDK session is gone) surfaces the server's own explanatory text via SessionGatewayError
    // rather than a generic label — the caller renders it verbatim as the start-fresh state.
    resume: async (localId) => toSessionViewModel(await response<unknown>('Resume session', request(`/agent-sessions/${encodeURIComponent(localId)}/resume`, { method: 'POST' }))),
    // post-m1-phase-6 c1b/c2a: relative paths only — never absolute, never a fixture list.
    findFiles: async (localId, query, opts) => {
      const params = new URLSearchParams({ query });
      if (opts?.limit != null) params.set('limit', String(opts.limit));
      if (opts?.type) params.set('type', opts.type);
      const data = await response<unknown>('Find files', request(`/agent-sessions/${encodeURIComponent(localId)}/files/find-files?${params.toString()}`));
      return Array.isArray(data) ? data.filter((item): item is string => typeof item === 'string') : [];
    },
    listFiles: async (localId, path = '') => {
      const data = await response<unknown>('List files', request(`/agent-sessions/${encodeURIComponent(localId)}/files/list?path=${encodeURIComponent(path)}`));
      return Array.isArray(data) ? data.map((item) => record(item)).map((item) => ({ name: string(item.name), type: string(item.type) || undefined })) : [];
    },
    fileContent: async (localId, path) => {
      const data = record(await response<unknown>('Load file content', request(`/agent-sessions/${encodeURIComponent(localId)}/files/content?path=${encodeURIComponent(path)}`)));
      // c2b: `resolvedPath` is a secret-bearing absolute path — deliberately dropped here so it
      // can never reach a component, even if a future response shape starts including it.
      return { content: typeof data.content === 'string' ? data.content : undefined, type: string(data.type) || undefined, mimeType: string(data.mimeType) || undefined, encoding: string(data.encoding) || undefined };
    },
    fileStatus: async (localId) => {
      const data = await response<unknown>('Load file status', request(`/agent-sessions/${encodeURIComponent(localId)}/files/status`));
      return Array.isArray(data) ? data.map((item) => record(item)).map((item) => ({ path: string(item.path), status: string(item.status) || undefined })) : [];
    },
    sessionDiff: async (localId) => {
      const data = await response<unknown>('Load session diff', request(`/agent-sessions/${encodeURIComponent(localId)}/diff`));
      return Array.isArray(data) ? data.map((item) => record(item)).map((item) => ({ file: string(item.file), before: typeof item.before === 'string' ? item.before : undefined, after: typeof item.after === 'string' ? item.after : undefined, patch: typeof item.patch === 'string' ? item.patch : undefined, patchOmitted: typeof item.patchOmitted === 'string' ? item.patchOmitted : undefined, additions: Number(item.additions) || 0, deletions: Number(item.deletions) || 0 })) : [];
    },
    vcsDiff: async (localId, mode) => {
      const data = await response<unknown>('Load VCS diff', request(`/agent-sessions/${encodeURIComponent(localId)}/vcs/diff?mode=${mode}`));
      return Array.isArray(data) ? data.map((item) => record(item)).map((item) => ({ file: string(item.file), patch: typeof item.patch === 'string' ? item.patch : undefined, additions: Number(item.additions) || 0, deletions: Number(item.deletions) || 0, status: string(item.status) || undefined })) : [];
    },
    // c2e: the raw text/x-diff patch — never routed through response()'s JSON parsing, so the
    // exact exported bytes are preserved instead of being re-encoded through a display string.
    vcsDiffRaw: async (localId) => {
      const result = await request(`/agent-sessions/${encodeURIComponent(localId)}/vcs/diff/raw`);
      if (!result.ok) throw new SessionGatewayError(result.status, failureText(result.status, 'Export patch'));
      return result.text();
    },
    revert: async (localId, messageId) => {
      const result = record(await response('Revert session', request(`/agent-sessions/${encodeURIComponent(localId)}/revert`, { method: 'POST', body: JSON.stringify({ messageId }) })));
      const boundary = string(record(result.revert).messageID);
      if (!boundary) throw new Error('Engine did not confirm a reverted message boundary');
      return { revertedMessageId: boundary };
    },
    unrevert: async (localId) => {
      const result = record(await response('Restore session', request(`/agent-sessions/${encodeURIComponent(localId)}/unrevert`, { method: 'POST' })));
      if (!string(result.id) || result.revert != null) throw new Error('Engine did not confirm restored history');
      return { revertedMessageId: undefined };
    },
    // c3d/c3e: both surface the server's bounded 502 (WORKTREE_RESET_FAILED/WORKTREE_REMOVE_FAILED)
    // as a SessionGatewayError instead of swallowing it into a false "success".
    resetWorktree: async (localId) => { await response<void>('Reset worktree', request(`/agent-sessions/${encodeURIComponent(localId)}/worktree/reset`, { method: 'POST' })); },
    removeWorktreeSession: async (localId) => toSessionViewModel(await response<unknown>('Remove worktree', request(`/agent-sessions/${encodeURIComponent(localId)}/worktree/remove`, { method: 'POST' }))),
    branches: async (projectId) => {
      const data = record(await response<unknown>('Load branches', request(`/projects/${encodeURIComponent(projectId)}/branches`)));
      return {
        current: typeof data.current === 'string' ? data.current : null,
        local: Array.isArray(data.local) ? data.local.filter((item): item is string => typeof item === 'string') : [],
        recent: Array.isArray(data.recent) ? data.recent.filter((item): item is string => typeof item === 'string') : [],
      };
    },
    toolSurface: (localId) => response<ToolSurfaceReport>('Load tool surface', request(`/agent-sessions/${encodeURIComponent(localId)}/tool-surface`)),
    dispatchMcp: async () => { throw new SessionGatewayError(0, 'The engine has no primitive to dispatch a single MCP tool outside a model-originated request'); },
    childMessages: async (parentLocalId, childSdkId) => {
      const body = await response<{ messages?: unknown[] }>(
        'Load child session',
        request(`/agent-sessions/${encodeURIComponent(parentLocalId)}/children/${encodeURIComponent(childSdkId)}/messages`),
      );
      return (body.messages ?? []).map((item) => mapMessage(item));
    },
    // Consumers share one authenticated transport for this gateway identity.
    // Every ACK retires old private views and cancels their bounded queued work;
    // refreshed consumers send fresh subscriptions after the ACK. A brief final-
    // lease grace lets a synchronous privacy remount reuse the acknowledged socket.
    connect: leaseSocket,
  };
}
