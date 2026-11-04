---
date: 2026-11-03
repo: rhythm
status: runtime-diagnostic-passed
tags: [decision, rhythm]
index: "[[Rhythm]]"
---

# Correlate relay replay observations without transforming rows

## Context

At signed revision `5376026144eabb28cf77fdbf3d4b3dec38e72f4f`, the three-case relay diagnostic passed the real-offline and grant cases. The uplink case reached its post-restart replay assertion, then failed at `packaged-w5-relay-uplink-hop.spec.ts:213` because the observed sequence array was not ordered. The closed/drained window did not establish disorder inside one actual drain.

The helper started its replay slice before the Mac received `resync`. Live rows already in flight could enter that slice before the separately ordered replay. The controlled baseline reproduced raw `[8,9,6,8,9]` where the correlated replay was `[6,8,9]`. This is an observation-correlation repair, not proof of a product outbox-order defect.

GitNexus reported LOW impact for `handleResync` (five affected symbols, one direct caller), protocol resync types (eight/two) and helper `resync` (zero indexed callers; four known packaged calls). `drainOutbox` was inspected unchanged (seven/two). New types and control helpers were unindexed/UNKNOWN.

## Decision

Add an optional bounded request ID. A valid correlated resync receives a matching start fence before cursor reset/drain and the same ID on completion. Reject malformed or oversized IDs and invalid correlated cursors before changing state.

The helper requires matching start/completion/cursor and returns only the raw frames between those fences while retaining every original frame. It rejects missing, duplicate, interleaved or mismatched fences, disordered/duplicate rows and inconsistent completion cursors. It does not sort, deduplicate, sleep or weaken the existing sequence, transcript and dedup assertions.

Ordinary no-ID wire output and production callers remain unchanged. HTTP upgrade bearer verification, authenticated hello owner equality and enrollment checks are unchanged. A correlation ID is not authorization.

## Alternatives considered

- Sorting or deduplicating observations would hide the behavior under test.
- Waiting an arbitrary duration would leave the observation race nondeterministic.
- Changing drain ordering without evidence of an individual-drain defect would broaden the repair unnecessarily.
- Requiring IDs on all callers would break the existing protocol; the extension is optional.

## Consequences and evidence

The actual client/protocol/helper controls changed from **3 pass / 23 intended failures** to **26 pass / 0 failures** using identical test bytes. No-ID wire compatibility, stale-socket and admission controls passed on the baseline. The candidate controls preserve raw frames and exercise the fence and cursor refusals. Exact commands, stable hashes and closed child/group receipts are retained at:

- `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/relay-fence-red-l63flj0d/receipt.json`
- `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/relay-fence-green-209xew6o/receipt.json`

The sealed server control uses the actual post-upgrade admission boundary with an injected authenticated owner. It does not independently prove HTTP bearer verification, TLS, real sockets or full gateway authentication. The historical case summary is `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/relay-5376-case-summary.json`; original evidence custody is preserved separately.

This checkpoint includes the adopted optional protocol extension and helper. The [run record](../runs/2026-11-03-provider-relay-qualification-repair.md) records integrated source checks. After a matching-source coexistence smoke, the signed9ed3 client and current helper passed all three unchanged relay diagnostic bodies: real-offline recovery, restart/replay and grant-hop. Exact parent/guardian/original-custody evidence is in the run note. This establishes the diagnostic behavior and preserves the full-suite and physical-device limits.
