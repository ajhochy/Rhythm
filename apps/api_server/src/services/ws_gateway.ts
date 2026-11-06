import { canReadWorkspaceSession } from '../security/workspace_project_access';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { appEvents } from '../utils/app_events';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import {
  AgentConfigsRepository,
  agentConfigExecutionBlockReason,
} from '../repositories/agent_configs_repository';
import { opencodeClient, opencodeSessionMap } from './opencode_engine';
import { isOrgReviewerSession, taskScopeForSession } from './opencode_client_service';
import { bridgePty, ptyEngineUrl } from './pty_proxy';
import { buildSkillsPreface, isSkillInjectionEnabled } from './skill_retrieval';
import { prepareAutomaticMemoryPreface } from './automatic_memory_preface';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import { isAllowedLocalAgentSurfaceRequest } from '../middleware/local_agent_surface_guard';
import { resolveLocalOrCloudBearer } from '../middleware/auth_middleware';
import { resolveProfileScope } from './agent_profile_scope';
import { retainTurn } from './turn_redispatch';
import type { PermissionMode } from '../models/agent_session';
import {
  commitReservedTreatmentDispatch,
  markRunEnrollmentPreDispatchFailed,
  markRunEnrollmentTargetDrifted,
  prepareReservedTreatment,
  reserveRunEnrollment,
  RunEnrollmentProfileCollisionError,
  type ReservedTreatmentPreparation,
} from './org_proposal_experiment_service';
import type { ExperimentEnrollment } from '../models/agent_org_experiment_enrollment';
import { normalizePartAttachments } from './attachment_hosting';

export interface WsMessage {
  v: 1;
  type: string;
  [key: string]: unknown;
}

const clients = new Set<WebSocket>();
const attachmentActors = new WeakMap<WebSocket, number>();
const socketIdentityGenerations = new WeakMap<WebSocket, number>();
const inputFrameTails = new Map<string, Promise<void>>();
const MAX_AGENT_WS_PAYLOAD_BYTES = 20 * 1024 * 1024;
const MAX_AGENT_WS_PARTS_BYTES = MAX_AGENT_WS_PAYLOAD_BYTES - 4096;
let attached = false;

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (address === '::1') return true;
  const normalized = address.toLowerCase().startsWith('::ffff:')
    ? address.slice('::ffff:'.length)
    : address;
  const octets = normalized.split('.');
  return (
    octets.length === 4 &&
    octets.every((part) => /^\d{1,3}$/.test(part)) &&
    Number(octets[0]) === 127 &&
    octets.every((part) => Number(part) <= 255)
  );
}

function rejectRemoteLegacyUpgrade(
  socket: import('node:stream').Duplex,
): void {
  if (socket.destroyed) return;
  socket.on('error', () => {});
  socket.end(
    'HTTP/1.1 403 Forbidden\r\n' +
      'Connection: close\r\n' +
      'Content-Length: 0\r\n' +
      'Cache-Control: no-store\r\n\r\n',
    () => socket.destroy(),
  );
}

async function hasValidOptionalBearer(request: http.IncomingMessage): Promise<boolean> {
  const header = request.headers.authorization;
  if (header === undefined) return true;
  if (Array.isArray(header) || !header.trim()) return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1].trim();
  return Boolean(token && await resolveLocalOrCloudBearer(token));
}

export interface MobileUpgradeHandler {
  handleUpgrade(
    request: http.IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): boolean;
  close(): void;
}

export function attachWsGateway(
  server: http.Server,
  mobileUpgradeHandler?: MobileUpgradeHandler,
): WebSocketServer {
  // Idempotency guard: if already attached, return a no-op WSS
  if (attached) {
    mobileUpgradeHandler?.close();
    return new WebSocketServer({ noServer: true });
  }
  attached = true;

  // noServer mode: a single server.on('upgrade') handler (below) routes
  // upgrade requests to the agents WSS (/ws/agents) or the PTY proxy WSS
  // (/ws/pty/<id>). The agents `connection` behavior is unchanged.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AGENT_WS_PAYLOAD_BYTES });

  wss.on('connection', (ws) => {
    clients.add(ws); socketIdentityGenerations.set(ws, 0);
    if (attachmentActors.has(ws)) ws.send(JSON.stringify({ v: 1, type: 'session.authenticated' }));

    // Send initial sessions.list on connect
    try {
      const repo = new AgentSessionsRepository();
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'sessions.list',
          sessions: repo.listActive().filter(session => canReadWorkspaceSession(session, attachmentActors.get(ws))),
          resumable: repo.listResumable().filter(session => canReadWorkspaceSession(session, attachmentActors.get(ws))),
        }),
      );
    } catch {
      // DB may not be ready yet — ignore
    }

    ws.on('message', (raw) => handleClientMessage(ws, raw));
    const retire = () => { clients.delete(ws); attachmentActors.delete(ws); socketIdentityGenerations.set(ws, (socketIdentityGenerations.get(ws) ?? 0) + 1); };
    ws.on('close', retire); ws.on('error', retire);
  });

  // Forward claude.trigger events to all connected WS clients
  appEvents.on('claude.trigger', (payload: { taskId: string; taskTitle: string; triggeredByUserId: number | null }) => {
    broadcast({
      v: 1,
      type: 'trigger.fired',
      taskId: payload.taskId,
      taskTitle: payload.taskTitle,
      triggeredByUserId: payload.triggeredByUserId,
    });
  });

  const onRevoked = ({ projectId, userId }: { projectId: string; userId: number }) => {
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN && attachmentActors.get(ws) === userId) {
      ws.send(JSON.stringify({ v: 1, type: 'project.access.revoked', projectId }));
    }
  };
  appEvents.on('workspace.project_access_revoked', onRevoked);
  wss.once('close', () => appEvents.off('workspace.project_access_revoked', onRevoked));

  // Dedicated WSS for PTY proxy connections (/ws/pty/<id>).
  const ptyWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    if (mobileUpgradeHandler?.handleUpgrade(req, socket, head)) return;
    void (async () => {
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      /* default pathname */
    }
    const legacyAgentSocket = pathname === '/ws/agents';
    const legacyPtyMatch = pathname.match(/^\/ws\/pty\/([^/]+)$/);
    const legacyAgentSurface = Boolean(legacyAgentSocket || legacyPtyMatch);
    if (
      legacyAgentSurface &&
      !isAllowedLocalAgentSurfaceRequest(req.headers)
    ) {
      rejectRemoteLegacyUpgrade(socket);
      return;
    }
    if (legacyAgentSurface && !(await hasValidOptionalBearer(req))) {
      rejectRemoteLegacyUpgrade(socket);
      return;
    }
    if (
      legacyAgentSurface &&
      !isLoopbackAddress(
        (socket as import('node:stream').Duplex & {
          remoteAddress?: string;
        }).remoteAddress,
      )
    ) {
      rejectRemoteLegacyUpgrade(socket);
      return;
    }
    if (legacyAgentSocket) {
      const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1].trim();
      const actor = token ? await resolveLocalOrCloudBearer(token) : null;
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (actor) attachmentActors.set(ws, actor.id);
        wss.emit('connection', ws, req);
      });
      return;
    }
    if (legacyPtyMatch) {
      const ptyId = decodeURIComponent(legacyPtyMatch[1]);
      ptyWss.handleUpgrade(req, socket, head, (ws) => bridgePty(ws, ptyEngineUrl(ptyId)));
      return;
    }
    socket.destroy();
    })().catch(() => rejectRemoteLegacyUpgrade(socket));
  });
  wss.once('close', () => mobileUpgradeHandler?.close());

  return wss;
}

