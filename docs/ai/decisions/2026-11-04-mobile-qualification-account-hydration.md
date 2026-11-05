---
date: 2026-11-04
tags: [decision, rhythm]
---

# Hydrate the synthetic mobile web account after first render

## Context

The sealed mobile browser reached the owned relay and emitted React
hydration error 418. The owning test reproduced a difference between the
server's anonymous synthetic state and the browser's bound synthetic
account on their first renders.

## Decision

Give both sides the same restoring first render in the E2E web branch.
Resolve its synthetic account in the mount effect.

## Alternatives

Suppressing the warning would retain divergent account markup. Rendering
a server-side paired identity would require the browser-only descriptor.

## Consequences

The controlled SSR regression passes. The sealed browser still needs to
prove hydration, Settings and Send against the real relay. The prior
blocked fetch paths remain subject to route-specific review.
