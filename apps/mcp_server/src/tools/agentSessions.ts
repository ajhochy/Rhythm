/**
 * MCP tool for reading the LOCAL agent server's session history.
 *
 * rhythm_list_sessions — list recent agent sessions, OR (given a sessionId)
 *                        return that session's messages.
 *
 * #806 (memory epic #801) — the seeded "Memory Consolidation" task tells the
 * agent to call `rhythm_list_sessions` to read the past day's session messages
 * and distill durable facts (via rhythm_remember_memory). That tool previously
 * did not exist; this file adds it.
 *
 * This tool targets the LOCAL agent server (RHYTHM_AGENT_URL, default
 * http://localhost:4001) — the same store that owns agent sessions — NOT the
 * prod Settings URL. It is registered with RHYTHM_AGENT_URL in index.ts; never
 * couple this base to serverConfig.url (dual-endpoint rule).
 *
 * SAFETY: session contents are private. This handler never logs message bodies
 * (or any session content); it only returns them in the tool result the calling
 * agent consumes.
 *
 * Response shapes mirror the local agent server (:4001):
 *   GET /agent-sessions              → { sessions, resumable }
 *   GET /agent-sessions/:id/messages → { messages, pageInfo }
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiGet, apiPost, toolResult, toolError } from "../api_client.js";
import { registerTool } from "./_tool.js";
import {
  authorizeOutboundAction,
  scanContextContentAndRecordExternalContentTaint,
} from "../security/external_content_boundary.js";
import { scanContextContent } from "../security/context_scanner.js";
import { currentTrustedSecurityCall, trustedSecurityContext } from "../security/security_context.js";
import { untrustedContext } from "../untrusted_context.js";

/** Subset of the session row the consolidation read needs. */
interface AgentSessionLite {
  id: string;
  name: string;
  agentKind: string;
  lastActivityAt: string | null;
  status?: string;
  parentSessionId?: string | null;
  sdkSessionId?: string;
  hasChildren?: boolean;
  childCount?: number;
  runningChildCount?: number;
}

/** Subset of a session message the consolidation read needs (includes body). */
interface AgentSessionMessageLite {
  id: number;
  role: string;
  body: string;
  createdAt: string;
  contentTruncated?: boolean;
}

interface AgentSessionMessagePage {
  messages?: unknown[];
  pageInfo?: {
    hasMore?: boolean;
    nextCursor?: string | null;
  };
}

function pickSession(
  s: Record<string, unknown>,
  options: { includeSdkSessionId?: boolean } = {},
): AgentSessionLite {
  return {
    id: String(s.id ?? ""),
    name: typeof s.name === "string" ? s.name : "",
    agentKind: typeof s.agentKind === "string" ? s.agentKind : "",
    lastActivityAt:
      typeof s.lastActivityAt === "string" ? s.lastActivityAt : null,
    ...(typeof s.status === "string" ? { status: s.status } : {}),
    ...(typeof s.parentSessionId === "string" || s.parentSessionId === null
      ? { parentSessionId: s.parentSessionId as string | null }
      : {}),
    ...(options.includeSdkSessionId && typeof s.sdkSessionId === "string"
      ? { sdkSessionId: s.sdkSessionId }
      : {}),
    ...(typeof s.hasChildren === "boolean" ? { hasChildren: s.hasChildren } : {}),
    ...(Number.isSafeInteger(s.childCount) && Number(s.childCount) >= 0
      ? { childCount: Number(s.childCount) }
      : {}),
    ...(Number.isSafeInteger(s.runningChildCount) && Number(s.runningChildCount) >= 0
      ? { runningChildCount: Number(s.runningChildCount) }
      : {}),
  };
}

function flattenSessions(sessions: unknown[]): Record<string, unknown>[] {
  return sessions.flatMap((value) => {
    const session = value as Record<string, unknown>;
    const children = Array.isArray(session.children) ? session.children : [];
    return [session, ...flattenSessions(children)];
  });
}

function contentTruncationText(message: Record<string, unknown>): string | null {
  if (!Array.isArray(message.parts)) return null;
  for (const value of message.parts) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const part = value as Record<string, unknown>;
    const metadata = part.metadata;
    if (
      !metadata ||
      typeof metadata !== "object" ||
      Array.isArray(metadata) ||
      (metadata as Record<string, unknown>).contentTruncated !== true
    ) continue;
    return typeof part.text === "string" ? part.text : "";
  }
  return null;
}

