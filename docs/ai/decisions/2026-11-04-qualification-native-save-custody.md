---
tags: [decision, rhythm]
---

# Confine synthetic native Save to its fixture

## Context

The signed Research export uses the real owner-modal Save panel. Its ordinary
default is the operator's Downloads directory. A qualification panel needs a
fixture-owned destination before it opens.

## Decision

For synthetic actors, require a canonical private save directory inside the
admitted fixture and the exact suggested basename. Revalidate the document
and window after asynchronous checks. Use an exclusive 0600 write and
refuse pre-existing targets. Ordinary launches use their native path.

## Alternatives

A test interception could verify exported bytes before IPC. The existing
controlled export already proves that boundary. Actual panel behavior needs
the native route and an owned destination.

## Consequences

The owning VM regression exercises the real main handler, including revoked
ownership and refused writes. The signed panel and persisted-file checks
remain separate runtime gates.