export function broadcast(msg: object, removedSession?: import('../models/agent_session').AgentSession): void {
  const envelope = msg as { type?: unknown; id?: unknown; sessionId?: unknown; session?: import('../models/agent_session').AgentSession };
  const repo = new AgentSessionsRepository();
  const key = envelope.session?.id ?? envelope.id ?? envelope.sessionId;
  const session = removedSession ?? (typeof key === 'string' ? repo.findById(key) ?? repo.findBySdkSessionId(key) : null);
  const type = typeof envelope.type === 'string' ? envelope.type : '';
  // SDK IDs are not local row IDs; actual durable association supplies the owner.
  // An unknown data-bearing frame or project event has no proven recipient scope.
  if (!session && (typeof key === 'string' || type === 'event' || type.startsWith('session.') || type.startsWith('worktree.') || type.startsWith('vcs.') || type.startsWith('file.') || type.startsWith('message.') || type.startsWith('transcript.') || type.startsWith('permission.') || type.startsWith('question.') || type === 'todo.updated' || type === 'output')) return;
  const raw = JSON.stringify(msg);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN && (!session || canReadWorkspaceSession(session, attachmentActors.get(ws)))) {
      try {
        ws.send(raw);
      } catch {
        // ignore broken pipe
      }
    }
  }
}

/**
 * Broadcast a full session row update to all connected WS clients.
 * Used by controller / stream bridge whenever a session row changes
 * in a way the client's local cache should reflect immediately (rename,
 * status transition, archive toggle, etc.).
 */
export function broadcastSessionUpdated(session: import('../models/agent_session').AgentSession): void {
  broadcast({ v: 1, type: 'session.updated', session });
}

/**
 * Broadcast a session removal (hard-delete) to all connected WS clients so
 * they can drop the row from their local cache immediately.
 */
export function broadcastSessionRemoved(id: string, session?: import('../models/agent_session').AgentSession): void {
  broadcast({ v: 1, type: 'session.removed', id }, session);
}

/** Broadcast that the agent-profile catalog changed. */
export function broadcastAgentConfigsChanged(): void {
  broadcast({ v: 1, type: 'agent-configs.changed' });
}

/**
 * OPC-M3-4 — Handle a `session.command` WS frame.
 *
 * Transport choice: WS frame over `session.command` (not a REST route).
 * Rationale: slash-command dispatch is a fire-and-forget operation that
 * arrives on the same live WS connection as `session.input`. Using a WS
 * frame keeps all user-initiated session interactions on the same channel
 * and avoids a cross-channel ordering hazard (WS input vs. REST command
 * racing in the SDK's message queue).
 *
 * Frame shape: { v:1, type:'session.command', id: localSessionId,
 *                command: string, arguments: string }
 *
 * On success: dispatchCommand is called with (sdkId, command, arguments,
 *             { directory, agent, model }) resolved exactly as for session.input.
 *             The SDK streams the response back via the event stream (same
 *             path as promptAsync), so no synchronous response is needed.
 * On error:   a { v:1, type:'error', id, message } frame is sent back.
 */
export async function handleCommandFrame(
  ws: WebSocket,
  msg: Record<string, unknown>,
): Promise<void> {
  const id = msg.id as string | undefined;
  const command = msg.command as string | undefined;
  const args = (msg.arguments ?? '') as string;

  if (!id || !command) {
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'error',
        id: id ?? '',
        message: 'session.command requires id and command fields',
      }),
    );
    return;
  }

  // Look up local session to verify it exists.
  let dbSession: import('../models/agent_session').AgentSession | null = null;
  try {
    dbSession = new AgentSessionsRepository().findById(id);
  } catch {
    // DB unavailable — treat as unknown session.
  }

  if (!dbSession) {
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'error',
        id,
        message: `Unknown session: ${id}`,
      }),
    );
    return;
  }

  if (!canReadWorkspaceSession(dbSession, attachmentActors.get(ws))) {
    ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Session identity is unavailable.' })); return;
  }

  // Look up the SDK session mapping.
  const sdkId = opencodeSessionMap.get(id);
  if (!sdkId) {
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'error',
        id,
        message: `No SDK session mapping for local session ${id}. Start or resume the session first.`,
      }),
    );
    return;
  }

  // Commands are turns: route them through the same per-session queue and the
  // same directory/profile/model guards as session.input (handleInputFrame).
  await enqueueInputFrame(ws, { id, data: `${command} ${args}`.trim() }, { command, arguments: args });
}

/**
 * OPC-M4-1 — Handle a `session.input` WS frame.
 *
 * Accepts either:
 *   - Legacy shape: `{ type: 'session.input', id, data: string }`
 *   - Parts shape:  `{ type: 'session.input', id, parts: Array<Part> }`
 *
 * When `parts` is present the full parts array is forwarded verbatim to
 * `promptAsync` (6th arg), enabling real multimodal input (FilePart with
 * data URIs). The text extracted from text-type parts is used as the
 * `data` string argument so the SDK's text path works unchanged.
 *
 * Size guard: any FilePart whose `url` exceeds 20 MB yields a clear error
 * frame and returns without calling promptAsync.
 *
 * Exported for unit testing (see src/__tests__/opc_m4_1_file_attachments.test.ts).
 */
