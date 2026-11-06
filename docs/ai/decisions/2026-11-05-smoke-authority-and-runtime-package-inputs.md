---
date: 2026-11-05
tags: [decision, rhythm]
---

# Isolate automated smoke and runtime package inputs

## Context

Automated development Electron smoke constructed an unstarted AgentServer object. The object admitted signer IPC, while Chromium requests could still reach advertised canonical URLs. Redirecting HOME alone did not isolate native home discovery or Keychain. Separately, recursive API dist packaging included test helpers; the user permits compiler/test use of the approval credential helper only.

## Decision

Automated `--smoke` has no local runtime authority. Install a session request filter before renderer loading, refuse Node fetch, disable native account/host actions, and derive optional host paths from private userData. Keep canonical bridge URL metadata and ordinary production behavior. A real Electron request to a fixed non-live probe must be canceled by that exact filter before loading. External/live/profile/Colony smoke requires separate owned runtime admission.

Filter API/MCP test directories and helper/environment filenames before package-copy traversal. Reject forbidden or out-of-root identity dependencies before probing, reading or hashing them; preserve the ordinary runtime graph and source/artifact identity joins. Compiler/test-runner permission does not extend to packaging, inspection or identity hashing.

## Alternatives

Private HOME plus a Node-only network guard leaves native-home and Chromium paths exposed. Running smoke against the daily API would violate the user's isolation requirement. Copying test inputs and removing them afterward would already cross the prohibited read/copy boundary.

## Consequences

Development smoke and the full Electron suite can run with private paths and no backend authority. The existing runtime assertions remain; development smoke does not replace fresh signed sandbox/engine qualification. The actual smoke suite passed30, runtime input controls6, and whole Electron791 with5 existing skips. Inert build controls remain distinct from the forthcoming guarded signed build. The10GiB cap, live-port prohibition, no-push/no-merge policy and abandoned Flutter scope remain unchanged.
