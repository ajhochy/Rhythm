---
date: 2026-11-02
tags: [decision, rhythm]
---

# Closing an artifact tab consumes its opening link

## Context

A dashboard artifact link remained in the URL after its tab was closed. Reload replayed that link, reopened the tab and persisted it again despite the user's close action. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

When closing the artifact identified by the current dashboard URL, remove that `artifactId` and its `anchor` through `history.replaceState` before persisting the remaining tabs. Preserve other query parameters. A URL referring to another artifact or another route is left alone.

## Alternatives

Clearing saved tab IDs alone cannot prevent replay of the URL. Dropping every query parameter would discard unrelated dashboard state.

## Consequences

`closedArtifactHash` centralizes the URL calculation and is exercised by `apps/web/tests/selection-hash.test.mjs`. Closing a tab does not delete the artifact or alter another owner's preferences. Packaged persistence and reload are still distinct from this unit contract.

The source diff and regression body were inspected while writing this retrospective decision. No UI or packaged qualification was run for it.
