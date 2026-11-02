---
date: 2026-11-02
tags: [decision, rhythm]
---

# Resolve installed Dayflow beneath the qualification fixture home

## Context

Electron's `app.getPath('home')` uses the macOS home directory and can ignore the fixture's `HOME` environment variable. Qualification discovery consequently examined the operator's installed Dayflow instead of the disposable fixture candidate. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

For a validated synthetic qualification actor, construct the installed candidate as `<fixtureRoot>/home/Applications/Dayflow.app`. Ordinary launches retain their user-home candidate and existing artifact verification.

## Alternatives

Relying on environment `HOME` alone does not change `NSHomeDirectory`. Accepting the operator's auto-updated artifact would weaken the reviewed artifact boundary and couple fixture results to personal installation state.

## Consequences

The fix isolates discovery; it does not approve Dayflow 2.7.5, change consent, or prove that every native service is isolated. `apps/electron/test/dayflow-host-hooks.test.mjs` asserts fixture-only presence inspection, bundled fallback validation and no launch during discovery.

The original diff and unit-test body were inspected. No Dayflow launch, security-setting change or packaged qualification was performed for this documentation task.