export async function handleInputFrame(
  ws: WebSocket,
  msg: Record<string, unknown>,
  trustedTurn?: { agent?: string | null; origin?: 'prompt_api'; actorUserId?: number },
  slashCommand?: { command: string; arguments: string },
): Promise<void> {
  const id = msg.id as string | undefined;
  const admittedActor = trustedTurn?.actorUserId ?? attachmentActors.get(ws);
  const admittedSocketGeneration = trustedTurn?.origin === 'prompt_api' ? undefined : socketIdentityGenerations.get(ws) ?? 0;

  // OPC-M4-1: accept either legacy `data: string` or new `parts: Array<...>`.
  let data = msg.data as string | undefined;
  const partsInput = msg.parts as
    | Array<Record<string, unknown>>
    | undefined;

  let partsToForward: Array<Record<string, unknown>> | undefined;

  if (Array.isArray(partsInput) && partsInput.length > 0) {
    // Count the whole parts array, not only each file URL: several valid files
    // can otherwise exceed the socket budget together before normalization.
    if (Buffer.byteLength(JSON.stringify(partsInput), 'utf8') > MAX_AGENT_WS_PARTS_BYTES) {
      if (id) ws.send(JSON.stringify({ v: 1, type: 'error', id,
        message: 'combined attachments exceed the 20 MiB WebSocket message size limit. Reduce or remove files and try again.',
      }));
      return;
    }
    // OPC-M4-1 size guard: reject payloads with oversized file data URIs.
    const kMaxBytes = 20 * 1024 * 1024; // 20 MB
    for (const p of partsInput) {
      if (p.type === 'file' || p.type === 'image') {
        const url = p.url as unknown;
        if (typeof url === 'string' && url.length > kMaxBytes) {
          if (id) {
            ws.send(
              JSON.stringify({
                v: 1,
                type: 'error',
                id,
                message:
                  `Attachment exceeds the 20 MB size limit. Please reduce the file size and try again.`,
              }),
            );
          }
          return;
        }
      }
    }

    // Extract text from text parts for the `data` string.
    if (!data) {
      const textLines = partsInput
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text as string);
      data = textLines.join('\n').trim();
    }

    // Forward the full parts array (text + file parts) to the SDK.
    partsToForward = partsInput;
  }

  // M2-2: per-turn override on the WS frame, never persisted.
  const perTurnOverride = (msg.modelOverride ?? null) as {
    providerId?: string;
    modelId?: string;
  } | null;
  // Issue #604: per-turn reasoning budget + fast-mode, never persisted.
  const perTurnThinking = (msg.thinking ?? null) as {
    budget_tokens?: number;
  } | null;
  const perTurnFastMode = typeof msg.fastMode === 'boolean' ? msg.fastMode : null;
  // C2-D (S3) — optional per-turn runEpisodeId. Ordinary human-authored
  // turns from the Flutter composer never send this; it exists so a
  // scheduled/optimizer-initiated caller driving a run through this
  // interactive WS path (instead of the HTTP AgentRunner scheduler) can
  // bind the turn to a pre-reserved experiment cohort. Forwarded to
  // OpencodeStreamBridge below, which hands it to recordTerminalOutcome
  // when the turn reaches a terminal event.
  const perTurnRunEpisodeId =
    typeof msg.runEpisodeId === 'string' && msg.runEpisodeId.trim().length > 0
      ? msg.runEpisodeId.trim()
      : null;
  // OPC-M4-4: per-turn intra-session agent override, never persisted.
  // The Flutter composer sends `agent: <name>` (e.g. 'plan', 'build', or a
  // custom agent name) alongside the session.input frame. The SDK's
  // promptAsync body accepts an `agent?: string` field that routes the turn
  // to the named agent. Absent → SDK uses its default (build).
  const perTurnAgent = typeof msg.agent === 'string' && msg.agent.length > 0
    ? msg.agent
    : null;
  // The profile is a Rhythm config id; `agent` is only an OpenCode engine name.
  // Several profiles can use the same engine name (for example `build`).
  const perTurnProfileId = typeof msg.profileId === 'string' && msg.profileId.trim().length > 0
    ? msg.profileId.trim()
    : null;
  // Server-only scope override for callers that already resolved a stored
  // Rhythm profile. This is deliberately separate from the client frame so a
  // request cannot self-assert trusted profile scope or replace engine
  // identity.
  const trustedScopeAgent = typeof trustedTurn?.agent === 'string' && trustedTurn.agent.length > 0
    ? trustedTurn.agent
    : null;

  if (!id || typeof data !== 'string') {
    return;
  }
  if (msg.profileId !== undefined && perTurnProfileId === null) {
    ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Selected profile ID is invalid.' }));
    return;
  }

  // Auto (router) model mode for THIS turn. The session row is authoritative;
  // a valid `modelMode` on the frame overrides it for this turn only (never
  // persisted — clients PATCH the session to change the stored mode).
  const frameModelMode =
    msg.modelMode === 'auto' || msg.modelMode === 'fixed' ? msg.modelMode : null;

  let opencodeId = opencodeSessionMap.get(id);
  let cwd: string | undefined;
  let agentKind: string | undefined;
  let sessionProfileId: string | null = null;
  let sessionName: string | undefined;
  let sessionProviderId: string | null = null;
  let sessionModelId: string | null = null;
  let sessionModelMode: 'auto' | 'fixed' = 'fixed';
  let sessionThinkingBudget: number | null = null;
  let sessionFastMode = false;
  let sessionOwnerUserId: number | null = null;
  // #711: read permissionMode so it can be forwarded in the prompt opts.
  // The opencode server inspects this field in the body to bypass its
  // own per-tool permission gate — when 'bypassPermissions', it executes
  // tools without emitting permission.updated events. Without forwarding
  // it here, Claude/anthropic sessions silently hang waiting for user
  // approval while openrouter free sessions (chat-only, no tool calls)
  // appear to "work" because they never trigger tool-use at all.
  let sessionPermissionMode: PermissionMode = 'default';
  let attachmentSession: import('../models/agent_session').AgentSession | null = null;
  let sessionLookupFailed = false;
  try {
    const session = new AgentSessionsRepository().findById(id);
    if (session) {
      attachmentSession = session;
      cwd = session.cwd;
      agentKind = session.agentKind;
      sessionProfileId = session.profileId;
      sessionName = session.name;
      sessionProviderId = session.providerId;
      sessionModelId = session.modelId;
      sessionModelMode = session.modelMode === 'auto' ? 'auto' : 'fixed';
      sessionThinkingBudget = session.thinkingBudget ?? null;
      sessionFastMode = session.fastMode ?? false;
      sessionOwnerUserId = session.ownerUserId ?? null;
      sessionPermissionMode = session.permissionMode ?? 'default';
    }
  } catch {
    sessionLookupFailed = true;
  }
  if (sessionLookupFailed || (!attachmentSession && opencodeId)) {
    ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Session identity is unavailable.' }));
    return;
  }

  if (attachmentSession && !canReadWorkspaceSession(attachmentSession, admittedActor)) {
    ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Session identity is unavailable.' }));
    return;
  }

  if (partsToForward?.some((part) => part.type === 'file')) {
    try {
      partsToForward = await normalizePartAttachments(partsToForward, attachmentSession ?? { id, projectId: null }, attachmentActors.get(ws));
    } catch (error) {
      ws.send(JSON.stringify({ v: 1, type: 'error', id, message: error instanceof Error ? error.message : 'Attachment unavailable.' }));
      return;
    }
  }

  if (attachmentSession?.sdkSessionId) {
    try { await opencodeClient.assertDayflowSdkHistoryMayBeReused(attachmentSession.sdkSessionId); }
    catch { ws.send(JSON.stringify({v:1,type:'error',id,message:'SDK history is withheld because Dayflow dependencies changed.'})); return; }
  }

  // OPC-M1-4: If the session is in status='error', clear the error
  // state before forwarding the prompt. This is the "explicit user
  // action" that transitions the session out of error — the new
  // prompt signals intent to retry. clearErrorStatus is a no-op if
  // the session is not in error state.
  {
    const session = new AgentSessionsRepository().findById(id);
    if (session?.status === 'error') {
      const { streamBridge } = await import('./opencode_stream_bridge');
      streamBridge.clearErrorStatus(id);
    }
  }

  // Issue #653: legacy '__pending__' agent-less sessions are no
  // longer supported. The client must pick a model in the trigger
  // bubble BEFORE creating the session (POST /agent-sessions
  // rejects null/empty/'__pending__' agentIds with 400). Any session
  // row carrying the historical sentinel is invalid — reject the
  // input frame with a clear error so a stale client can be
  // updated. We deliberately do NOT resurrect the previous
  // resolve-on-first-turn path; that's the architectural mistake
  // #653 fixes.
  if (agentKind === '__pending__') {
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'error',
        id,
        message:
          "This chat was created in a legacy state ('__pending__'). " +
          'Close it and open a new chat from the task — the new ' +
          'flow lets you pick the model before sending. (#653)',
      }),
    );
    return;
  }

  // Rhythm profile IDs own model/tool/skill policy; `agent` and agentKind are
  // OpenCode execution names. A disabled config named `build` must not shadow
  // an enabled session profile whose ocAgent is also `build`. Explicit profile
  // switches carry profileId. Older clients sometimes put a profile ID in
  // `agent`: recognize only an unambiguous ID whose engine name differs.
  let legacyCanonicalProfileId: string | null = null;
  if (!perTurnProfileId && perTurnAgent && perTurnAgent !== agentKind) {
    try {
      const candidate = new AgentConfigsRepository().getById(perTurnAgent);
      if (candidate && (candidate.ocAgent?.trim() || candidate.id) !== perTurnAgent) {
        legacyCanonicalProfileId = candidate.id;
      }
    } catch {
      // The profile guard below handles unavailable storage.
    }
  }
  const scopeAgentId = trustedScopeAgent ?? perTurnProfileId ?? legacyCanonicalProfileId ?? sessionProfileId ?? perTurnAgent ?? agentKind ?? null;
  const storedTaskScope = taskScopeForSession(attachmentSession);
  const reviewerIdentity = isOrgReviewerSession(attachmentSession) ||
    isOrgReviewerSession({ profileId: scopeAgentId, opencodeAgentId: perTurnAgent });
  const turnTaskScope = reviewerIdentity ? 'reviewer' : storedTaskScope;
  if (turnTaskScope === 'reviewer' && sessionPermissionMode === 'bypassPermissions') {
    ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Org Reviewer cannot use bypassPermissions.' }));
    return;
  }
  if (scopeAgentId) {
    try {
      const configsRepo = new AgentConfigsRepository();
      const config =
        configsRepo.getById(scopeAgentId) ??
        (sessionProfileId || perTurnProfileId || trustedScopeAgent
          ? undefined
          : configsRepo.list().find((candidate) => candidate.ocAgent === scopeAgentId));
      if (!config && (sessionProfileId || perTurnProfileId || trustedScopeAgent)) {
        ws.send(JSON.stringify({ v: 1, type: 'error', id, message: `agent not configured: '${scopeAgentId}'` }));
        return;
      }
      if (config) {
        const blockReason = agentConfigExecutionBlockReason(config);
        if (blockReason) {
          ws.send(JSON.stringify({ v: 1, type: 'error', id, message: blockReason }));
          return;
        }
        if (perTurnProfileId && perTurnAgent && perTurnAgent !== (config.ocAgent?.trim() || config.id)) {
          ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Selected profile does not match the requested engine agent.' }));
          return;
        }
      }
    } catch {
      // Preserve the existing fail-open behavior when the local DB is
      // unavailable; the projection/registry boundaries remain fail-closed.
    }
  }

  // #884 — resolve the model/provider for this turn ONCE, BEFORE
  // building/pushing the MCP allowlist, so createSession/updateSessionAllowlist
  // can trim the allowlist to Gemini's function-declaration cap when the
  // resolved provider is `google` (direct route or a model-fallback route).
  // The prompt-send path further below reuses `resolvedTurnModel` instead of
  // calling resolveModelForSessionTurn a second time — same inputs
  // (agentKind/sessionProviderId/sessionModelId/perTurnOverride) each produce
  // the same result, so this is a pure move, not a behavior change. Non-fatal:
  // a resolution failure here leaves `resolvedTurnModel` undefined, which is
  // treated as "not google" (no cap applied) here — the prompt-send path's own
  // undefined-model guard still runs unchanged below.
  let resolvedTurnModel: { providerID: string; modelID: string } | undefined;
  let resolvedTurnProvenance: {
    requestedSource: import('../models/model_provenance').RequestedSource;
    requestedTier: string | null;
    routeAuthed: boolean | null;
  } | undefined;
  const turnModelMode: 'auto' | 'fixed' = frameModelMode ?? sessionModelMode;
  const turnSessionAuto = turnModelMode === 'auto';
  let routedVariant: string | undefined;
  if (scopeAgentId || turnSessionAuto) {
    try {
      const { resolveModelForSessionTurnWithProvenance } = await import('./agent_model_resolver');
      const resolution = await resolveModelForSessionTurnWithProvenance({
        agentId: scopeAgentId ?? 'build',
        sessionProviderId,
        sessionModelId,
        perTurnOverride,
        sessionModelMode: turnModelMode,
        // #1108 — lets a successful manual per-turn override persist onto
        // this session row so it survives the NEXT prompt instead of
        // silently reverting to the stale stored provider/model.
        sessionId: id,
      });
      resolvedTurnModel = resolution.route;
      resolvedTurnProvenance = resolution;
      // Local decision engine (routing scope -> tier router -> capacity layer),
      // shared with the mobile proxy. No-op when the features are off; never
      // overrides pinned sources; never throws.
      // Skipped for slash commands: the engine expands the command template, so
      // there is no prompt to classify; they use the session's resolved route.
      if (!slashCommand) {
        const { routeTurnForSession } = await import('./decision/turn_routing');
        let routingRow: import('./decision/turn_routing').TurnRoutingSessionRow | null = null;
        try {
          routingRow = new AgentSessionsRepository().findById(id);
        } catch {
          routingRow = null;
        }
        const turnRouting = await routeTurnForSession({
          sessionRow: routingRow,
          sessionId: id,
          prompt: data ?? '',
          agentId: scopeAgentId ?? 'build',
          requestedSource: resolution.requestedSource,
          requestedTier: resolution.requestedTier,
          baseRoute: resolution.route,
          sessionAuto: turnSessionAuto,
        });
        if (turnRouting.held) {
          // Free Mode F1: held for paid capacity; nothing is dispatched to any model. D2: keep the
          // owner-scoped original input so the turn can drain automatically once paid capacity returns.
          const { recordHeldTurn } = await import('./decision/router_free_held_turns');
          await recordHeldTurn({ sessionId: id, origin: trustedTurn?.origin === 'prompt_api' ? 'prompt_api' : 'desktop', inputText: data ?? '',
            options: { modelOverride: msg.modelOverride, thinking: msg.thinking, fastMode: typeof msg.fastMode === 'boolean' ? msg.fastMode : undefined,
              agent: typeof msg.agent === 'string' ? msg.agent : null, ...(Array.isArray(partsInput) ? { parts: partsInput } : {}) } })
            .catch(err => console.error('[ws_gateway] held turn record failed (turn stays held, not sent):', err));
          ws.send(JSON.stringify({ v: 1, type: 'error', id, message: turnRouting.held.message }));
          return;
        }
        routedVariant = turnRouting.variant;
        if (turnRouting.applied) {
          resolvedTurnModel = turnRouting.route;
          resolvedTurnProvenance = {
            ...resolution,
            requestedSource: turnRouting.requestedSource as import('../models/model_provenance').RequestedSource,
            requestedTier: turnRouting.requestedTier,
          };
        }
      }
    } catch (err) {
      console.error(`[ws_gateway] early model resolution for Gemini tool cap failed (non-fatal):`, err);
    }
  }
  if ((await import('./qualification_fixture_service')).qualificationStopBeforeSdk(id)) {
    ws.send(JSON.stringify({v:1,type:'error',id,message:'Qualification router observation complete; intentional pre-SDK stop.'}));
    return;
  }
  const resolvedTurnProviderId: string | null = resolvedTurnModel?.providerID ?? null;

  let wsMcpRoleConfig: import('./agent_profile_scope').McpRoleConfig | undefined;
  let wsAllowedSkillsJson: string | null = null;
  // #775/#916 (skill-scope): the resolved profile's permitted skill NAMES,
  // parsed from allowed_skills_json. undefined = unrestricted; [] = deny all.
  let wsSkillNames: string[] | undefined = undefined;
  let wsSystemPrompt: string | null = null;
  let wsOcAgent: string | null = null;
  try {
    const wsProfileScope = await resolveProfileScope(scopeAgentId);
    wsMcpRoleConfig = wsProfileScope.mcpRoleConfig ?? undefined;
    wsAllowedSkillsJson = wsProfileScope.allowedSkillsJson;
    // #775/#916 (skill-scope): parse allowed_skills_json into the names array
    // pushed to the fork. null means unrestricted; a present empty or malformed
    // value denies all.
    if (wsAllowedSkillsJson !== null) {
      wsSkillNames = [];
      try {
        const parsed = JSON.parse(wsAllowedSkillsJson);
        if (Array.isArray(parsed)) {
          wsSkillNames = parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
        }
      } catch {
        console.error(
          `[ws_gateway] session ${id}: profile=${scopeAgentId ?? 'profile'} invalid allowedSkillsJson; denying all skills. offendingValue=`,
          wsAllowedSkillsJson,
        );
      }
    }
    wsSystemPrompt = wsProfileScope.systemPrompt;
    wsOcAgent = wsProfileScope.ocAgent;
    if (wsMcpRoleConfig) {
      console.log(
        `[ws_gateway] session ${id}: profile mcpRoleConfig resolved from '${scopeAgentId}' (role=${wsMcpRoleConfig.role}, servers=${Object.keys(wsMcpRoleConfig.mcpServers).join(',')})`,
      );
    }
    // #765 — persist the resolved scope onto the session row so it is auditable
    // and survives a later resume. Clear it (null) when the picked profile
    // imposes no restriction so a row never carries a stale allowlist after the
    // user switches to an unrestricted profile.
    try {
      new AgentSessionsRepository().setMcpScope(
        id,
        wsMcpRoleConfig?.role ?? null,
        wsMcpRoleConfig?.allowedToolsJson ?? null,
      );
    } catch (persistErr) {
      console.error(`[ws_gateway] setMcpScope persist failed (non-fatal):`, persistErr);
    }
  } catch (err) {
    // Non-fatal: a scope-resolution failure must never block an interactive turn.
    console.error(`[ws_gateway] resolveProfileScope failed (non-fatal):`, err);
  }

  // OPC-M1-5 Auto-resume: sessions persist in SQLite across api_server
  // restarts, but `opencodeSessionMap` is in-process and is wiped
  // on each boot. If the user sends input to a session that has
  // no current SDK mapping, try to re-attach to the EXISTING SDK
  // session first (using sdk_session_id from the DB row), then
  // fall back to creating a fresh session only if the SDK session
  // is gone.
  if (!opencodeId) {
    if (!cwd) {
      console.warn(
        `[ws_gateway] session.input for unknown session ${id} (no DB row); dropping`,
      );
      return;
    }
    try {
      // OPC-M1-5: look up the persisted sdk_session_id first.
      const dbSessionForResume = new AgentSessionsRepository().findById(id);
      const taskScope = turnTaskScope;
      if (taskScope === 'reviewer' && sessionPermissionMode === 'bypassPermissions') {
        ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Org Reviewer cannot resume with bypassPermissions.' }));
        return;
      }
      const persistedSdkId = dbSessionForResume?.sdkSessionId ?? null;

      if (persistedSdkId) {
        // Try to re-attach to the existing SDK session.
        const existingSession = await opencodeClient.getSession(persistedSdkId);
        if (existingSession) {
          // Revoke historical native general/explore grants before the old
          // SDK session can accept another Reviewer turn.
          if (taskScope === 'reviewer' && !(await opencodeClient.updateSessionPermissionMode(
            existingSession.id, sessionPermissionMode, taskScope,
          ))) {
            ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Could not restore Org Reviewer task scope.' }));
            return;
          }
          // Re-attach path — session is alive.
          opencodeId = existingSession.id;
          opencodeSessionMap.set(id, opencodeId);
          const { streamBridge } = await import('./opencode_stream_bridge');
          streamBridge.clearErrorStatus(id);
          streamBridge
            .streamSession(id, opencodeId, cwd)
            .catch((err) =>
              console.error(
                `[ws_gateway] auto-resume (re-attach) stream bridge error for ${id}:`,
                err,
              ),
            );
          console.log(
            `[ws_gateway] auto-resumed (re-attached) session ${id} -> SDK ${opencodeId}`,
          );
        } else {
          // SDK session is gone — create a fresh one and persist the new id.
          // P1a: pass wsMcpRoleConfig so the new session inherits the profile's
          // MCP scope even after an auto-resume.
          console.warn(
            `[ws_gateway] SDK session "${persistedSdkId}" gone for local session ${id} — creating fresh`,
          );
          const freshSession = await opencodeClient.createSession(
            sessionName ?? 'Resumed',
            cwd,
            wsMcpRoleConfig,
            wsSkillNames,
            resolvedTurnProviderId,
            undefined,
            sessionPermissionMode,
            taskScope,
          );
          // #1222 — createSession no longer returns a bare `null`; check `.id`
          // explicitly so a truthy `{ error }` failure object is never
          // mistaken for a successful session.
          if (!freshSession.id) {
            ws.send(
              JSON.stringify({
                v: 1,
                type: 'error',
                id,
                message: 'Could not resume session — Opencode engine unavailable.',
              }),
            );
            return;
          }
          opencodeId = freshSession.id;
          opencodeSessionMap.set(id, opencodeId);
          new AgentSessionsRepository().setSdkSessionId(id, opencodeId);
          const { streamBridge } = await import('./opencode_stream_bridge');
          streamBridge
            .streamSession(id, opencodeId, cwd)
            .catch((err) =>
              console.error(
                `[ws_gateway] auto-resume (fresh after gone) stream bridge error for ${id}:`,
                err,
              ),
            );
          console.log(
            `[ws_gateway] auto-resumed (fresh, old SDK gone) session ${id} -> SDK ${opencodeId}`,
          );
        }
      } else {
        // Legacy path: no sdk_session_id persisted — create a fresh session.
        // P1a: pass wsMcpRoleConfig so the new session inherits the profile's
        // MCP scope.
        const opencodeSession = await opencodeClient.createSession(
          sessionName ?? 'Resumed',
          cwd,
          wsMcpRoleConfig,
          wsSkillNames,
          resolvedTurnProviderId,
          undefined,
          sessionPermissionMode,
          taskScope,
        );
        // #1222 — check `.id` explicitly (see comment on the sibling branch above).
        if (!opencodeSession.id) {
          ws.send(
            JSON.stringify({
              v: 1,
              type: 'error',
              id,
              message: 'Could not resume session — Opencode engine unavailable.',
            }),
          );
          return;
        }
        opencodeId = opencodeSession.id;
        opencodeSessionMap.set(id, opencodeId);
        new AgentSessionsRepository().setSdkSessionId(id, opencodeId);
        const { streamBridge } = await import('./opencode_stream_bridge');
        streamBridge
          .streamSession(id, opencodeId, cwd)
          .catch((err) =>
            console.error(
              `[ws_gateway] auto-resume (legacy fresh) stream bridge error for ${id}:`,
              err,
            ),
          );
        console.log(
          `[ws_gateway] auto-resumed (legacy fresh) session ${id} -> SDK ${opencodeId}`,
        );
      }
    } catch (err) {
      console.error(
        `[ws_gateway] auto-resume failed for session ${id}:`,
        err,
      );
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'error',
          id,
          message: `Could not resume session: ${String(err)}`,
        }),
      );
      return;
    }
  }

  // POST /agent-sessions/:id/prompt reaches this same path even when the SDK
  // ID is already mapped. Reassert the effective task scope before every turn.
  // A later ordinary turn can restore general/explore after a Reviewer switch.
  if (turnTaskScope !== false && (!opencodeId ||
      !(await opencodeClient.updateSessionPermissionMode(opencodeId, sessionPermissionMode, turnTaskScope)))) {
    ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Could not restore session task scope.' }));
    return;
  }

  // #765 — push the resolved MCP allowlist onto the existing fork session so
  // filterMcpToolsByAllowlist in prompt.ts reads it at prompt time. This is
  // necessary when `opencodeId` was already in the map (set by
  // POST /agent-sessions before the user picked a profile); those sessions
  // were created without an allowlist, so we PATCH it here per-turn.
  // For freshly-created sessions (the if-block above) this is a no-op
  // update to the same value, which is harmless.
  // Issue #855: pass the WHOLE wsMcpRoleConfig through to updateSessionAllowlist
  // (which expands it via the same expandMcpAllowlist() createSession uses) —
  // do NOT hand-roll `JSON.parse(wsMcpRoleConfig.allowedToolsJson) as string[]`
  // here. `allowedToolsJson` is the raw, UNEXPANDED profile JSON and can be a
  // tools-map object (`{"canva":["tool1"]}`) rather than a bare server-name
  // array, depending on how the profile's allowed_mcps_json was authored. That
  // wrong-shape parse was silently defeating this entire guard: the malformed
  // PATCH failed the fork's strict McpAllowlist schema validation, was
  // swallowed by the catch below as "non-fatal", and the session's
  // mcpAllowlist stayed unset — so filterMcpToolsByAllowlist saw `undefined`
  // and injected the FULL tool surface for every profiled turn.
  try {
    await opencodeClient.updateSessionAllowlist(
      opencodeId,
      wsMcpRoleConfig ?? null,
      resolvedTurnProviderId,
      data,
    );
  } catch (allowlistErr) {
    console.error(`[ws_gateway] updateSessionAllowlist failed (non-fatal):`, allowlistErr);
  }

  // #775 (skill-scope): push the resolved skill allowlist onto the existing fork
  // session so SystemPrompt.skills / the skill tool / its execute-guard scope to it
  // at prompt time. Mirrors the MCP block above — necessary because sessions created
  // by POST /agent-sessions (before the user picked a profile) carry no allowlist, so
  // we PATCH it here per-turn. null clears a stale prior restriction when the user
  // switches to an unrestricted profile; [] is an explicit deny-all restriction.
  try {
    await opencodeClient.updateSessionSkillAllowlist(opencodeId, wsSkillNames ?? null);
  } catch (skillAllowlistErr) {
    console.error(`[ws_gateway] updateSessionSkillAllowlist failed (non-fatal):`, skillAllowlistErr);
  }

  try {
    // #884: reuse the model resolved earlier (before the MCP allowlist push)
    // instead of calling resolveModelForSessionTurn again — same inputs,
    // same result, one fewer auth-catalog round trip per turn.
    const model = resolvedTurnModel;

    // Guard: if model is undefined (unknown agentKind not in the
    // resolver's fallback table), surface the problem explicitly
    // instead of forwarding an undeclared model to the SDK.  The SDK
    // silently no-ops on undefined model — it stores the user message
    // part and publishes message.updated events, but never fires an
    // LLM call, leaving the UI stuck on "working" indefinitely.
    if (!model && (agentKind || sessionProfileId || perTurnProfileId || legacyCanonicalProfileId || trustedScopeAgent)) {
      console.error(
        `[ws_gateway] session ${id}: could not resolve model for agentKind='${agentKind}' — no route in catalog`,
      );
      ws.send(
        JSON.stringify({
          v: 1,
          type: 'error',
          id,
          message: `Could not resolve a model for agent '${agentKind}'. Please select a model in the session settings.`,
        }),
      );
      return;
    }
    console.log(
      `[ws_gateway] session ${id}: routing turn to ${model ? `${model.providerID}/${model.modelID}` : '<no model>'}`,
    );

    // Issue #604: build optional thinking / fast-mode opts to pass through.
    // Resolution order: per-turn field overrides session-level field.
    const effectiveThinkingBudget = perTurnThinking?.budget_tokens ?? sessionThinkingBudget;
    const effectiveFastMode = perTurnFastMode ?? sessionFastMode;
    // OPC-M4-4: include the per-turn agent name when provided.
    // #711: include permissionMode so the opencode server can honour
    // it in-turn (bypassing its per-tool permission gate) rather than
    // relying solely on the stream bridge's post-hoc auto-respond path.
    // The opencode server reads this field from the prompt body and
    // skips emitting permission.updated events for tool calls when it
    // is 'bypassPermissions' — without this, Claude/anthropic sessions
    // silently stall while waiting for user permission approval, even
    // though Rhythm already has the permissionMode stored on the session.
    //
    // #714: The opencode server's prompt body accepts `reasoningConfig` to
    // enable extended thinking / reasoning. The field shape (confirmed by
    // inspecting the opencode v1.14.40 binary) is:
    //   reasoningConfig: { type: "enabled", budgetTokens: <N> }
    // This is the canonical field for BOTH the anthropic and bedrock paths.
    // The older `thinking: { budget_tokens: N }` (snake_case) was wrong and
    // silently ignored by the server — it is NOT in the opencode prompt body
    // schema (Ih in the binary). openrouter "free" models (e.g. DeepSeek-R1)
    // emit reasoning blocks unconditionally, masking the bug on that path.
    if (effectiveThinkingBudget !== null) {
      console.log(
        `[ws_gateway] session ${id}: enabling reasoning via reasoningConfig.budgetTokens=${effectiveThinkingBudget}`,
      );
    }
    // P2: Resolve the OpenCode engine `agent` independently from profile scope.
    // A client per-turn override still wins. Both ordinary and server-trusted
    // profile turns use ocAgent; the row's provider kind is not an engine mode.
    // Per docs/ai/decisions/2026-06-24-sdk-per-session-system-prompt.md:
    //   profile.ocAgent is an opencode *mode* ('build'/'plan'/etc.), NOT the Rhythm
    //   provider kind — forwarding it is safe and different from the #738 guardrail.
    //   wsOcAgent is null when the profile has no ocAgent; perTurnAgent is null when
    //   the Flutter client didn't send an explicit per-turn agent override.
    const configuredAgent = legacyCanonicalProfileId ? wsOcAgent : perTurnAgent ?? wsOcAgent;
    // The accepted Org Reviewer profile may deliberately leave ocAgent unset.
    // Its signed MCP calls still require the registered Reviewer engine identity;
    // preserve the ordinary null-ocAgent default and any explicit turn override.
    const effectiveAgent: string | null = configuredAgent ??
      (scopeAgentId === 'org-reviewer' && reviewerIdentity ? 'org-reviewer' : null);
    const assertCurrentProjectAccess = (): void => {
      if (admittedSocketGeneration !== undefined && (socketIdentityGenerations.get(ws) ?? 0) !== admittedSocketGeneration) throw new Error('Session identity changed.');
      const current = new AgentSessionsRepository().findById(id);
      if (attachmentSession && !current || current && !canReadWorkspaceSession(current, admittedActor)) {
        throw new Error('Session identity is unavailable.');
      }
    };
    assertCurrentProjectAccess();
    if (slashCommand) {
      // ponytail: the command body carries only directory/agent/model — no system,
      // reasoning, fastMode or permissionMode fields exist on it. The engine's
      // command route blocks until the turn completes, so don't hold the
      // per-session input queue on it; surface failure as an error frame.
      const sendCommandError = (message: string) =>
        ws.send(JSON.stringify({ v: 1, type: 'error', id, message }));
      void opencodeClient
        .dispatchCommand(opencodeId, slashCommand.command, slashCommand.arguments, {
          directory: cwd,
          agent: effectiveAgent ?? undefined,
          model: model ? `${model.providerID}/${model.modelID}` : undefined,
        }, assertCurrentProjectAccess)
        .then(
          (result) => { if (!result) sendCommandError(`Command '${slashCommand.command}' failed in Opencode engine.`); },
          (err) => sendCommandError(String(err)),
        );
      return;
    }
    // #1039 Cause B parity with agent_runner.ts (runningAsOwnAgent): running AS the
    // profile's own registered agent, its .md body already IS the profile prompt and the
    // engine layers `system:` after it, so forwarding it again duplicates it (and makes the
    // Dayflow projection's single-occurrence user.system removal ambiguous). The mcpRole
    // path keeps the override, exactly like the runner.
    const profileSystemPrompt = !wsMcpRoleConfig && effectiveAgent !== null && effectiveAgent === scopeAgentId
      ? null
      : wsSystemPrompt;
    let sdkOpts = (routedVariant !== undefined || effectiveThinkingBudget !== null || effectiveFastMode || effectiveAgent !== null || sessionPermissionMode !== 'default' || profileSystemPrompt !== null)
      ? {
          ...(routedVariant !== undefined ? { variant: routedVariant } : {}),
          ...(effectiveThinkingBudget !== null
            ? { reasoningConfig: { type: 'enabled', budgetTokens: effectiveThinkingBudget } }
            : {}),
          ...(effectiveFastMode ? { fastMode: true } : {}),
          ...(effectiveAgent !== null ? { agent: effectiveAgent } : {}),
          ...(sessionPermissionMode !== 'default' ? { permissionMode: sessionPermissionMode } : {}),
          ...(profileSystemPrompt !== null ? { system: profileSystemPrompt } : {}),
        }
      : undefined;

    // Bind through unknown to allow passing extra opts / parts that the
    // hand-typed SDK typedef may not list — these are forwarded
    // best-effort. CRITICAL: use `.bind(opencodeClient)` so the
    // method retains its `this` binding. Bare `as unknown as` cast
    // loses `this`, and the very first line of promptAsync reads
    // `this.client` → throws `TypeError: Cannot read properties of
    // undefined (reading 'client')` on every prompt. Regression from
    // acdc835 (#604) which introduced the casted alias.
    const promptFn = opencodeClient.promptAsync.bind(
      opencodeClient,
    ) as unknown as (
      id: string,
      data: string,
      model?: { providerID: string; modelID: string },
      cwd?: string,
      opts?: Record<string, unknown>,
      parts?: Array<Record<string, unknown>>,
      // C2-D (S4) — real prompt-dispatch boundary hook; see
      // OpencodeClientService.promptAsync's C2-C contract.
      beforeDispatch?: () => Promise<void>,
      provenance?: import('../models/model_provenance').DispatchInput,
      managed?: Parameters<typeof opencodeClient.promptAsync>[8],
      foreground?: Parameters<typeof opencodeClient.promptAsync>[9],
      callback?: Parameters<typeof opencodeClient.promptAsync>[10],
      approvalResume?: Parameters<typeof opencodeClient.promptAsync>[11],
      finalExposure?: () => void,
    ) => Promise<boolean>;

    // The fork SDK accepts a per-turn `system` field. Keep retrieved context in
    // that hidden seam so message text/parts remain exactly user-authored
    // across persistence, replay, transcript export, and rate-limit handoff.
    const forwardData = data;
    const forwardParts = partsToForward;
    const transientSystemBlocks: string[] = [];
    let wsInjectedSkillIds: string[] = [];
    if (isSkillInjectionEnabled()) {
      try {
        // P1b: pass the profile's allowedSkillsJson so only permitted skills are injected.
        const preface = buildSkillsPreface(data, { allowedSkillsJson: wsAllowedSkillsJson });
        if (preface.text) {
          transientSystemBlocks.push(preface.text);
          wsInjectedSkillIds = preface.skillIds;
          console.log(
            `[ws_gateway] session ${id}: injected ${wsInjectedSkillIds.length} retrieved skill(s) into prompt preface`,
          );
        }
      } catch (err) {
        // Non-fatal — never block a turn on retrieval failure.
        console.error(`[ws_gateway] skill preface build failed (non-fatal):`, err);
      }
    }

    // Automatic memory is owner-scoped from agent_sessions.owner_user_id.
    // Unknown/null owners remain fail-closed for user-owned rows.
    const memPreface = await prepareAutomaticMemoryPreface({
      query: data,
      sessionId: id,
      ownerUserId: sessionOwnerUserId,
    });
    if (memPreface?.text) {
      transientSystemBlocks.push(memPreface.text);
    }

    if (transientSystemBlocks.length > 0) {
      sdkOpts = {
        ...(sdkOpts ?? {}),
        system: [profileSystemPrompt, ...transientSystemBlocks]
          .filter((block): block is string => typeof block === 'string' && block.length > 0)
          .join('\n\n'),
      };
    }

    // C2-D (S4) — interactive WS prompt-dispatch boundary: reserve/prepare an
    // experiment treatment for this run episode, the same reserve-before-
    // dispatch + commit-at-dispatch contract C1/C2-C built for the scheduled
    // path (agent_runner.ts's _runOnce). A reserved cohort's exact bound
    // system prompt wins UNCONDITIONALLY over the profile's own systemPrompt
    // and any transient skill/memory preface below — the receipt binds the
    // effective-prompt HASH to exactly what is sent, so nothing may be
    // appended after it. `reservedEnrollmentForCommit` +
    // `readyPreparationForCommit` stay null (no override, no commit hook)
    // whenever no runEpisodeId was supplied or no experiment matches this
    // profile — an ordinary interactive turn is completely unaffected.
    let reservedEnrollmentForCommit: ExperimentEnrollment | null = null;
    let readyPreparationForCommit: Extract<ReservedTreatmentPreparation, { status: 'ready' }> | null = null;
    if (perTurnRunEpisodeId) {
      const resolvedProfileId = scopeAgentId ?? 'claude-code';
      try {
        const reservedEnrollment = await reserveRunEnrollment(perTurnRunEpisodeId, resolvedProfileId);
        if (reservedEnrollment) {
          // Re-verify target + binding BEFORE the exact override is baked
          // into sdkOpts.system. The REAL commit (with its own fresh
          // re-verification) happens only at the dispatch boundary via
          // commitReservedTreatmentDispatch, below.
          const preparation = await prepareReservedTreatment(reservedEnrollment);
          if (preparation.status !== 'ready') {
            if (preparation.status === 'target_drifted') {
              await markRunEnrollmentTargetDrifted(perTurnRunEpisodeId).catch(() => {});
            } else {
              await markRunEnrollmentPreDispatchFailed(perTurnRunEpisodeId).catch(() => {});
            }
            console.error(
              `[ws_gateway] session ${id}: pre-dispatch treatment preparation failed (${preparation.status})`,
            );
            ws.send(
              JSON.stringify({
                v: 1,
                type: 'error',
                id,
                message: 'Experiment treatment preparation failed before dispatch — no prompt sent.',
              }),
            );
            return;
          }
          sdkOpts = { ...(sdkOpts ?? {}), system: preparation.systemPromptOverride };
          reservedEnrollmentForCommit = reservedEnrollment;
          readyPreparationForCommit = preparation;
        }
      } catch (err) {
        // A profile-collision throw means `perTurnRunEpisodeId` is already
        // bound to a DIFFERENT profile's enrollment — never this run's own.
        // Leave that reservation untouched; only fail THIS run's own
        // reservation (if any) closed.
        const isProfileCollision = err instanceof RunEnrollmentProfileCollisionError;
        if (!isProfileCollision) {
          await markRunEnrollmentPreDispatchFailed(perTurnRunEpisodeId).catch(() => {});
        }
        console.error(
          `[ws_gateway] session ${id}: pre-dispatch enrollment state transition failed:`,
          err,
        );
        ws.send(
          JSON.stringify({
            v: 1,
            type: 'error',
            id,
            message: 'Experiment enrollment failed before dispatch — no prompt sent.',
          }),
        );
        return;
      }
    }

    // #930 — retain the original user message plus hidden per-turn system
    // context. Handoff can replay the turn without ever recasting retrieved
    // context as user-authored text.
    if (opencodeId) {
      retainTurn(id, {
        sdkSessionId: opencodeId,
        data: forwardData,
        parts: forwardParts,
        cwd,
        sdkOpts,
        model,
        mcpRoleConfig: wsMcpRoleConfig ?? null,
      });
    }

    // C2-D (S3) — bind this turn's runEpisodeId, if the frame supplied one,
    // BEFORE dispatch so it is already in place no matter how quickly the
    // engine's session.idle/session.error event races back.
    if (perTurnRunEpisodeId) {
      const { streamBridge } = await import('./opencode_stream_bridge');
      streamBridge.setPendingRunEpisodeId(id, perTurnRunEpisodeId);
    }
    // C2-D (S4) — the real prompt-dispatch boundary hook. When a reservation
    // is ready, this is the ONLY place the reserved -> dispatched transition
    // and the immutable receipt insert may happen: OpencodeClientService
    // invokes it after constructing the exact SDK request (including this
    // override in sdkOpts.system). Later awaited authority checks follow it;
    // finalExposure repeats only current account/project admission at the SDK boundary.
    // A throwing hook blocks the SDK call entirely (caught by
    // this function's outer catch, below).
    const beforeDispatch = async (): Promise<void> => {
      assertCurrentProjectAccess();
      if (reservedEnrollmentForCommit && readyPreparationForCommit) {
        await commitReservedTreatmentDispatch(reservedEnrollmentForCommit, readyPreparationForCommit);
        assertCurrentProjectAccess();
      }
    };
    const promptOk = await promptFn(
      opencodeId,
      forwardData,
      model,
      cwd,
      sdkOpts,
      forwardParts,
      beforeDispatch,
      resolvedTurnProvenance
        ? {
            sessionId: id,
            sdkSessionId: opencodeId,
            origin: trustedTurn?.origin ?? 'ws_input',
            requestedSource: resolvedTurnProvenance.requestedSource,
            requestedProviderId: model?.providerID ?? null,
            requestedModelId: model?.modelID ?? null,
            requestedTier: resolvedTurnProvenance.requestedTier,
            resolvedProviderId: model?.providerID ?? null,
            resolvedModelId: model?.modelID ?? null,
            routeAuthed: resolvedTurnProvenance.routeAuthed,
            finalProviderId: model?.providerID ?? null,
            finalModelId: model?.modelID ?? null,
          }
        : undefined,
      undefined, undefined, undefined, undefined,
      assertCurrentProjectAccess,
    );
    if (!promptOk && reservedEnrollmentForCommit) {
      // The boundary hook never ran (client readiness disappeared between
      // session creation and this call) or ran but the SDK itself still
      // failed to enqueue the turn. Either way a still-`reserved` enrollment
      // must not be left eligible/countable — fail it closed. Harmless no-op
      // (illegal_transition, ignored) when the hook already committed
      // reserved -> dispatched.
      await markRunEnrollmentPreDispatchFailed(perTurnRunEpisodeId!).catch(() => {});
    }
    if (!promptOk) {
      ws.send(JSON.stringify({ v: 1, type: 'error', id, message: 'Could not enqueue prompt in Opencode engine.' }));
      return;
    }

    // #929 — evaluateHarvestedDrafts() is NOT called here. `promptFn`
    // (promptAsync) resolves once the turn is submitted to the engine, not
    // once its response (incl. any `skill`-tool call) is durably persisted —
    // that happens later, asynchronously, when OpencodeStreamBridge handles
    // the SDK's `session.idle` event. Calling the evaluator here always sees
    // last turn's usage count, one behind the turn that just ran — with no
    // later turn to re-check, a draft that crosses the threshold on its LAST
    // exercising turn would never get evaluated. See the real post-turn hook
    // (same posture as queueSkillExtraction) in opencode_stream_bridge.ts's
    // `session.idle` handler, right after the turn's message is persisted.

    // P3-2: bump `uses` for each injected skill (non-fatal). Done after a
    // successful enqueue; the preface text itself is never persisted.
    if (wsInjectedSkillIds.length > 0) {
      try {
        const skillsRepo = new AgentSkillsRepository();
        for (const skillId of wsInjectedSkillIds) {
          skillsRepo.incrementUses(skillId);
        }
      } catch (err) {
        console.error(`[ws_gateway] incrementUses failed (non-fatal):`, err);
      }
    }
  } catch (err) {
    console.error(
      `[ws_gateway] SDK prompt error for session ${id}:`,
      err,
    );
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'error',
        id,
        message: String(err),
      }),
    );
  }
}

