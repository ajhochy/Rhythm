---
tags: [decision, rhythm]
---

# Local runtime restart state follows the active gateway

## Context

An authenticated WebSocket connection refreshes private workspace views and can remount Settings before the local restart completes. Component-local state disappears during that remount. The new Settings instance can also request MCP before the API has initialized its engine SDK.

## Decision

Hold the local restart operation and its result on the active runtime gateway identity. Keep the existing private-view retirement. Wait for the API runtime endpoint to report the new engine ready and its event bridge live. The Settings MCP read shares that pending result, and the Runtime view can show progress while the rest of Settings loads. Keep previous process ownership checks and perform one native restart per action.

## Alternatives and consequences

Keeping the operation in the Settings component loses the result at a reconnect. Treating the early MCP response as expected in the audit would still expose a premature catalog read. A gateway replacement gets separate restart state, while a same-gateway remount sees pending, ready or failure. If the API fails to reach readiness within the bounded wait, the visible failure leaves the existing retry control available. The rendered contract covers the ordered remount and readiness phases. The signed relay tests remain the native behavioral check.
