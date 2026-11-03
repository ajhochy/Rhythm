---
tags: [decision, rhythm]
---

# Track owner snapshot custody through capture and model-loan cleanup

## Context

The qualification handoff explicitly permits one read-only, owner-scoped capture from the ordinary Electron database and requires prompt removal of the private snapshot. The existing capture created its own temporary root and printed its identity only after export. An interrupted capture could therefore leave a root the caller did not know. The model-loan scrub removes its own disposable fixture, not this separate source snapshot. The daily app remains active throughout.

## Decision

The external qualification wrapper creates the exact private capture root before invoking the existing read-only capture CLI. An optional `--custody-root` validates the canonical directory, uid, modes, inode/device, nonce manifest, source revision and fixture owner 1 before export. Output creation uses exclusive, no-follow directory-relative writes. The default capture entry remains available; custody mode emits only structural capture metadata.

The wrapper accepts an explicit private owner request, runs only the fixed actual-snapshot test selector with its 100k whole-evaluation cap through the existing ten-minute loan flow, and never prints payload or owner input. It waits on the exact capture/model child and requires positive loan scrub evidence before deleting only the expected capture files and exact root. It never searches by glob, follows links, or signals discovered processes. Unexpected files, changed ownership/identity, uncertain closure or incomplete loan cleanup retain custody and stop advancement. The wrapper is included in the coexistence supervision digest.

## Alternatives

- Let the capture create an undisclosed root: rejected because interruption can lose custody.
- Delete matching snapshot directories by prefix: rejected because a name match does not establish ownership or process closure.
- Rely on the loan fixture scrub: rejected because the original capture lives outside that fixture.
- Relax the capture or evaluation cap: unnecessary and unauthorized.

## Consequences

A fresh source build and coexistence smoke are required before the new snapshot mode runs. The owner must match disposable fixture owner 1; no rewriting of real owner identity is permitted. 21 sealed mocked lifecycle/ownership checks passed, and applied code matches the tested candidate apart from its docstring. This is orchestration evidence only: no real capture, paid scan or improvement result has yet been observed.
