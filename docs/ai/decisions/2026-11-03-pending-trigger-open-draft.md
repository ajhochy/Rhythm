---
date: 2026-11-03
tags: [decision, rhythm]
---

# Explicit durable Open for queued triggers

## Context

Signed webhook delivery already preserves its target and fenced payload, with durable delivery deduplication. Electron has no consumer for the resulting pending trigger. Delivery or read-only polling must not execute external text.

## Decision

Show authenticated owner-bound pending cards. Open sends only trigger identity and the server-issued version/digest. The server resolves the canonical target/profile/payload, reserves one session and durable owner/origin/trigger receipt before engine initialization, and returns an editable draft. Send is a separate gesture.

Repeat/concurrent Open reuses the durable receipt. Unknown initialization outcome retains one uncertain receipt and source trigger; neither client nor server automatically retries initialization. Changed policy/payload binding, foreign ownership and unavailable targets refuse before reservation. The new operation requires authentication independently of legacy local-unowned queue reads. Add receipt schema in SQLite and Postgres bootstrap without implying hosted execution support.

## Alternatives

Automatic dispatch from polling would change the trust boundary. A renderer-only dedupe map cannot survive reload or reconcile uncertain initialization. Reimplementing the scheduler would duplicate an existing executor.

## Consequences

Controlled Shell and real authenticated HTTP/SQLite checks reproduce the missing behavior; gateway source staging requires the app's actual workspace alias before its RED is valid. Product implementation and source-matched packaged Open→draft→separate Send proof remain required. Existing webhook zero-session-before-consumer-action assertions stay intact. Mixed-version cross-client exactly-once execution is not claimed.
