---
date: 2026-11-04
tags: [decision, rhythm]
---

## Context

Retained Hermes intentionally polls inbox reads off-tab. Main incorrectly applied exact `#/hermes` to reads and mutations alike, causing two real cross-tab cases to fail strict IPC-error audit. Inert adapter tests omitted this composition.

## Decision

Keep one adapter/cache. Only identity/list choose internal read mode through every awaited read check. Read admission requires the existing trusted app document plus exact signed-in owner/token/origin/generations, owned ready runtime and signer. Unclassified operations default interaction, preserving exact foreground Hermes route and existing native visibility checks. ACK and approval capability/refetch/confirmation/sign/publication remain interaction checks. No guest DTO, approval policy, authority or audit suppression changes.

Add whole-actual-main/actual-adapter controls to the existing registered owning file. Unchanged19-case acceptance produced15pass/4hidden-read assertions, then19/19; full Electron767pass/5gatedskip and types0. Real packaged reruns remain required.

## Alternatives

Stopping polling changes the hidden-drain contract. Dropping route checks globally expands mutation authority. Ignoring errors hides the defect; separate adapters duplicate retirement/cache state. None is needed.

## Consequences

Trusted retained routes can read without false errors; hidden guests still cannot ACK or decide. Owner/document/runtime retirement rejects late results and closes response bodies. Upstream impact is UNKNOWN/unindexed and manually scoped. Controlled results do not establish native display, backend commit or packaged closure.
