---
date: 2026-11-02
tags: [decision, rhythm]
---

# Qualification refuses device-wide native effects

## Context

The reviewed native Dayflow startup includes recorder, analysis, notification and support services. A private data path alone does not isolate macOS Keychain and TCC. The user forbids security changes or access to credentials while the daily app remains active.

## Decision

Sandbox synthetic actors report native Dayflow unavailable before loading its wrapper or addon. Synthetic actors also skip OS notification creation, native notification bridge startup and explicit external Dayflow Open. Existing fixture userData and safeStorage boundaries remain in place. Ordinary launches retain their native behavior.

## Alternatives

Starting the native wrapper under a new namespace does not demonstrate isolation of credentials or consent. Granting permissions or changing the Dayflow allowlist requires separate authorization and is outside this run.

## Consequences

New isolated tests demonstrate previously failing native/global boundaries and preserve ordinary-launch controls. Native and external Open assertions are not weakened: their real effects cannot be qualified in this sandbox. Those clauses remain unverified with this exact reason; a passing sandbox source test is not native behavioral evidence.
