---
date: 2026-11-02
tags: [decision, rhythm]
---

# Preserve the request instance across MCP App promise callbacks

## Context

The MCP App resource, proof and execution handlers re-entered Effect through bare `Effect.runPromise` calls. The HttpApi request carried its engine instance through `InstanceRef`, so those callbacks lost the request context and resource/action requests failed. This records the source change from `412bb3f4933b389f72822a315475ee3c6be5ea88` on 2026-10-28.

## Decision

Create an `EffectBridge` inside each request handler and use its `promise` method for resource reads, tool registry lookup, approval, execution and plugin hooks. Keep session and origin checks on their existing request path.

## Alternatives

Keeping bare `runPromise` retains the context loss. Supplying a default/global engine instance would weaken request ownership. The bridge uses the request's actual services.

## Consequences

The change is confined to the vendored engine's MCP App HTTP handlers. The regression contract is `apps/opencode_fork/packages/opencode/test/server/mcp-app-handler-instance-context.test.ts`; it is not a substitute for the packaged MCP App journey.

This retrospective decision was checked against the original diff. No engine or packaged test was run while writing it, and it makes no installed/release qualification claim.
