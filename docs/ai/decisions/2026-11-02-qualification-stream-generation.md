---
tags: [decision, rhythm]
---

# Bind qualification SSE to a verified engine lifetime

## Context

The8c run repeatedly passed test bodies but failed audit when global stream retries overlapped credential-driven replacement. Disposal clears the binding before initialization. Old fetches or buffered frames can finish later.

## Decision

Return unavailable until existing owned-engine readiness, capture lifecycle generation/handle/URL, and recheck after headers, obsolete-fetch rejection, before body, after chunks and before frames. Explicit abort suppresses consumption/publication in both modes.

## Alternatives

Do not relax URL verification, adopt another listener, hide current network errors or return empty success data. Waiting for initialization would couple subscription retries to slow setup.

## Consequences

Sealed actual-service RED/GREEN plus retry/respawn contracts pass. Ordinary healthy fallback remains. HIGH impact disclosed before bounded edits; packaged proof pending.
