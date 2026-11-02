---
date: 2026-11-02
tags: [decision, rhythm]
---

# Permit only a fixture-declared loopback relay during qualification

## Context

Synthetic qualification launches stripped relay configuration to prevent connecting the operator's real relay. This also prevented exercising the real uplink against a controlled local relay stub. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

After clearing inherited relay settings inside the synthetic-actor branch, accept the optional fixture manifest's `relayLoopback` only when it is exactly `ws://127.0.0.1:<port>/relay/uplink`, with port 1024–65535 and a 64-character lowercase hex bearer. Missing or malformed declarations leave the uplink disabled.

## Alternatives

Passing inherited relay variables risks a real service connection. A generic URL override permits destinations unrelated to the disposable fixture.

## Consequences

`apps/electron/test/qualification-relay-loopback.test.mjs` covers replacement of inherited settings, absent configuration and malformed URL/bearer refusal. The seam enables a controlled relay-hop test; it does not prove production relay service, grant custody or mobile delivery. Port availability and process ownership need separate sandbox checks.

The implementation and regression tests were inspected for this retrospective record. No listener, relay hop or packaged test ran as part of this documentation task.
