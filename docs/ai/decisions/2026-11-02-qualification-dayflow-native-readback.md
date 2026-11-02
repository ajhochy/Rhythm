---
date: 2026-11-02
tags: [decision, rhythm]
---

# Read actual Dayflow view geometry in verified qualification launches

## Context

Accessibility could not observe the native clip beneath Electron's BridgedContentView. Requested layout coordinates could not establish what AppKit actually applied. `412bb3f4933b389f72822a315475ee3c6be5ea88` added live geometry/visibility readback; `7b75dae9695ad8354960a57709e4be1b382b4b6b` added `visibleTop` for scroll observation (both 2026-10-28).

## Decision

Read the owned NSView's actual frame, parent/window membership, visibility and viewport/document heights on the main thread. Express frame and visible top offset in top-origin coordinates, accounting for flipped views. Register the zero-payload readback IPC only for a main-verified qualification actor and answer only the trusted own main frame. The readback remains available after navigation so hidden/detached state can be checked.

## Alternatives

Echoing requested bounds tests the request instead of its applied result. A persistent snapshot file creates additional storage and ownership obligations without improving this on-demand read.

## Consequences

No view pointer, content or synthetic input is returned. Ordinary launches have no readback handler or preload capability. Contracts live in `native-dayflow-production-host.test.mjs` and `native-dayflow-viewport-contract.mm` under `apps/electron/test/`.

This retrospective source review does not prove native scrolling, bundled identity or current coexistence. No native or packaged test was run while writing it.
