---
date: 2026-11-03
tags: [decision, rhythm]
---

# Confirm reviewer worker cleanup before recording completion

## Context

The reviewer finally block removed its worker root unconditionally. That could erase files deliberately retained after uncertain engine closure, including when a coordinator converted a disposal error into an inconclusive result.

## Decision

Capture the exact private root identity at allocation. Memoize one cleanup promise; check canonical path, type, UID, private mode, device and inode, assert lifecycle closure, emit structural evidence, then remove only that owned root. Await cleanup before revision/session completion. Finally observes the same promise, never retries a failed removal, preserves both primary and cleanup errors, and always releases the concurrency gate.

## Alternatives

Unconditional removal defeats runtime custody. Retrying after uncertainty could authorize deletion using a different identity or changed lifecycle evidence. Recording completion first would misrepresent failed cleanup.

## Consequences

Twenty-four sealed whole-module controls yielded 3 pass/21 fail before repair and 24 pass after repair. These are inert controlled tests. The existing ordinary-environment lifecycle opt-out remains explicit; this is not universal process-custody proof. Console output is not a durable-flush guarantee, recursive removal can partially fail, and already-published evaluation rows/proposals are not rolled back. Packaged reviewer verification remains required.