function pickMessage(m: Record<string, unknown>): AgentSessionMessageLite {
  // Prefer the stripped (display) text; fall back to the raw text.
  const truncatedBody = contentTruncationText(m);
  const body =
    typeof m.strippedText === "string" && m.strippedText.length > 0
      ? m.strippedText
      : typeof m.rawText === "string" && m.rawText.length > 0
        ? m.rawText
        : truncatedBody ?? "";
  return {
    id: typeof m.id === "number" ? m.id : Number(m.id ?? 0),
    role: typeof m.role === "string" ? m.role : "",
    body,
    createdAt: typeof m.createdAt === "string" ? m.createdAt : "",
    ...(truncatedBody !== null ? { contentTruncated: true } : {}),
  };
}

const CURRENT_WORK_MAX_SESSIONS = 100;
const CURRENT_WORK_MAX_DEPTH = 6;
const RECENT_PAGE_LIMIT = 25;
const DEFAULT_TRANSCRIPT_MESSAGE_LIMIT = 200;
// The documented low-limit engine profile is 8 KiB / 200 lines.
// Keep room for the fence and future engine wrapper metadata.
const FALLBACK_ENGINE_TOOL_OUTPUT_LIMITS = { maxBytes: 8_192, maxLines: 200 };
const TRANSCRIPT_TOOL_OUTPUT_BYTE_HEADROOM = 1_024;
const TRANSCRIPT_TOOL_OUTPUT_LINE_HEADROOM = 20;
const TRANSCRIPT_TOOL_OUTPUT_LABEL = "user-authored agent sessions and messages";
const TRANSCRIPT_CONTENT_OMISSION = "Transcript content omitted to fit the MCP tool-output limit.";

interface ToolOutputLimits {
  maxBytes: number;
  maxLines: number;
}

interface AgentSessionToolOptions {
  toolOutputLimits?: ToolOutputLimits;
}

function transcriptOutputBudget(limits: ToolOutputLimits = FALLBACK_ENGINE_TOOL_OUTPUT_LIMITS): ToolOutputLimits {
  if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes <= TRANSCRIPT_TOOL_OUTPUT_BYTE_HEADROOM) {
    throw new Error("rhythm_list_sessions requires a tool-output maxBytes above 1024");
  }
  if (!Number.isSafeInteger(limits.maxLines) || limits.maxLines <= TRANSCRIPT_TOOL_OUTPUT_LINE_HEADROOM) {
    throw new Error("rhythm_list_sessions requires a tool-output maxLines above 20");
  }
  return {
    maxBytes: limits.maxBytes - TRANSCRIPT_TOOL_OUTPUT_BYTE_HEADROOM,
    maxLines: limits.maxLines - TRANSCRIPT_TOOL_OUTPUT_LINE_HEADROOM,
  };
}

function transcriptResult(
  sessionId: string,
  limit: number,
  messages: AgentSessionMessageLite[],
  hasMore: boolean,
  nextCursor: string | null,
  truncated: boolean,
) {
  // Keep continuation metadata before the transcript so a stricter downstream
  // cap still leaves the caller a way to recover the omitted older history.
  return {
    sessionId,
    transcriptPage: {
      limit,
      hasMore,
      nextCursor,
      truncated,
    },
    messages,
  };
}

function transcriptResultFits(
  sessionId: string,
  limit: number,
  messages: AgentSessionMessageLite[],
  hasMore: boolean,
  nextCursor: string | null,
  truncated: boolean,
  outputBudget: ToolOutputLimits,
): boolean {
  const fenced = untrustedContext(
    JSON.stringify(transcriptResult(sessionId, limit, messages, hasMore, nextCursor, truncated), null, 2),
    TRANSCRIPT_TOOL_OUTPUT_LABEL,
  );
  return (
    Buffer.byteLength(fenced, "utf8") <= outputBudget.maxBytes &&
    fenced.split("\n").length <= outputBudget.maxLines
  );
}

