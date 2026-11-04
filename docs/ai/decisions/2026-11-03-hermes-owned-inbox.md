---
date: 2026-11-03
repo: Rhythm
status: implemented-runtime-unverified
tags: [decision, rhythm]
index: "[[Rhythm]]"
---

# Main-owned embedded Hermes inbox

## Context

The backend already provided durable sanitized v1 notifications, but the embedded Hermes shell lacked a consumer. A guest notification cannot authorize a signature, choose an owner/origin or acknowledge visibility merely because its document says it is visible. Full-sequence failures also showed that a fresh four-case Hermes diagnostic could not qualify later shared-sequence behavior.

## Decision

Expose only closed `list`, `visible` and `requestApproval` methods through the verified embedded registrar. Main owns authentication, origin, owner/generation, API routes and lifecycle. The normal composing shell renders keyed cards and drains pending pages from zero; HUD/standalone do not acquire inbox authority. The optional API1 capability remains compatible with ordinary callers.

A presentation ACK requires a committed card, finite positive area after viewport/ancestor clipping, and a topmost hit inside that current article, plus the main process's current attachment/window/owner/positive-bounds gate. Reading, hidden or opaque-occluded presentation cannot acknowledge. Existing focus/visibility/resize/scroll events permit rechecking; no new observer/poll retry policy was added. ACK failure keeps an explicit retry. Shared Button/tokens and all five locale catalogs supply static presentation; server-owned notification text remains data.

An approval gesture requests trusted Rhythm confirmation. Main re-fetches the exact owned canonical pending card, shows canonical content with Cancel as default, rechecks the tuple after confirmation, then uses the existing nonce/digest signer. Only a joined canonical result after the decision may report committed status. A confirmed native Cancel occurs before signing/dispatch and permits another explicit gesture. In-flight, unknown and final outcomes cannot automatically replay. Late responses after owner retirement or abort have their exact owned body/reader canceled and awaited. No credential, capability, signature or generic HTTP proxy enters the guest.

## Alternatives considered

Transient toasts lose durable work. A remembered cursor can hide accepted but unpresented events. Giving the guest signer material or trusting a pending callback would widen authority. Boot-store-only gating misses the connecting overlay's independent exit phase; a clipped-center browser hit test avoids new global state. A new generic event framework is unnecessary for bounded polling of the existing v1 inbox.

## Consequences

Recovered Hermes source is locally committed as `806ccb7ff5ff70f0181e8d9c273c0d9b5fd42c09`, and the private build checkout/C source pin match it. Artifacts from that source and actual signed native/backend behavior remain pending. Controlled evidence is70/70 (original32 host/shell +28 main +4 cancellation/retirement +6 occlusion), plus owningUI5/5 and desktop types0. The original assertions were preserved; actual contextBridge serialization and explicit jsdom geometry/hit-testing seams corrected test realism. Meaningful RED preceded the product changes. Exact receipts/commands are in the [run record](../runs/2026-11-03-v4-and-sequence-qualification-repair.md).

These controls execute actual source and canonical P256 verification with inert HTTP/native/layout boundaries. They do not prove real backend commitment, human confirmation, Chromium/native painting, pointer-events-none paint or physical exactly-once exposure. Crash-between-paint-and-ACK is not atomic; a blocked card requires an existing visibility event to retry. H3 needs the newly built/pinned guest and real canonical decision join, with an explicit ready/no-overlay precondition. Native interaction and v2 run/bridge authority remain separate tiers. No approval policy, model budget or daily runtime authority was widened.
