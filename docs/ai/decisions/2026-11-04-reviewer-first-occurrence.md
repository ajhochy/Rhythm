---
tags: [decision, rhythm]
---

# Persist the first occurrence of a newly seeded Reviewer schedule

## Context

The canonical qualification reached the fresh enabled weekly Reviewer row, but next_run_at was NULL. The due-work repository deliberately excludes NULL, so the seed could not run on its advertised weekly cadence.

## Decision

Compute the first occurrence with the same schedule function used by the scheduler and persist it with creation. If the fixed schedule cannot compute an occurrence, report seed failure. Preserve existing schedule rows, their customizations, and deletion tombstones.

## Alternatives

Removing the qualification assertion would leave the fresh seed unscheduled. Backfilling existing rows would change existing task behavior and requires a separate ownership policy.

## Consequences

New seeds become due at the configured Monday 08:30 Pacific occurrence. Existing null-dated rows receive no automatic migration. The owning regression covers the persisted date and repository due admission. Sandbox build and live proof are tracked in the run log.
