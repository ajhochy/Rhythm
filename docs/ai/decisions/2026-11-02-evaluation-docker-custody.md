---
date: 2026-11-02
tags: [decision, rhythm]
---

# Retain evaluation fixtures until Docker custody is resolved

## Context

Killing a Docker CLI does not establish that its container has stopped. Evaluation vetting and managed tool invocation previously issued cleanup by container name without requiring daemon-confirmed removal, then deleted scratch. A parent interruption could therefore leave a container using files whose owner had already reported cleanup. The vetter also classified cleanup exceptions as ordinary unknown verdicts, hiding this uncertainty from the fixture owner.

## Decision

Use one explicit evaluation-only custody helper for Docker vetting and managed invocation. Ordinary Docker paths retain their existing behavior. The caller supplies a validated lifecycle directory and worker root; the bridge passes validated metadata rather than accepting ambient activation inside the helper. The outer evaluation arm is recorded before vetting, including its Docker availability probe.

Before `docker run`, create a private pending `lifecycle-<uuid>.json` record. In addition to `schemaVersion: 1`, `workerRoot` and `status`, it contains `kind: "docker"` and a Docker descriptor with `containerName`, `labelKey`, `labelValue`, `cidFile`, `mountSource` and nullable `containerId`. The helper adds a unique nonce label and a CID file argument to the run. The lifecycle directory and worker root must be canonical, same-user directories with mode 0700, and the lifecycle directory must be outside the worker root. The bind source must be a canonical descendant of the worker root. The unpredictable CID file is under that root, outside the candidate bind mount; it is evidence, not sole deletion authority.

Cleanup requires the owned Docker CLI to close and then resolves container state through exact daemon queries. Before signaling or removing an existing container, daemon inspection must match its full container ID, exact name, nonce label and bind source. Only that validated full ID receives `kill` or `rm`. Each cleanup daemon command has a five-second timeout and a 64 KiB output bound; a command timeout terminates that owned CLI command, not a discovered process group or port holder. Successful final queries must establish absence of the exact ID and name before the record becomes complete. A known container that auto-removes can complete after those absence queries. If neither a CID nor an inspected owned ID acknowledges creation, an empty immediate query is insufficient: an interrupted create request may still be pending in the daemon.

Vetting and invocation preserve `evaluationCleanupUncertain` instead of converting it into a normal verdict. Scratch removal follows successful custody completion. Unknown CLI closure, daemon failure, ownership mismatch, missing creation acknowledgement or unconfirmed removal leaves the record pending and retains scratch. Source outer cleanup and the external loan runner enforce the shared [owned-process shutdown protocol](2026-11-02-evaluation-owned-process-shutdown.md), so child or parent death cannot silently discard a pending Docker record.

## Alternatives

CLI exit alone does not prove daemon state. A container name or CID file alone is insufficient deletion authority. Name-prefix sweeps, Docker prune, broad enumeration/deletion and fallback to the user's live runtime are outside this design. Treating a cleanup error as a failed test verdict would permit later fixture removal while custody remained unresolved.

## Consequences

The helper deliberately retains evidence when creation or cleanup cannot be proven, including some Docker-unavailable or interrupted-create cases. Recovery must inspect the pending descriptor and validate exact ownership before removing anything. Normal Docker execution does not gain these evaluation-only guarantees.

Focused mocked evidence is 10 passing Docker custody tests, alongside 33 passing sealed VM lifecycle tests and 25 passing SDK/service mocked tests; the API typecheck passed. Docker cases cover pending records before launch, exact-ID removal, daemon failure, wrong label or mount, mismatched CID, failed removal, preserved uncertainty, known-ID auto-removal, missing creation acknowledgement and ordinary-path behavior. No real Docker command, container, engine or model was exercised by these focused tests. Live teardown remains unverified.

The longest bounded helper cleanup sequence can take roughly 30–35 seconds. That exceeds the managed bridge's current two-second EOF grace plus ten-second interrupted-close wait, so the parent can conservatively retain a fixture while its child is still attempting daemon cleanup. Differing finite bounds cannot produce a clean receipt without proof; adjusting them requires orchestration review and live evidence. This decision neither raises a timeout nor permits hard-killing a group to obtain a pass.
