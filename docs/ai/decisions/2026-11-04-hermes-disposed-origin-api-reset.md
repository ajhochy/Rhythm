---
date: 2026-11-04
tags: [decision, rhythm]
---

# Retire Hermes API resets after owned view disposal

## Context

The signed 152368 MCP Inspector test completed its body. Its late audit
recorded an ECONNRESET on `hermes:api` after the preceding Hermes case.
The host teardown closes its view before stopping its owned backend.
The exact packaged timing remains inferred. The registrar regression
reproduces a pending admitted request resetting after view destruction.

## Decision

In the local Hermes source, retire the exact API socket reset when both
the admitted origin is destroyed and its host is disposing. Preserve
the existing superseded-start handling and rethrow other failures.

## Alternatives

Treating all API resets as expected would hide failure from live
requesters. Retrying could send an operation to a successor host.

## Consequences

The registrar test fails on the original implementation and passes on
the changed implementation. The exact signed Hermes/Inspector sequence
is the behavioral confirmation. The packaged audit keeps its checks.
