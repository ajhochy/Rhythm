---
date: 2026-11-03
tags: [decision, rhythm]
---

## Context

The full packaged case selected an actual scene record, then failed with target closure while awaiting scene.status(webgl=lost). Source notified the host before replying; host fallback replaces and closes the guest. An actual channel/host preload/guest preload/lifecycle control reproduced revocation of the accepted pending request. Historical native callback ordering remains unproved.

## Decision

Only the validated loss-status path posts its null acknowledgement before the notification that can retire the guest. Selection, ready status, ownership validation, unrelated pending-request revocation and single-worker teardown retain their original behavior. Null acknowledges accepted status, not completed host rendering. A throwing loss-notification callback still revokes/stops once with the existing bounded intent-policy diagnostic; ordinary callback failures still precede success acknowledgement.

## Alternatives

Removing the await, swallowing the failure, adding a timing delay, skipping fallback or retaining a hidden scene would weaken the required behavior. Reordering all scene intents would change unrelated selection/error semantics. A new completion/retirement handshake would be broader and is only justified if actual native delivery still fails.

## Consequences

Unchanged lifecycle controls moved from6pass/2assertionfail to8/8; the owning scene/headless/view/actions contracts pass42/42 including three new regressions. Their inert scheduling model does not establish cross-channel Electron delivery or visible rail/inspector identity. A fresh signed build/smoke and unchanged original packaged case remain necessary. No native settings or derived Colony artifact were changed by this repair.
