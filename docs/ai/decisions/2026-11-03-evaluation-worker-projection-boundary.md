---
date: 2026-11-03
tags: [decision, rhythm]
---

# Evaluation workers use the profile projection boundary

## Context

The isolated evaluation materializer called the low-level profile writer directly. It produced a file but bypassed the revision projection ledger, violating the existing single-boundary contract.

## Decision

Project each captured profile through `projectLatestAgentProfile`, passing its exact ID and revision with cause `sync`. Require `projected/written` before engine bootstrap. Missing, blocked, failed, stale, not-applicable and skipped outcomes refuse materialization. The shared projection service is unchanged.

## Alternatives

Allowlisting this caller would preserve the ledger bypass. Treating all settled outcomes as success would permit a worker to bootstrap without a materialized profile.

## Consequences

Seven controlled checks failed against the direct writer and passed after repair. The positive case uses the actual private SQLite database, projection service, ledger and file before a mocked engine bootstrap; six negative cases prohibit bootstrap. This is controlled boundary evidence, not real-engine usability proof. GitNexus reports LOW risk, two direct callers and one execution flow.