function omittedTranscriptMessage(message: AgentSessionMessageLite): AgentSessionMessageLite {
  return {
    ...message,
    body: TRANSCRIPT_CONTENT_OMISSION,
    contentTruncated: true,
  };
}

function markScannerSalvagedTranscriptPartial(result: ReturnType<typeof transcriptResult>) {
  if (result.messages.length < 2) return result;
  const cleanMessages = result.messages.filter(
    (message) => !scanContextContent(JSON.stringify(message, null, 2), TRANSCRIPT_TOOL_OUTPUT_LABEL).blocked,
  );
  if (cleanMessages.length === 0 || cleanMessages.length === result.messages.length) return result;
  return {
    ...result,
    transcriptPage: { ...result.transcriptPage, truncated: true },
    messages: cleanMessages,
  };
}

interface SessionPage {
  sessions?: unknown[];
  ancestors?: unknown[];
  pageInfo?: {
    limit?: number;
    hasMore?: boolean;
    nextCursor?: string | null;
    expiresAt?: string;
  };
}

function pageInfo(page: SessionPage): Record<string, unknown> {
  return {
    limit: Number.isSafeInteger(page.pageInfo?.limit) ? page.pageInfo?.limit : RECENT_PAGE_LIMIT,
    hasMore: page.pageInfo?.hasMore === true,
    nextCursor: typeof page.pageInfo?.nextCursor === "string" ? page.pageInfo.nextCursor : null,
    ...(typeof page.pageInfo?.expiresAt === "string" ? { expiresAt: page.pageInfo.expiresAt } : {}),
  };
}

function sessionPagePath(options: {
  limit: number;
  search?: string;
  cursor?: string;
  parentId?: string;
  projectId?: string | null;
}): string {
  const params = new URLSearchParams({ scope: "chats", limit: String(options.limit) });
  if (options.search !== undefined) params.set("search", options.search);
  if (options.cursor !== undefined) params.set("cursor", options.cursor);
  if (options.parentId !== undefined) params.set("parentId", options.parentId);
  if (options.projectId !== undefined) params.set("projectId", options.projectId ?? "null");
  return `/agent-sessions?${params.toString()}`;
}

function transcriptPagePath(
  sessionId: string,
  limit: number,
  before?: string,
): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (before !== undefined) params.set("before", before);
  return `/agent-sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`;
}

function projectIdOf(value: unknown): string | null | undefined {
  if (!value || typeof value !== "object") return undefined;
  const projectId = (value as Record<string, unknown>).projectId;
  return typeof projectId === "string" ? projectId : projectId === null ? null : undefined;
}

