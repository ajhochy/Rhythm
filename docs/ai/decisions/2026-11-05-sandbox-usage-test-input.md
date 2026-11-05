---
date: 2026-11-05
tags: [decision, rhythm]
---

# Sandbox input for usage percentage verification

## Context

The qualification needs an independent check of provider usage percentage
semantics. Existing evidence compares the usage API with the displayed UI.
The user approved a sandbox-only test input on 2026-11-05.

## Decision

Authorize a sandbox-only input supplying known provider usage numbers.
Use it to verify that a provider value of 75% used produces 25% remaining
through Rhythm's usage processing and display.

## Alternatives

Comparing the UI with already processed API values leaves the original
provider percentage interpretation untested. The user approved the known
input test.

## Consequences

The authorization is recorded. Implementation, isolation checks and
behavioral verification remain pending.
