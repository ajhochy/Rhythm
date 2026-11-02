---
date: 2026-11-02
tags: [decision, rhythm]
---

# Synthetic qualification port authority

## Context

The packaged harness and Electron derived their API, engine and gateway endpoints from the daily desktop ports. The user requires concurrent qualification without stopping or binding the running app's ports.

## Decision

A validated exact-build private fixture may select the fixed API 4098, engine 4097, gateway 4099 and relay 4100 map only when it declares a synthetic actor. Missing or malformed maps fail closed when sandbox mode is required. Electron, packaged helpers and cleanup share that map; ordinary launches preserve their existing ports. Synthetic child environment construction pins all consumed API aliases and removes inherited database, configuration and executable overrides that bypass fixture custody.

## Alternatives

Pausing the daily runtime is explicitly forbidden. Unvalidated environment-only port overrides would bypass fixture authority and are rejected.

## Consequences

Port and environment regressions were observed RED then GREEN in isolated module tests, including ordinary-launch controls. This establishes source behavior only. Exact committed signed-build coexistence with health/PID monitoring is a separate pending gate. The external window refuses occupied sandbox listeners without reclaiming them.