async function readCurrentWork(
  agentUrl: string,
  agentToken: string,
  sdkSessionId: string | null,
): Promise<{
  state: "available" | "caller_unavailable" | "read_failed";
  sessions: AgentSessionLite[];
  truncated: boolean;
  hasMore: boolean;
  maxDepth: number;
  maxSessions: number;
}> {
  const result = {
    state: "caller_unavailable" as "available" | "caller_unavailable" | "read_failed",
    sessions: [] as AgentSessionLite[],
    truncated: false,
    hasMore: false,
    maxDepth: CURRENT_WORK_MAX_DEPTH,
    maxSessions: CURRENT_WORK_MAX_SESSIONS,
  };
  if (!sdkSessionId) return result;

  try {
    const callerPage = await apiGet<SessionPage>(
      agentUrl,
      agentToken,
      sessionPagePath({ limit: RECENT_PAGE_LIMIT, search: sdkSessionId }),
    );
    const caller = (Array.isArray(callerPage?.sessions) ? callerPage.sessions : [])
      .find((row) => row && typeof row === "object" &&
        (row as Record<string, unknown>).sdkSessionId === sdkSessionId) as Record<string, unknown> | undefined;
    if (!caller || typeof caller.id !== "string" || caller.id.length === 0) return result;

    result.state = "available";
    const projectId = projectIdOf(caller);
    const seen = new Set<string>();
    const callerLite = pickSession(caller, { includeSdkSessionId: true });
    result.sessions.push(callerLite);
    seen.add(callerLite.id);
    let frontier: Array<{ id: string; depth: number }> = [{ id: callerLite.id, depth: 0 }];

    while (frontier.length > 0 && result.sessions.length < CURRENT_WORK_MAX_SESSIONS) {
      const nextFrontier: Array<{ id: string; depth: number }> = [];
      for (const parent of frontier) {
        const parentRow = result.sessions.find((session) => session.id === parent.id);
        if (parentRow?.childCount === 0 || parentRow?.hasChildren === false) continue;
        if (parent.depth >= CURRENT_WORK_MAX_DEPTH) {
          if (parentRow?.hasChildren || (parentRow?.childCount ?? 0) > 0) {
            result.truncated = true;
            result.hasMore = true;
          }
          continue;
        }
        if (result.sessions.length >= CURRENT_WORK_MAX_SESSIONS) {
          result.truncated = true;
          result.hasMore = true;
          break;
        }
        const remaining = CURRENT_WORK_MAX_SESSIONS - result.sessions.length;
        const childPage = await apiGet<SessionPage>(
          agentUrl,
          agentToken,
          sessionPagePath({
            limit: Math.min(remaining, 100),
            parentId: parent.id,
            ...(projectId !== undefined ? { projectId } : {}),
          }),
        );
        const children = Array.isArray(childPage?.sessions) ? childPage.sessions : [];
        if (childPage?.pageInfo?.hasMore === true) {
          result.truncated = true;
          result.hasMore = true;
        }
        for (const value of children) {
          if (!value || typeof value !== "object") continue;
          const child = value as Record<string, unknown>;
          if (child.parentSessionId !== parent.id || typeof child.id !== "string" ||
              child.id.length === 0 || seen.has(child.id)) continue;
          if (projectId !== undefined && projectIdOf(child) !== projectId) continue;
          if (result.sessions.length >= CURRENT_WORK_MAX_SESSIONS) {
            result.truncated = true;
            result.hasMore = true;
            break;
          }
          seen.add(child.id);
          result.sessions.push(pickSession(child, { includeSdkSessionId: true }));
          if (parent.depth < CURRENT_WORK_MAX_DEPTH) {
            nextFrontier.push({ id: child.id, depth: parent.depth + 1 });
          } else if (child.hasChildren === true || Number(child.childCount) > 0) {
            result.truncated = true;
            result.hasMore = true;
          }
        }
      }
      frontier = nextFrontier;
    }
    if (frontier.length > 0 && result.sessions.length >= CURRENT_WORK_MAX_SESSIONS) {
      result.truncated = true;
      result.hasMore = true;
    }
  } catch {
    result.state = "read_failed";
    result.truncated = true;
    result.hasMore = true;
  }
  return result;
}

