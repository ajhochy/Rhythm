---
date: 2026-11-05
tags: [decision, rhythm]
---

# One paid Hermes sandbox test message

## Context

The handoff required explicit authorization for the Hermes Luna test's
use of the loaned API key. The user approved this request on 2026-11-05.

## Decision

Authorize the isolated Hermes sandbox to use the test API key for one paid
OpenAI message to verify real chat, provider identity and saved history.
Use the existing bounded loan and sandbox isolation requirements.

## Alternatives

Keeping the test deferred would leave its authenticated chat and history
checks open. The user authorized the single test message.

## Consequences

The authorization decision is resolved. Execution and evidence review
remain pending. Native memory consent and revocation require their own
decision and verification.
