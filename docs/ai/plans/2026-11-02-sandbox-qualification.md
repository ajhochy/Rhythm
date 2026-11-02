# Sandbox qualification continuation

## Intent and constraints

Continue the exact 2026-11-02 handoff against the local qualification branch while the operator's Rhythm remains healthy and untouched. Implement fixture-only isolation, prove coexistence, then qualify and repair the requested tiers, reconcile asserted coverage, and extend paired improvement evaluations.

Scope: qualification checkout, persistent handoff tools/evidence, synthetic fixture runtimes and authorized owner-scoped org snapshot. No push, merge, install, live-data reads (except the authorized snapshot), live-port bind/signal, service bootout, credential inspection, security-setting changes, or model-budget increase. Use the existing 10 GiB guard. Local commits retain the handoff's requested trailer.

The principal tension is full packaged behavior versus machine-global integrations. The smallest proof is one no-model packaged spec plus read-only live health/process monitoring after all startup effects have been audited. Any unresolved global interaction blocks launch; source checks can continue.

## Clarification interview

The supplied PROMPT.md specifies observable outcomes, boundaries, sequencing, and exclusions; no repeated permission questions are needed. The user explicitly approved available Codex subagents instead of unavailable Opus agents. Other listed product decisions remain deferred.

## Ordered work

| Order | Task | Files | Acceptance / verification | Depends on |
| --- | --- | --- | --- | --- |
| 1 | Audit and plan isolation | Electron runtime, fixture, harness, loan runner | Every port, child, global socket/store/handler classified; blockers documented | none |
| 2 | Synthetic-only ports | shared qualification port resolver; agent-server; main; fixture | Red-before-green unit tests: normal launch retains defaults, valid synthetic manifest selects 4098/4097/4099/4100, invalid overrides fail closed | 1, GitNexus impact |
| 3 | Harness and runner ports | packaged specs/helpers, tools/testing, handoff scripts, loan runner | All live-port literals audited; runner refuses occupied sandbox ports; no live-port probes or service manipulation | 2 |
| 4 | Static checks and build | existing package checks; signed build | Report each required command and actual result, baseline distinguished; identity matches committed HEAD; signature verifies | 2–3 |
| 5 | Coexistence smoke | one no-model spec, sandbox-window.sh | Fixture app starts/cleans up on sandbox ports, live health stays good and original process identities persist; global effects isolated | 1–4 |
| 6 | Qualification windows and repair | no-model, diagnostic relay, paid, org evaluation | Run every requested item, triage non-markers, regression-test each product fix, commit/build/rerun | 5 |
| 7 | Coverage and improvement proof | inventory, ledger, kind coverage | Clause-level independent review; paid clauses have paid evidence; paired evaluations remain within cap | 6 |
| 8 | Durable record | run/state/decision docs | Exact tier counts, failures, uncovered reasons, deferred user decisions, no subset called full qualification | all |

## Current checklist

- [x] Read exact handoff and qualification checkout instructions; confirm clean e3ce7acd8d.
- [x] Record intent, scope, acceptance, dependencies, and safety constraints.
- [x] Update common brief; dispatch disjoint read-only audits.
- [ ] Complete isolation audit and GitNexus impact.
- [x] Write failing isolation acceptance tests and contract.
- [ ] Implement fixture/runtime/harness isolation and sandbox window.
- [ ] Run static checks; commit and guarded signed build.
- [ ] Prove coexistence before any suite.
- [ ] Run requested windows and repair real failures.
- [ ] Reconcile all coverage clauses and paired improvement evidence.
- [ ] Finalize run, state, and decision records.

## Prior art and known uncertainties

Reuse qualificationRelayLoopback and the private exact-build synthetic actor authority; reuse tools/dev/sandbox.sh port assignments and fail-closed lifecycle. Existing fixture validators intentionally require disposable runtime roots under /private/tmp; persistent scripts, configs, and captured evidence belong in the handoff folder. Resolve runtime path handling without weakening ownership checks. Current state has been rewritten for this continuation. A local GitNexus index excludes the forbidden credential helper and environment files; impact analysis and its graph limits are recorded. Global Open Design and loan-runner default-port probes are audit targets. No launch is authorized until coexistence safety is demonstrated by source and tests.