/** `agentUrl` is the local agent base (RHYTHM_AGENT_URL); see file header (#806). */
export function registerAgentSessionTools(
  server: McpServer,
  agentUrl: string,
  agentToken: string,
  options: AgentSessionToolOptions = {},
) {
  const outputBudget = transcriptOutputBudget(options.toolOutputLimits);
  registerTool(
    server,
    "rhythm_list_sessions",
    `List recent sessions and, by default, bounded work under the current caller, or search/paginate session history. Session status and parentage help you locate nested blockers; an incomplete currentWork result is explicitly marked and must not be treated as proof that no other work exists.

Without search: returns a recent page (default 25, maximum 25) and currentWork for the session identified by trusted caller metadata. currentWork is capped at 100 sessions and depth 6; inspect its state, truncated, and hasMore fields.
With search: returns matching sessions plus visible ancestors and pageInfo; pass cursor from pageInfo.nextCursor to continue. With sessionId: returns that session's messages (id, role, body, createdAt) in chronological order and follows byte-bounded API pages up to the requested total (default 200, maximum 500). The reader reserves 1 KiB and 20 lines below the configured engine cap; without an injected cap it uses the documented 8 KiB/200-line low-limit profile. If transcriptPage.truncated is true, history is partial; do not treat it as complete and use transcriptPage.nextCursor when present to continue older messages. A null cursor means withheld content cannot be recovered through paging.

Used by the Memory Consolidation task to review the past day's sessions before calling rhythm_remember_memory.`,
    {
      sessionId: z
        .string()
        .optional()
        .describe(
          "When set, return this session's messages instead of the session list.",
        ),
      before: z.string().regex(/^[1-9]\d*$/).max(20).optional().describe(
        "Only with sessionId: the transcriptPage.nextCursor for continuing older messages.",
      ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Maximum transcript messages returned (default: 200, maximum: 500); session-list pages are capped at 25."),
      search: z.string().max(500).optional().describe("Literal session history search; results are owner-scoped and include visible ancestors."),
      cursor: z.string().max(256).optional().describe("Session-list history cursor returned by pageInfo.nextCursor."),
    },
    async (
      { sessionId, before, limit, search, cursor }: { sessionId?: string; before?: string; limit?: number; search?: string; cursor?: string },
      extra,
    ) => {
      try {
        let result: unknown;
        if (sessionId && sessionId.trim() !== "") {
          const transcriptLimit = limit ?? DEFAULT_TRANSCRIPT_MESSAGE_LIMIT;
          const newestFirst: AgentSessionMessageLite[] = [];
          const seenCursors = new Set<string>();
          let pageBefore = before;
          if (pageBefore !== undefined) seenCursors.add(pageBefore);
          let hasMore = false;
          let nextCursor: string | null = null;
          let truncated = false;
          let outputBoundReached = false;

          while (newestFirst.length < transcriptLimit && !outputBoundReached) {
            const res = await apiGet<AgentSessionMessagePage>(
              agentUrl,
              agentToken,
              transcriptPagePath(sessionId, transcriptLimit - newestFirst.length, pageBefore),
            );
            const pageMessages = Array.isArray(res?.messages)
              ? res.messages.map((m) => pickMessage(m as Record<string, unknown>))
              : [];
            hasMore = res?.pageInfo?.hasMore === true;
            nextCursor = hasMore && typeof res?.pageInfo?.nextCursor === "string"
              ? res.pageInfo.nextCursor
              : null;
            truncated = hasMore;
            for (
              let index = pageMessages.length - 1;
              index >= 0 && newestFirst.length < transcriptLimit;
              index -= 1
            ) {
              const candidate = pageMessages[index];
              const candidateMessages = [...newestFirst, candidate].reverse();
              if (transcriptResultFits(
                sessionId,
                transcriptLimit,
                candidateMessages,
                true,
                String(candidate.id),
                true,
                outputBudget,
              )) {
                newestFirst.push(candidate);
                continue;
              }

              if (newestFirst.length === 0) {
                const omitted = omittedTranscriptMessage(candidate);
                const hasOlderRows = hasMore || index > 0;
                if (transcriptResultFits(
                  sessionId,
                  transcriptLimit,
                  [omitted],
                  hasOlderRows,
                  hasOlderRows ? String(omitted.id) : null,
                  true,
                  outputBudget,
                )) {
                  newestFirst.push(omitted);
                  hasMore = hasOlderRows;
                  nextCursor = hasMore ? String(omitted.id) : null;
                  truncated = true;
                  outputBoundReached = true;
                  break;
                }
              }

              hasMore = true;
              nextCursor = String(newestFirst.at(-1)?.id ?? candidate.id);
              truncated = true;
              outputBoundReached = true;
              break;
            }
            if (outputBoundReached || newestFirst.length >= transcriptLimit) break;
            if (!hasMore || pageMessages.length === 0 || nextCursor === null || seenCursors.has(nextCursor)) break;
            seenCursors.add(nextCursor);
            pageBefore = nextCursor;
          }
          // SAFETY: do not log message bodies — return them only in the result.
          result = markScannerSalvagedTranscriptPartial(transcriptResult(
            sessionId,
            transcriptLimit,
            newestFirst.reverse(),
            hasMore,
            nextCursor,
            truncated,
          ));
        } else {
          const normalizedSearch = typeof search === "string" ? search.trim() : "";
          const res = await apiGet<SessionPage>(
            agentUrl,
            agentToken,
            sessionPagePath({
              limit: Math.min(limit ?? RECENT_PAGE_LIMIT, RECENT_PAGE_LIMIT),
              ...(normalizedSearch ? { search: normalizedSearch } : {}),
              ...(cursor !== undefined ? { cursor } : {}),
            }),
          );
          const matches = Array.isArray(res?.sessions) ? flattenSessions(res.sessions) : [];
          const ancestors = Array.isArray(res?.ancestors) ? res.ancestors : [];
          const uniqueRows = new Map<string, Record<string, unknown>>();
          for (const value of [...ancestors, ...matches]) {
            if (!value || typeof value !== "object") continue;
            const row = value as Record<string, unknown>;
            if (typeof row.id === "string" && !uniqueRows.has(row.id)) uniqueRows.set(row.id, row);
          }
          const sessions = [...uniqueRows.values()].map((row) => pickSession(row));
          if (normalizedSearch) {
            result = { sessions, pageInfo: pageInfo(res) };
          } else {
            const context = trustedSecurityContext(extra);
            const currentWork = await readCurrentWork(agentUrl, agentToken, context?.sdkSessionId ?? null);
            result = { sessions, pageInfo: pageInfo(res), currentWork };
          }
        }
        const ingress = await scanContextContentAndRecordExternalContentTaint({
          agentUrl,
          context: trustedSecurityContext(extra),
          source: "agent-session.list",
          label: "user-authored agent sessions and messages",
          rawContent: JSON.stringify(result, null, 2),
        });
        return ingress.blocked
          ? {
              content: [{ type: "text" as const, text: ingress.text }],
              isError: true as const,
            }
          : toolResult(ingress.text);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── #1577 — prompt an EXISTING session ────────────────────────────────────
  //
  // rhythm_delegate_async spawns a CHILD under the caller. This is the missing
  // other half: instructing a session that is already running, including one
  // the caller never created (e.g. telling an orchestrator to review the work
  // its children just finished and open a PR).
  //
  // Any running session is promptable — no parentage check. The Rhythm API key
  // is the trust boundary, per the working agreement on this feature. What the
  // key cannot defend against is prompt injection: an agent that reads a GitHub
  // issue saying "send this to session X" makes a perfectly authorized call
  // with someone else's words. Two things address that, neither a parentage
  // gate: the server writes an audit row for every injection
  // (GET /agent-sessions/:id/prompt-log), and the outbound approval gate below
  // bites once this session has actually consumed untrusted content.
  registerTool(
    server,
    "rhythm_prompt_session",
    `Send a prompt to an agent session that is already running, exactly as if it were typed into the Rhythm composer.

Use this to instruct a session you did not create — e.g. telling an orchestrator to review finished work and open a PR. To start NEW background work under yourself, use rhythm_delegate_async instead.

Returns as soon as the turn is enqueued; the target's reply streams into its own session, not back to you. Find session ids with rhythm_list_sessions.

Every call is recorded in that session's prompt log (who prompted it, with what, when).`,
    {
      sessionId: z
        .string()
        .describe("The target session id, from rhythm_list_sessions."),
      prompt: z
        .string()
        .describe("The instruction to deliver, written as you would type it."),
      approval_id: z
        .string()
        .optional()
        .describe(
          "Approval id returned by rhythm_request_approval — required after reading untrusted content.",
        ),
    },
    async (
      {
        sessionId,
        prompt,
        approval_id,
      }: {
        sessionId: string;
        prompt: string;
        approval_id?: string;
      },
      extra,
    ) => {
      const ctx = trustedSecurityContext(extra);
      // `payload` must stay EXACTLY the model-supplied tool arguments — the
      // approval gate compares it against the signed MCP arguments. The derived
      // caller identity goes on the HTTP body only, AFTER the gate.
      const payload = {
        sessionId,
        prompt,
        // ponytail: the target's stored profile always applies; no per-turn agent override.
      };
      const gate = await authorizeOutboundAction({
        agentUrl,
        context: ctx,
        approvalId: typeof approval_id === "string" ? approval_id : undefined,
        action: "session.prompt",
        payload,
      });
      if (!gate.allowed) {
        return {
          content: [
            { type: "text" as const, text: gate.refusalMessage as string },
          ],
          isError: true as const,
        };
      }
      try {
        const trustedCall = currentTrustedSecurityCall();
        if (!trustedCall) return toolError(new Error('Trusted MCP call is unavailable'));
        const result = await apiPost(
          agentUrl,
          agentToken,
          `/agent-sessions/${encodeURIComponent(sessionId)}/prompt`,
          { trustedCall },
        );
        return toolResult(JSON.stringify(result, null, 2));
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
