---
date: 2026-11-02
tags: [decision, rhythm]
---

# An invalidated Dayflow source stays changed until explicit reselection

## Context

Commit-time revalidation could clear an applied journal after schema or identity change while its old reader remained bound. Readiness then fell through to that reader's `hasVerifiedBinding()` and incorrectly returned ready until restart. Source commit: `e3ce7acd8dac2e0c0cef36e741c20336f0f4ff07` (2026-10-28).

## Decision

After current checked/applied selections are considered, honor `readerSourceInvalidated` before consulting the old reader binding. Return `changed`, null source and `SOURCE_CHANGED`; a fresh verified selection is required to restore readiness.

## Alternatives

Trusting the old binding contradicts the commit-time refusal. Automatically accepting a restored schema would silently requalify a source without an explicit selection.

## Consequences

`apps/api_server/src/__tests__/dayflow_sqlite_source.test.ts` covers mutation after preview, commit refusal, changed status, preview refusal, persistence of the changed state after schema restoration, and successful explicit reselection. It does not alter consent policy or the reviewed Dayflow version allowlist.

This decision records inspected source and regression assertions. The handoff says the packaged fix had not yet run at this revision; no new unit, native or packaged result was produced while writing this document.
