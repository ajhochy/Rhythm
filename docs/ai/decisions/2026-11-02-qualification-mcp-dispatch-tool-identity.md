---
date: 2026-11-02
tags: [decision, rhythm]
---

# Apply the session allowlist to the tool inside mcp_dispatch

## Context

Deferred MCP calls arrive under the engine's `mcp_dispatch` wrapper. Judging the wrapper name against a role's MCP allowlist denied legitimate calls and dropped their transcript parts, including research completion evidence. Source commit: `7b75dae9695ad8354960a57709e4be1b382b4b6b` (2026-10-28).

## Decision

Resolve an execute call's tool identity from its input `name` in `guardedToolName`, and use it for both permission handling and streamed-part admission. Bare tools and dispatched builtins are judged by their own names. Discovery operations and parts whose input has not arrived return no guard target; the engine's execute-time allowlist remains responsible for execution admission.

## Alternatives

Allowing the wrapper wholesale would lose the inner-tool restriction. Continuing to reject its name suppresses every deferred MCP server call.

## Consequences

`apps/api_server/src/__tests__/opencode_stream_bridge.test.ts` covers in-scope persistence, discovery/builtin forwarding and out-of-scope refusal. This decision does not broaden a session's allowlist or establish a new approval policy.

The original diff and regression bodies were inspected on 2026-11-02. No live or packaged qualification was run for this documentation task.
