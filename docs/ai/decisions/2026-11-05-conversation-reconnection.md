---
date: 2026-11-05
tags: [decision, rhythm]
---

# Restore the same conversation after a disconnect

## Context

The handoff left resumable conversation attachment undecided. On
2026-11-05 the user approved automatic reconnection and history restoration
after a connection drops.

## Decision

Reconnect automatically to the same authorized conversation and restore
its history after a disconnect.

## Alternatives

Manual reconnection was the alternative to automatic restoration presented
to the user.

## Consequences

The desired recovery behavior is recorded. Implementation review and
sandbox verification remain pending. Reconnection must preserve the
conversation identity and existing authorization checks.
