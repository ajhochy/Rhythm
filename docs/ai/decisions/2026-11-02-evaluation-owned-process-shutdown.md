---
date: 2026-11-02
tags: [decision, rhythm]
---

# Await evaluation process shutdown before deleting fixtures

## Context

Evaluation workers, engines and managed bridges can outlive the test that launched them. A closed Vitest process and vacant central sandbox ports do not prove that private engines or MCP children have exited. The previous SDK close method returned immediately after signaling a group, while test finally blocks removed worker roots unconditionally. This is unsafe during qualification alongside the user's running Rhythm.

## Decision

Add an evaluation-only, terminal, awaited shutdown path. Ordinary SDK and application lifecycle behavior remains unchanged. Worker interruption handlers are installed before engine initialization and latch cancellation; an interrupted initialization cannot later produce a successful evaluation. Bootstrap and execution await the same engine disposer. Cleanup uncertainty remains the primary error even if database finalization also throws.

For an initialized owned engine, the service first requests `/global/dispose` at its validated private endpoint, with a five-second bound and an explicit successful response. It then interrupts the exact owned engine child once with SIGINT and awaits its close, with a ten-second bound. A failed disposal request still attempts owned engine shutdown and remains an uncertain result. Pending initialization is cancelled and awaited through the same lifetime. The evaluation SDK path neither reclaims a port holder nor signals a process group.

Use private descriptor 4 for a bounded newline-delimited shutdown protocol:

- Immediately after a fresh detached engine spawn and before readiness, the SDK records `{engineProcessGroup: pid}`. Failure to register the group prevents a clean result. Engine and MCP stdio do not inherit this descriptor.
- After awaited engine cleanup, the worker entry emits `{token: shutdownToken, closed: true}`. The parent creates the nonce and the entry removes it from candidate request objects. Cleanup uncertainty prevents this acknowledgement.
- The parent requires the exact worker's `close` event, a valid final nonce acknowledgement, and vacancy of every registered engine process group. It rejects malformed or oversized protocol data, normalizes duplicate groups, and permits at most eight unique groups. The vacancy check uses bounded, read-only `ps` queries in the unsandboxed parent, because the worker's process-info restrictions cannot reliably expose reparented MCP children. Query failure or a group still present after ten seconds is uncertainty, never success.

Parent worker interruption sends at most one SIGINT to the exact ChildProcess and waits up to twenty seconds for close. It does not signal a child whose exit has already been observed. Managed bridge shutdown first allows two seconds for stdin EOF, then sends its exact child one SIGINT and waits up to ten seconds for close. Startup and binding failures use the same closure path. There is no group kill or port-based cleanup in these evaluation paths.

Persist parent-owned lifecycle records before Docker vetting or any worker/bridge launch. `RHYTHM_EVALUATION_LIFECYCLE_DIR` names a canonical, same-user private directory outside worker roots. Files use mode 0600 and names `lifecycle-<uuid>.json`, with `{schemaVersion: 1, workerRoot, status: "pending" | "complete"}`. Completion requires confirmed worker/engine-group, bridge and held-out fixture closure. Abrupt parent death or uncertainty leaves a pending record. Outer cleanup validates records and refuses to delete affected roots while any remain pending. An unset directory preserves ordinary non-qualification behavior.

The external loan runner also owns `runner.json` with schema version and pending/complete status. Source cleanup validates but permits a pending runner record because the runner finishes after the test's finally block. The external runner must require its own completed-child record and every lifecycle record complete before scrubbing. Docker-specific records use the same common schema and the additional ownership proof described in [evaluation Docker custody](2026-11-02-evaluation-docker-custody.md).

## Alternatives

A central-port scan misses private engine ports and detached processes. Signaling whichever process occupies a port cannot establish ownership. Engine close alone does not prove MCP shutdown, and a worker-side process scan can omit reparented children. Deleting fixtures merely because the runner exited loses both custody evidence and the files lingering children may still use. A general PID tracker or broad process-group kill would introduce authority beyond these explicitly owned children.

## Consequences

Uncertain cleanup fails closed and retains the fixture and pending records; it does not authorize another loan or any signal to the daily app. Interruption cannot become a late successful evaluation. A timeout is a refusal boundary, not permission to kill unidentified descendants or delete their state.

Focused evidence at this decision is 33 passing sealed VM lifecycle tests, 25 passing SDK/service mocked tests, and 10 passing Docker custody mocked tests; the API typecheck also passed. The VM cases cover interruption during initialization, missing or malformed acknowledgements, excessive group registration, occupied groups, process-query failure, database-error masking, observed exit before pipe close, and managed invocation cleanup. These are mocked proofs of control flow. No live worker, engine, MCP or Docker shutdown has yet been qualified for this change, and no full qualification claim follows from these counts.

The finite bounds differ: Docker daemon cleanup can consume roughly 30–35 seconds across bounded commands, longer than the bridge's current close grace. A parent can therefore retain a fixture while a child is still completing cleanup. This conservative refusal is intentional until live evidence supports an orchestration adjustment; no bound was relaxed to manufacture a clean receipt. Group vacancy covers registered fresh engine groups and their inheriting children, not arbitrary daemonized descendants that escape the declared group. Signed packaged and live-engine verification remain required.
