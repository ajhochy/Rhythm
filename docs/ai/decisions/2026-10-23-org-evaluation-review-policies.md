---
date: 2026-10-23
tags: [decision, rhythm]
---

# Org evaluation: held-out oracle, revise scope, no-op delegation, startup recovery

## Context
The 2026-10-23 qualification work hardened the Org Reviewer pre-review evaluation and added a revise flow. Several reviewer findings needed an explicit policy decision rather than more code.

## Decisions
1. **Held-out oracle.** The value lives only in parent-process memory behind the code-owned `evaluation-heldout` MCP tool. It is injected for validation arms only, on top of the profile's real scope. It is never written to any engine-readable path.
   - Returning it in that tool's response is intended. The task is designed so that only successful permitted execution can produce it.
   - Eligibility requires a parent-signed receipt bound to the call and ordered before the scored answer. A forged worker ledger can only cause a withhold.
2. **Revise is owner-scoped.** NULL-owned (system-global) evaluated proposals cannot be revised for now. The route returns 409 and the UI hides Revise.
3. **No-op expand-delegation is not emitted.** Adding a delegate that is already permitted changes nothing, so it cannot be evaluated or measured. The legacy generator now skips it (test `delegation_generator.test.ts` updated) and appliers reject it. A real expansion, adding a new delegate, is unchanged.
4. **Fail-closed scope.** Scope fields other than `allowedMcpsJson`, and batches that touch real external MCP servers, return explicit inconclusive results. Only the two code-owned evaluation fixture servers are trusted.
5. **Startup recovery** (`server.ts`) runs only in the agent-executing, non-relay process. A failure there is logged; it never blocks startup.
   - Interrupted provider reservations are settled unknown/full-held, and their budget roots close inconclusive.
   - Interrupted generic approval claims are quarantined as reconciliation-required.
   - A read-only count on 2026-10-23 found 0 `approved` proposals in both local databases, so first boot changes no existing rows.

## Alternatives
- Global revision dispatch mode: deferred.
- Treating real MCP servers as trusted when a catalog exists: rejected without a confinement adapter.

## Consequences
- Some improvement kinds can only qualify through the controlled fixtures.
- Startup reclaim assumes one evaluator process per database, which holds for the single-instance desktop.
- Scheduler dispatch keeps its pre-existing unfenced due-task snapshot, now a recorded limitation.
