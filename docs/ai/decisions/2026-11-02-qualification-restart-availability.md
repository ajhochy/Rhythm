---
tags: [decision, rhythm]
---

# Preserve permission state through an owned qualification restart

## Context

Permission polling and approval capability requests overlap intentional owned-runtime transitions. Throwing ownership errors fails audit; empty successful lists would clear pending cards.

## Decision

After owner/session/mapping validation, qualification permission route returns503 while engine unavailable; recheck generation/owner/directory/SDK after read. Existing renderer unavailable path preserves cards. Capability is unavailable only during intentional owned stopping/stopped/starting through existing empty-capability-to503 contract.

## Alternatives

Do not remove validation, clear cards with empty success, grant without signer or hide arbitrary readiness failures. Ordinary behavior and decision signing retain existing checks.

## Consequences

Controller14 and combined restart/logout35 sealed checks pass after meaningfulRED; unauthorized, foreign and broken-startup boundaries remain. Fresh packaged proof pending.
