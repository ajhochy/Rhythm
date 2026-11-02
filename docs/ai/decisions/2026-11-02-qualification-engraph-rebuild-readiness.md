---
date: 2026-11-02
tags: [decision, rhythm]
---

# Publish indexing while Engraph replaces its backend

## Context

Explicit Rebuild stopped the previous backend while persisted status still said `ready`. A status consumer could therefore observe Ready before the rebuilt backend was available. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

Once the requested lifecycle binding has been accepted, persist `indexing` before the rebuild stops and replaces the backend. Existing completion/health handling determines the later ready state.

## Alternatives

Keeping the persisted ready value during the transition misrepresents service availability. Inferring readiness from an indexing request alone cannot prove the replacement backend is healthy.

## Consequences

The change affects lifecycle status, not index contents or allowed roots. `apps/api_server/src/__tests__/engraph_lifecycle_operation_boundaries.test.ts` holds old-backend shutdown open and asserts indexing before replacement and ready after completion.

The original diff and regression body were inspected for this retrospective document. No Engraph process or packaged lifecycle test was run on 2026-11-02 by this documentation task; retry-count expectations and real index behavior require their own evidence.
