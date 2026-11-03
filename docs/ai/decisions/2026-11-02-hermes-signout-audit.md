---
tags: [decision, rhythm]
---

# Bound the expected Hermes cancellation to proven sign-out closure

## Context

The first sandbox no-model window passed the Hermes identity/approval assertions but failed its runtime audit on two `hermes:api` errors. Their exact pinned stack identifies `prepareNativeOwnedAttempt` refusing to start after sign-out disposed the old host. A general allowance for “disposed” would hide new-identity or ordinary startup failures.

## Decision

Capture the exact old shell and open embedded Hermes guest pages. Checkpoint the append-only app log immediately before sign-out, wait for those pages to close, then seal the byte interval before reconnect or new sign-in. Accept only the exact pinned prepare stack wholly inside that interval. Validate the log's device, inode and prefix digest again at final audit, including the open descriptor versus current pathname.

Empty guest capture grants no allowance. Missing closure, truncation, replacement, rewritten prefixes, different stacks, or errors outside the sealed interval still fail. Existing approval, security and superseded-start assertions remain intact. No product disposal guard or pinned Hermes artifact changed.

## Alternatives

- Ignore all disposed-host errors: rejected because identical text can indicate an unexpected connection failure.
- Allow by test name or wall-clock time alone: rejected because neither establishes ownership or closure.
- Modify the product guard to permit startup after disposal: rejected because the refusal protects old-identity isolation.

## Consequences

The actual audit/helper regression initially had four failures; the final sealed suite passed 21/21, including delayed closure and log-rotation controls. Full web tests passed 218/218 and packaged types exited 0. This only validates the bounded audit mechanism. The repaired packaged identity case and its adjacent cases still need fresh runtime evidence.
