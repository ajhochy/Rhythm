---
date: 2026-11-02
tags: [decision, rhythm]
---

# Recover dependency locks after their local engine owner exits

## Context

The d804 packaged Settings diagnostic restarted its exact owned engine, then the Settings inspector remained loading after page reload. Both provider-auth and MCP ensure requests shared an instance bootstrap that waited for dependency installation. The replacement process/global health was responsive; that did not prove instance initialization was complete.

After confirmed sandbox closure, the retained fixture showed two npm-install locks from the stopped engine, created during config invalidation immediately before the stop. Both target directories lacked node_modules/package/lock files, making the install fast path inapplicable. The new engine reached the internal plugin stage but could not advance past its dependency join before the30s assertion. The locks' fresh heartbeats retained the old owner for60s. Evidence: `settings-d8044058b5-dependency-lock-evidence.json` and `settings-d8044058b5-sanitized-engine-stages.json` in the qualification handoff.

## Decision

Extend only EffectFlock's stale check to recognize a confirmed dead local owner. Decode complete lock metadata; require exact local hostname, a nonempty ownership token, parseable creation time, and safe integer PID in2..2147483647. A zero-signal probe must fail specifically with ESRCH. Re-read metadata and re-probe within the existing breaker double-check; do not carry a cached death verdict across ownership changes.

Successful probes (including PID reuse), EPERM/unknown failures, foreign-host records, missing/invalid metadata or unsafe PIDs retain the existing heartbeat-age behavior. Keep the60s stale interval,5min acquisition budget, exact breaker/release ownership and actual dependency/plugin bootstrap unchanged. No port lookup or signal other than0 is introduced.

## Alternatives

Increasing the Settings assertion timeout would hide a reproducible restart delay. Skipping dependency joins or treating engine process health as bootstrap completion would not establish that auth and MCP work. Removing lock files from the supervisor would bypass ownership and couple runtime cleanup to package-manager internals. Narrow dead-owner recovery belongs in the lock owner protocol.

## Consequences

A crashed local dependency owner can be recovered without waiting for the heartbeat interval. Source review found the exact helper LOW by indexed impact, but calls through Effect services are not fully indexed; actual consumers include Npm dependency installation and Config initialization. This does not bound Arborist/network time or change remote-host stale handling. Existing age-based stale recovery remains a pre-existing policy, including its limits under long scheduling pauses.

Implementation passed31actual-acquisition regression controls after23pass/8fail RED, and core typecheck passed. Controls include fresh dead-owner acquisition, live/reused/foreign/invalid/unknown-owner refusals, changed ownership during breaker recheck, age fallback and release ownership. Filesystem/PID boundaries were inert; packaged rerun remains required. This decision is not a behavioral completion claim.
