---
date: 2026-10-26
tags: [decision, rhythm]
---

# Engine session title runs after the first answer, before idle

## Context

The fork forked title generation concurrently with the first answer, and both go through the Rhythm provider guard. That guard keeps one current frame per session, and installing a new frame marks the older ones replaced. It also binds frames to the runner generation, which is dropped at idle.

The answer's frame replaced the title's pending frame, or idle dropped the generation. Either way the title was held `proof_unavailable` and the forked fiber swallowed the error, which produced intermittent placeholder titles.

## Decision

`runLoop` records the step-1 title input and runs the title after the answer completes and before the runner idles, bounded at 20 s (`a112b78aa0`).

## Alternatives

- **Keep the title concurrent and exempt it from the guard:** rejected; the guard is a Dayflow privacy boundary.
- **Join the forked fiber before idle:** this still overlaps the answer's frame.

## Consequences

- The first turn reports idle ~1–3 s later, while the title is generated.
- A title slower than 20 s may still be held, as before.
- Covered by `rhythm-provider-guard-native.test.ts` "a title admitted after a fast answer finishes".
