---
date: 2026-10-26
tags: [decision, rhythm, org-reviewer]
---

# Org evaluation composition: server-derived portions plus one bounded correction

## Context

Paid revise runs kept failing on composer contract slips:
- copied evidence ids;
- fragments that two variants share;
- a retained fragment absent from the composed value.

These are model copying errors, not unsafe changes.

## Decision

- Composition evidence and whole-value relations are derived from the stored source and composed change (`8c792d670a`, `c6fbe5c95c`).
- Retained partial claims stay exact.
- If `compositionWithEvidence` still rejects, the composer gets one retry whose prompt names the exact rule broken. A second rejection fails the child as before.

## Alternatives

- **Loosen the retained-fragment check:** this would weaken the integrity of kept-portion claims.
- **Fail immediately:** too brittle for real models.

## Consequences

- At most one extra composition model call, within the whole-run token cap.
- Repository re-verification is unchanged.
