---
date: 2026-11-03
repo: rhythm
status: adopted-runtime-pending
tags: [decision, rhythm]
index: "[[Rhythm]]"
---

# Refresh the Mac uplink owner when sending hello

## Context

At signed source `340c172de98da9a196b4db2540abccf3026d176a`, the new real-relay diagnostic failed its initial online poll before outage/recovery assertions. API startup captured `findSolePairedUserId(getDb()) ?? 0` before the fixture's first mobile pairing. The client reused that static value on every hello. The real relay correctly requires the claimed owner to equal its bearer-authenticated owner and, when enabled, the sole matching user/host enrollment. Earlier loopback-stub tests did not enforce the claimed owner.

The source path explains the observed boundary but no actual failed hello payload was inspected. The parent subsequently adopted the reviewed two-file repair and sealed controls on top of 340c; this source checkpoint includes them, with no rebuilt runtime proof (`relay-canonical-adoption-20261103.json`). This is distinct from [remote capability negotiation](2026-11-02-qualification-relay-connect-capability.md) and [fixture-only loopback authority](2026-11-02-qualification-relay-loopback-boundary.md); neither decision is changed or duplicated.

## Decision

Add optional synchronous `userIdProvider` to `RelayUplinkClientOptions`, evaluated for each hello after the existing health await. Bootstrap supplies the existing sole-owner repository finder. Callers without the provider retain their exact static `userId`. A provider exception closes the initialization attempt through existing handling without stale fallback; zero or invalid claims remain subject to unchanged real-server refusal. Historical/revoked ownership ambiguity remains fail-closed.

No server authentication, enrollment, pairing replication, URL allowlist, credential custody, timers or restart policy changes. No test-only post-pair restart or relaxed hello validation is introduced.

## Alternatives considered

Restarting the fixture after pairing would hide the product's first-pair failure. Ignoring hello ownership or weakening enrollment would remove an authority check. Replacing the repository finder with the first available row would turn ambiguous owners into arbitrary authority. Those alternatives are rejected.

## Consequences

The interface's recorded GitNexus impact is HIGH: 47 affected symbols, 13 direct dependents and zero indexed processes; risk was disclosed before preparation. The optional property preserves static source compatibility but does not replace validation.

The same 13 actual-source sealed controls ran in separate private copied-source roots: RED six intended assertion failures/seven controls; GREEN 13 passes/zero skips. Inputs stayed stable and checkout source stayed unchanged (`relay-first-pair-staged-t5rpjbct/summary.json`, manifest `c3ba12e534c86b671b9eed21f957455e118735fa46158bb14a2c8c0e74842893`). Inert sockets/storage and an already-authenticated server-owner seam establish owner refresh and retained refusals; they do not establish HTTP bearer validation, live SQLite or online replication.

After exact adoption, the actual-checkout sealed test passed 13/13 (`relay-first-pair-green-2t19fbbj/receipt.json`), and the four existing relay suites passed 53/53 with `--no-file-parallelism` (`relay-contracts-verify-_iuevxab/receipt.json`). API typecheck exited 0 (`api-tsc-latest.json`, log `api-tsc-amxarh0t/check.log`), and the expanded API sealed aggregate passed 217/217 (`api-sealed-verify-vzu3glyv/receipt.json`). These bind 340c plus adopted worktree input hashes, not a newly committed or signed product revision.

Committed-source signing and the unchanged real-relay diagnostic through online HTTP success, bounded authenticated `mac_offline` refusal and same-device recovery remain required. Those runtime coverage clauses stay open. No additional model spend is needed.
