---
date: 2026-11-03
tags: [decision, rhythm]
---

# Colony source recovery and isolated embedded build

## Context

The previous external artifact selected Bot Crossing source `a1f113340e643c50325ac1c1e0fc1ed0ed2e066b`, which the upstream remote could not supply. The exact object and branch were recovered from the local Bot Crossing repository without changing that checkout. A verified Git bundle and independent private clone preserve provenance. The packaged qualification had exposed source-warning gaps that a built artifact alone could not safely repair.

## Decision

Carry a truthful local descendant of the recovered commit. Source adapters must distinguish absent optional source roots from invalid or unreadable configured roots and databases. Named scanner failures must preserve healthy siblings and stale previous rows, then clear after recovery. Keep optional decoration failures separate from source-health failures.

Build the shipping embedded artifact from the committed descendant with pinned Node/dependencies and the unchanged shared 10 GiB guard. Disable Vite dotenv loading explicitly. Tests inherit the parent's reviewed private HOME/TMP/XDG and containment preload; synthetic Git fixtures must be self-contained under an empty template. No real harness stores, provider calls or native app discovery are required for these source checks.

## Alternatives

Do not patch emitted JavaScript and present it as source-built. Do not claim a reconstructed upstream revision or substitute a newer branch. Restoring the system Git template or operator environment would hide missing test-fixture inputs and is unnecessary.

## Consequences

The local pin will require an explicitly supplied validated artifact and is not presumed fetchable by remote CI. Source RED/GREEN, full source tests, embedded artifact validation and packaged warning/recovery behavior are separate gates. At this decision checkpoint the scanner controls pass, environment/dotenv controls pass, and the first full suite exposes two synthetic Git fixture failures. No new Colony artifact or packaged pass is claimed. Exact revisions and receipts will be recorded in the run log as each later gate completes.
