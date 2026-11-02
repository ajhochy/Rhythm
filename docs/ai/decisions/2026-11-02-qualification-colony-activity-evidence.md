---
date: 2026-11-02
tags: [decision, rhythm]
---

# Use one Colony activity-evidence rule across the rail and inspector

## Context

Some supported adapters provide a boolean `running` value without the optional activity string. The rail treated these rows as unknown while the inspector, filters and scene could show active or quiet state. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

Use `colonyActivityKnown` wherever the rail and inspector decide whether activity evidence is known: `running` must be boolean, activity must not explicitly be `unknown`, and the row must not be stale. Keep existing status precedence for errors, running, unread and historical activity.

## Alternatives

Requiring an activity string excludes valid adapter evidence. Treating a missing running value as false would manufacture a quiet state.

## Consequences

`apps/web/tests/colony-activity-known.test.mjs` covers labels, filtering, stale/absent evidence and inspector wiring. This normalizes presentation; it does not change source-store access, freshness acquisition or permission to launch owner applications.

This retrospective decision is based on the historical source and test diff. No external harness store, native application or packaged Colony session was accessed or launched for it.
