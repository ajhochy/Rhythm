---
date: 2026-11-04
tags: [decision, rhythm]
---

# Reconcile pending Hermes presentation after layout settles

## Context

A controlled signed sandbox repeatedly rendered an intersecting, topmost Hermes inbox card in a focused visible guest without receiving its durable presentation ACK. The component checked at mount and on visibility/focus/resize/scroll only. An overlay or incomplete layout at mount could suppress its one check without producing a later window event. The focused late-reveal regression failed against unchanged source (7/8 controls passed).

## Decision

In reconstructed Hermes source e4fd13874523a270227a386f107fa2f1bb9eb2ba, recheck pending card geometry every250ms until ACK, a host rejection or unmount. Preserve all geometry/clipping/hit tests and the independent host's owner/origin/generation/native visibility gates. A rejected ACK still offers explicit retry. Presentation never requests an approval decision. Carry that exact source through the existing artifact validation and qualification-only source pin.

## Alternatives

Relying on an unrelated focus/scroll event leaves the observed late-layout path unhandled. Weakening host admission or automatically retrying a host refusal would cross the wrong authority boundary. Resize observation alone does not detect overlay removal.

## Consequences

Focused controls pass8/8 with unchanged assertions, including offscreen refusal and explicit host retry; strict focused TypeScript exits0. These are component controls, not packaged/native confirmation. The first artifact build's steps and validators exited0, but its guard returned75 at10,870,075,937bytes, exceeding10,737,418,240. That build remains failed. Exact obsolete c9 and closed budget-rejected e4 generated pairs were inventoried and reclaimed (746,192,536bytes); source/dependencies, all evidence and current806 artifact pair retained. The cap is unchanged. The separate full guarded rebuild subsequently passed with guard success and peak10571141655bytes, closureQualified=true and stable inputs (H/hermes-final-build-0uitqpm3/receipt.json). The original failed run remains unchanged. Packaging and sandbox behavioral verification remain pending.
