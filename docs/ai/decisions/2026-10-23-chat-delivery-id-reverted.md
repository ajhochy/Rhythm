---
date: 2026-10-23
tags: [decision, rhythm]
---

# Exact-once chat delivery deferred; only canonical seq ordering ships

## Context
The 2026-10-23 coverage audit found that web/Electron sends carry no delivery identity, so an ambiguous reconnect can duplicate or drop a prompt, and that the web transcript ordered rows by createdAt/lexical id instead of the durable seq.

Three implementation rounds of a delivery-id design each failed independent review on the daily chat path:
- Round 1 used the browser id as the engine message id. Opencode compares message ids lexically (`prompt.ts` loop exit and pinned-turn filter), so `msg_web_*` could make a resumed turn loop forever and hide earlier user turns from later ones.
- Round 2 minted server ids and kept durable receipts. Review still found ordering races: HTTP and native routes bypass the gateway queue and mint ids in the fork. It also found acknowledgement timing, outbox and composer gaps.

## Decision
Revert the delivery-id feature to HEAD behavior. Ship only a transitive ordering fix in `apps/web/src/gateway/transcript-reducer.ts`:
- durable seq first, live rows after;
- one total order tuple;
- seq preserved when a live update replaces a REST row.

Regression tests are in `apps/web/tests/transcript-seq-order.test.mjs` (RED 3/3 on HEAD, GREEN 3/3).

## Alternatives
- Keep iterating the gateway design. Rejected: it needs one per-session ordering authority inside the fork. That is too much risk for the path 10–15 daily users depend on, inside a testing branch.
- Fork-level ordering authority plus durable idempotency. This is the real fix, but it is its own project.

## Consequences
`chat-outbound-exact-once` stays a product limitation (P0 in the 2026-10-23 ledger). An ambiguous reconnect can still duplicate or drop a send, as on HEAD. The wave-1 and wave-2 delivery designs are preserved at `refs/wip/2026-10-23-wave1` and `refs/wip/2026-10-23-wave2` for reference.
