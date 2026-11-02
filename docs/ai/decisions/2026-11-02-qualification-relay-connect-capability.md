---
date: 2026-11-02
tags: [decision, rhythm]
---

# Declare the remote desktop capability when requesting a relay grant

## Context

The relay returns remote-attach capabilities only to clients that declare the matching capability header. Desktop `connect()` checked the returned capability but omitted the request header, so a valid connection response could fail its own capability check. Source commit: `7b75dae9695ad8354960a57709e4be1b382b4b6b` (2026-10-28).

## Decision

Send `X-Rhythm-Client-Capability: remote-attach-desktop-v1` with the authenticated connect request. Retain response validation and the existing safeStorage-backed device-grant custody.

## Alternatives

Ignoring the returned capabilities would bypass negotiation. Changing the relay to grant capabilities to undeclared clients would broaden the server contract unnecessarily.

## Consequences

`apps/electron/test/remote-environments.test.mjs` models a relay that returns the capability only when requested, then asserts connected state and persisted grant. This does not decide grant expiration policy or demonstrate encrypted custody and successful attachment across two physical Macs.

The original source and regression diff were inspected. No relay request, real grant, Keychain operation or packaged remote attachment was performed while writing this record.
