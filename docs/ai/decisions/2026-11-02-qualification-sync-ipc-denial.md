---
date: 2026-11-02
tags: [decision, rhythm]
---

# A denied synchronous production-API getter still receives a reply

## Context

`rhythm:production-api:get` returned without assigning `event.returnValue` when sender ownership or payload checks failed. A synchronous renderer caller could remain blocked waiting for the reply. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

Assign the production API base only for the owned document and an empty argument list; assign `null` otherwise. Reply exactly once on either path.

## Alternatives

Silence is unsuitable for a synchronous denial because it stalls the caller. Returning the URL to denied senders would bypass the existing boundary.

## Consequences

Authorization remains in main and no new renderer capability is granted. `apps/electron/test/e12a-auth-boundary.test.mjs` records assignments to `returnValue` and checks that the denied call receives exactly one null reply without login or signing activity.

This records the inspected historical source change and regression contract. No Electron launch or current packaged behavior verification was performed as part of the documentation work.
