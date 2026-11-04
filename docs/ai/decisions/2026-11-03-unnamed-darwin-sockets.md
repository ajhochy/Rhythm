---
date: 2026-11-03
tags: [decision, rhythm]
---
# Unnamed non-listening Darwin sockets

## Context

The first signed d0438 smoke stopped in the listener preflight before an application child launched. The kernel command succeeded but strict table parsing refused a row. Its transient original row was not captured, so the exact original row remains unknown. A separate read-only health-client probe reproduced an unnamed TIME_WAIT socket; an exact owned Popen client then exited0 and its PID4807 joined an unnamed FIN_WAIT_2 kernel row. Local netstat documentation explains the closing states; blank-name rendering is established by that controlled observation, not the manual.

## Decision

Permit an omitted process name only on otherwise fully validated known non-LISTEN rows. Continue requiring a nonblank name for every LISTEN row, even on unrelated ports. Preserve header, endpoint, protocol/state, column, numeric/PID, size, command, timeout, permission and complete-table validation. Only requested LISTEN rows with PID greater than one contribute ownership. Keep the managed attestor's separate executable, UID, start, ancestry and binary checks unchanged.

## Alternatives

Do not retry observations until one passes, ignore malformed rows, limit the exception to TIME_WAIT despite the observed FIN_WAIT_2 case, treat unknown listeners as vacancy, or change privileges and sandbox boundaries.

## Consequences

The unchanged new18 controls reproduce12pass/6 intended failures on the original module and pass18/18 with the two-line repair. Ordinary Vitest adds two cases without changing the original12: RED13pass/1fail becomes GREEN14/14. The unchanged47 consumer controls pass against the actual current three consumers and new resource. Sealed API255/255 and API/packaged TypeScript pass. One actual read-only corrected-reader admission after an exited health client passes, with daily4001=[891,5082],4096=[5128], and vacant sandbox ports. This is not a coexistence baseline or application/runtime qualification. Commit, matching guarded build, strict import joins and fresh signed smoke remain required; no OS permission denial was observed.
