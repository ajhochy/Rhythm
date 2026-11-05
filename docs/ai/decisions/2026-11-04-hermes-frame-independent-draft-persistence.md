---
tags: [decision, rhythm]
---

# Persist accepted Hermes edits when rendering frames pause

## Context

The signed full 4d2967fe41 sweep cleared its owned Hermes context visibly,
but the same text remained under the new-chat draft key. The next two
Hermes cases found that exact draft before their forged-intent checks.

The actual ChatBar accepts editor input by scheduling an animation frame.
Until that callback reads the editor, no persistence timer is scheduled.
A control mounted the real ChatBar, assistant-ui runtime, draft hook and
store with animation frames held. Clearing the editor reproduced the
empty visible editor and retained durable draft.

## Decision

Race the existing frame callback with one coalesced 50 ms timer. The first
callback cancels both and flushes current DOM through the existing path.
Retire pending callbacks with the composer scope and on unmount. Defer
preedit text until composition ends.

The derived Hermes source is e270d200f55bc9141e477ee3b1e1bb3b8f359d7c.
Both recovered source checkouts carry the exact local commit and the
qualification pin names it.

## Alternatives

A focused-editor override for all runtime notifications would also change
legitimate programmatic inserts and clears. The frame control reproduced
the failure without a stale runtime notification, so the change stays in
input scheduling.

## Consequences

The six actual-component controls fail three cases on original source and
all pass on the candidate. The complete related composer/store selection
passes 477 tests. Renderer TypeScript passes with the real public fixture
and workspace-local dependency closure. The signed 973b9e8285 four-case regression passed, including its
preceding draft producer. The same-worker disposal/MCP follow-up passed
two cases. The original complete sweep retains its original result.

GitNexus did not index the external Hermes renderer. Direct caller review
covers the shared ChatBar input path. The qualification pin has a low-risk
index result.

[Original control](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/hermes-editor-frame-red-t5ma4yar/receipt.json) · [Related controls](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/hermes-editor-related-53gwl2x7/receipt.json) · [Renderer types](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/hermes-editor-types-scj7fh8g/receipt.json)


[Signed four-case regression](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/evidence-973b9e8285-hermes-regression-pTCWhv/closed-review.json) · [Same-worker compatibility](/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/evidence-973b9e8285-hermes-disposal-regression-emxJGm/closed-review.json)
