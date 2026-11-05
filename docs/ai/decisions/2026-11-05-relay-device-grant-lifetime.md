---
date: 2026-11-05
tags: [decision, rhythm]
---

# Connected device authorization persists until removal

## Context

The handoff asked whether relay device grants should expire. On
2026-11-05 the user declined automatic expiry of a connected phone or
computer's permission to access Rhythm.

## Decision

Keep device pairing authorization valid until the user manually removes
or revokes that device.

## Alternatives

Automatic expiry requiring later reconnection was presented to the user.
The user selected continuing authorization.

## Consequences

The grant-lifetime policy is decided. Confirm the existing behavior and
manual revocation through sandbox verification.
