---
date: 2026-11-03
tags: [decision, rhythm]
---

# Development-only mobile qualification runtime

## Context

The historical mobile live-M1 harness has obsolete fixture paths, ambient environment inheritance and browser security overrides. Its development runtime also supplies fake activity/tool responses. Those cannot qualify real browser relay behavior.

## Decision

Add a separate qualification branch inside the existing development E2E runtime. Metro refuses this alias outside explicit development E2E mode. A closed descriptor binds the compiled revision, disposable fixture, owner, host, in-memory Device credential and exact same-origin loopback relay. Static export has no owner or credentials. Qualification omits fake cloud credentials/activity, refuses tools before network and disables simulated pairing.

The parent must admit the actual fixture and seed paired-host metadata from real device/gateway state before browser navigation. Descriptor validation is not authentication or Connected-state proof. Preserve the ordinary runtime and legacy E2E branch.

## Alternatives

The old M1 launcher is unsuitable. Replacing providers or supplying fabricated API/health responses would bypass the behavior being qualified. Physical-device requirements remain separate.

## Consequences

The unchanged27 source controls moved from4pass/23assertion failures to27pass with closed children and stable sources. They establish only admission/wiring. Baseline lint/typecheck, clean source-bound Expo export, actual UI Send, authoritative transcript/recovery and heartbeat-to-visible-outage checks remain required. E2E/fake-server edits retain the mobile AGENTS.md human-validation rule.