/**
 * Preserve the receive order of user input for each local session. The input
 * handler performs several asynchronous profile/model lookups before it
 * reaches the engine, so invoking it independently from the WebSocket event
 * callback can reverse two rapid frames even though the socket delivered them
 * in order. A failure in one frame is isolated and never blocks the next.
 */
export function enqueueInputFrame(
  ws: WebSocket,
  msg: Record<string, unknown>,
  slashCommand?: { command: string; arguments: string },
): Promise<void> {
  const id = typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : null;
  if (!id) return handleInputFrame(ws, msg, undefined, slashCommand);

  const identity = socketIdentityGenerations.get(ws) ?? 0;
  const previous = inputFrameTails.get(id) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(() => {
      if ((socketIdentityGenerations.get(ws) ?? 0) !== identity) return;
      return handleInputFrame(ws, msg, undefined, slashCommand);
    });
  inputFrameTails.set(id, current);
  void current.finally(() => {
    if (inputFrameTails.get(id) === current) inputFrameTails.delete(id);
  }).catch(() => undefined);
  return current;
}

function handleClientMessage(ws: WebSocket, raw: import('ws').RawData): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw.toString()) as Record<string, unknown>;
  } catch {
    ws.send(JSON.stringify({ v: 1, type: 'error', message: 'invalid json' }));
    return;
  }

  switch (msg?.type) {
    case 'session.authenticate': {
      const identity = (socketIdentityGenerations.get(ws) ?? 0) + 1;
      socketIdentityGenerations.set(ws, identity); attachmentActors.delete(ws);
      const bearer = typeof msg.bearer === 'string' && msg.bearer.length <= 16384 ? msg.bearer.trim() : '';
      void (async () => {
        const actor = bearer ? await resolveLocalOrCloudBearer(bearer) : null;
        if (ws.readyState !== WebSocket.OPEN || socketIdentityGenerations.get(ws) !== identity) return;
        if (!actor) { ws.send(JSON.stringify({ v: 1, type: 'error', message: 'WebSocket authentication failed.' })); ws.close(1008); return; }
        attachmentActors.set(ws, actor.id);
        ws.send(JSON.stringify({ v: 1, type: 'session.authenticated' }));
        const repo = new AgentSessionsRepository();
        ws.send(JSON.stringify({ v: 1, type: 'sessions.list',
          sessions: repo.listActive().filter(session => canReadWorkspaceSession(session, actor.id)),
          resumable: repo.listResumable().filter(session => canReadWorkspaceSession(session, actor.id)) }));
      })().catch(() => { if (socketIdentityGenerations.get(ws) === identity) ws.close(1008); });
      return;
    }
    case 'session.command': {
      // OPC-M3-4: handle structured slash-command dispatch.
      handleCommandFrame(ws, msg).catch((err) =>
        console.error('[ws_gateway] session.command handler error:', err),
      );
      return;
    }
    case 'session.input': {
      enqueueInputFrame(ws, msg).catch((err) =>
        console.error('[ws_gateway] session.input handler error:', err),
      );
      return;
    }
    case 'session.resize': {
      // PTY resize is irrelevant for SDK-backed sessions — no-op
      return;
    }
    case 'session.subscribe': {
      // No PTY buffer to replay — send empty output to acknowledge
      const id = msg.id as string | undefined;
      if (id) {
        const session = new AgentSessionsRepository().findById(id);
        if (session && !canReadWorkspaceSession(session, attachmentActors.get(ws))) { ws.send(JSON.stringify({v:1,type:'error',id,message:'Session identity is unavailable.'})); return; }
        ws.send(JSON.stringify({ v: 1, type: 'output', id, data: '', replay: true }));
      }
      return;
    }
    default:
      ws.send(JSON.stringify({ v: 1, type: 'error', message: `unknown type: ${String(msg?.type)}` }));
  }
}
