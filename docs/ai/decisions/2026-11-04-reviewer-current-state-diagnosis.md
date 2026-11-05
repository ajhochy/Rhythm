---
date: 2026-11-04
tags: [decision, rhythm]
---

# Compare historical failures with current Reviewer target state

## Context

The signed canonical run qualified the broken profile. It also created an
evaluation for the already-fixed profile, which ended inconclusive and linked
no proposal. The scan already receives the exact current profile revision
and a bounded projection of its instructions beside the historical evidence.

## Decision

Before emitting a refine-config diagnosis, compare the requirement that
failed with the same profile's current instructions. Omit a redundant repair
when the available evidence shows no failure under those instructions.
Leave the independent baseline and publication gates in force.

## Alternatives

Skipping every edited profile would drop unresolved failures. Inferring a
semantic fix from a changed revision alone would bypass the exact evidence.

## Consequences

The owning unit checks that the instruction appears before untrusted context.
Only a signed real-model run can demonstrate that the extra child is omitted.
