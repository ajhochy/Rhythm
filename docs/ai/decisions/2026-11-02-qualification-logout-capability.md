---
tags: [decision, rhythm]
---

# Scope capability unavailability to the old document logout interval

## Context

Logout invalidates signer before awaited Hermes teardown closes old renderer. A pending capability poll can arrive afterward. Case212 failed signer audit after account-switch success, but untimestamped trace does not prove this exact timing.

## Decision

Capture transition only for valid authenticated qualification owner/signer/ready owned runtime and exact sender/frame starting logout. Bind next auth generation. Only same blocked signed-out teardown with still-valid runtime returns unavailable; finally clears marker, later login normal.

## Alternatives

Do not allow arbitrary signed-out capability requests, delay signer invalidation, weaken decisions or suppress signer errors. Foreign frames/runtime, broken startup and later generations remain denied.

## Consequences

Actual invalidation/logout/sign-in sealed delayed-teardown regressions pass. This repairs a source-confirmed race without asserting trace timing. Fresh Hermes packaged proof pending.
