---
date: 2026-11-03
repo: rhythm
status: runtime-diagnostic-passed
tags: [decision, rhythm]
index: "[[Rhythm]]"
---

# Bound authenticated provider discovery during static fallback

## Context

`OpencodeClientService.providerSnapshot` already bounds provider discovery at 2500ms, coalesces concurrent reads and rejects stale results after readiness, client or lifecycle-generation changes. `listAuthedProviders` bypassed that operation with another unbounded `config.providers` request. Consequently `model_catalog.computeBase` could finish its bounded live attempt, enter `buildStatic`, and hang again while obtaining authenticated provider IDs.

This source-backed failure mode does not establish the cause of the earlier duration-zero packaged API-readiness/boot stall. That historical failure remains distinct from the controlled provider-discovery regression.

GitNexus upstream impact was **HIGH: 16 affected symbols, 10 direct callers, two process groups and three modules**, including auth/capability routes, model resolution, `AgentSessionsController.update` and mobile gateway routing. The warning preceded candidate authoring.

## Decision

Have `listAuthedProviders` reuse `providerSnapshot`. Auth-store IDs remain the initial and failure result; only the existing keyless-provider allowlist may be added from verified metadata. Arbitrary discovered providers do not become authenticated. Auth storage, timeout duration, startup sequencing and cache policy remain unchanged.

Add a no-model packaged diagnostic, `packaged-ai-provider-discovery-bound.spec.ts`, using the real API and engine. A synthetic local Anthropic auth entry enables a positively observed held plugin `auth.loader`. While its engine request remains blocked, `GET /opencode/auth` and cache-invalidating `PUT /agent-decisions/config {}` must return bounded authenticated/static results. Explicit release must recover a live catalog without changing API PID or engine PID/boot ID. The test restores only its admitted config/settings/auth state and retains the fixture on uncertainty; it makes no model call or real-provider authentication claim.

The fixed `provider-discovery` window supplies a separately pinned public `@opencode-ai/plugin@1.14.49` inventory. The optional fixture copier validates the source, both fresh destinations, regular-file hashes/modes/ownership and direct relative links before publishing fixture authority. It performs exclusive copies, preserves the known synthetic config and retains partial failures. Its receipt attests creator-time verification only. It installs nothing, imports no package code and does not provide an adversarial same-UID rename-race guarantee. Competing writers and extra engine config roots are outside this fixture contract.

## Alternatives considered

- A second timeout or provider-readiness abstraction would duplicate existing lifecycle safeguards.
- Returning unfiltered discovered provider IDs would weaken authentication semantics.
- Relaxing the Settings or catalog assertions would hide the pending request rather than bound it.
- Invented dependency metadata would not prove the real plugin loader path; the diagnostic instead uses the pinned public package payload.

## Consequences and evidence

The actual service's closed-VM controls changed from **4 pass / 8 intended failures** to **12 pass / 0 failures**, using the same test bytes. They cover the deadline, abort-ignoring transport, stale client/generation/readiness, recovery/coalescing and preserved auth/keyless semantics. Exact commands, source hashes, stable-input checks and child/group closure are retained in:

- `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/provider-bound-red-zo_ngrs7/receipt.json`
- `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/provider-bound-green-47wbc_47/receipt.json`

Copier controls changed from 16 pass / 4 meaningful creator-hook failures to 20/20; fixed-wrapper controls passed 14 Node cases and seven Python methods. These prove controlled boundaries, not real filesystem concurrency, registry provenance or packaged API latency. The [run record](../runs/2026-11-03-provider-relay-qualification-repair.md) binds their commands and receipts.

The signed9ed3 build and fresh coexistence smoke passed. The fixed real API/engine diagnostic then passed with the loader held through bounded authenticated/static fallback, explicit release, same-process live recovery and strict cleanup. Exact parent/guardian/original-custody evidence is recorded in the run note. This establishes that diagnostic behavior; full no-model and paid qualification remain incomplete.
