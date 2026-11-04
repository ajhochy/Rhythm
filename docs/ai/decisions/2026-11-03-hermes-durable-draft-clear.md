---
date: 2026-11-03
tags: [decision, rhythm]
---
# Hermes durable draft clear

## Context

In the interrupted9ed3 window, the original new-chat cleanup emptied the actual child editor but the fixture-owned draft remained in persisted storage. Two later forged/off-route cases failed their empty-draft preconditions on the same owned context. The historical mechanism is not proven. The pinned real core can produce no notification for an already-empty value, and its wrapper throws while temporarily unbound; the old hook scheduled persistence only from runtime notifications.

## Decision

Persist accepted editor changes through the same scoped400ms scheduler as runtime notifications, before calling the composer setter. Preserve the newest runtime update ordering, pending-entry guard, attachment capture, scope switching, history/queue suppression and layout/pagehide flush. Carry the minimal hook repair and a real React/core/store regression in local derived Hermes commit `c9c9dc0ce531c2982d8dc6d140924f25fc2d0bec`, then rebuild both Hermes artifacts against that exact source pin.

## Alternatives

Do not weaken the packaged storage assertion, clear another scope's draft, replace the actual new-chat path with a different SDK path, guess a debounce race, or grant Hermes credentials to test this no-model boundary.

## Consequences

The unchanged sealed12 controls reproduced9pass/3persistent-state failures and passed12/12 after repair. The ordinary React regression reproduced6pass/2fail and passed8/8; existing hook/store/empty/focus tests plus the new cases passed69/69. The owning desktop noEmit check passed with the complete original source/import closure. An initial incomplete source-copy typecheck remains separately retained as setup failure. Original packaged cases and the full unfiltered run still need the rebuilt, signed candidate and fresh coexistence authority. This local filtered-source commit has no publication, installed-app or remote-CI claim.
