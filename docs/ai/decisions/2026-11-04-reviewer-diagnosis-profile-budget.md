---
tags: [decision, rhythm]
---

# Give Reviewer diagnosis batches their own profile budget

## Context

The bounded review overview admits the session index first and then fits
configuration and catalog data into the remaining bytes. A selected session
could therefore reach diagnosis with its profile summary silently absent.
The synthetic regression reproduced this with the selected session present
and the target summary absent from the overview and its diagnosis batch.

## Decision

Resolve summaries for profiles already selected through owner-readable
sessions, using the existing summary builder. Retain each profile's exact
target revision if its summary must be omitted under the existing 23,000-byte
batch limit.

## Alternatives

Increasing the overview limit would still allow the shared index and
catalog to crowd out a diagnosis profile. A second model request to fetch
the same profile would require extra budget and another successful tool turn.

## Consequences

The overview and the batch keep their existing limits. A batch can use its
own budget to represent the selected profile. The targeted regression
failed at the missing summary on original source and all 76 owning tests
passed with the change. The signed 4d2967fe41 owner snapshot passed its
history and profile preservation assertions. Both raw capture and loan
fixture were scrubbed after 98 unchanged daily observations.

[Failing control](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/final-reviewer-batch-red-ga2k85dx/receipt.json) · [Passing control](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/final-reviewer-batch-green-fyet7dp7/receipt.json)
