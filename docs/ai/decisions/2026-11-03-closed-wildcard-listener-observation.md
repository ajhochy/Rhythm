---
date: 2026-11-03
tags: [decision, rhythm]
---

## Context

The a1164 full window stopped on an uncaptured Darwin TCP row. Independently, two owned unbound IPv4/IPv6 sockets produced valid CLOSED rows with both endpoints *.*. Exact rows alone failed the old parser; removing only those2 made the same table pass. No bind/listen occurred.

## Decision

Accept the wildcard pair only for exact CLOSED state and both exact *.* fields. Still validate every numeric/owner/state/row and all later rows. LISTEN ownership stays strict. Parse diagnostics expose only eight fixed stage labels, without raw rejected data.

## Alternatives

Skipping non-LISTEN rows weakens full-table validation. Partial process-list fallback can omit nonloopback owners. Ignoring parse failure permits unsafe admission. Rerunning cannot reconstruct missing historical continuity.

## Consequences

Controlled27, ordinary16, original18/47/7, independent review and actual read-only owned-socket GREEN support this narrow repair. They do not identify the historical row or qualify packaged continuity. Fresh committed/signed source, coexistence and runtime proof remain required; interrupted evidence/false flags stay unchanged.
