---
date: 2026-11-02
repo: Rhythm
branch: test/feature-playwright-2026-10-19
pr: null
issues: []
status: unverified
tags: [run, rhythm]
index: "[[Rhythm]]"
---

# Sandbox qualification continuation (in progress)

## Files

- Follow `docs/ai/plans/2026-11-02-sandbox-qualification.md`; exact external handoff is under `~/Documents/Codex/rhythm-qualification/handoff-2026-11-02/`.
- Fixture-only runtime port resolver, Electron child routing and global-effect guards; harness/runner migration in progress.
- New executable contracts: `qualification-sandbox-ports.test.mjs`, `qualification-coexistence.test.mjs`; central record `docs/ai/contracts/qualification-sandbox.json`.
- New local GitNexus index excludes environment files, linked dependencies, generated dist, and the explicitly forbidden credential-helper source. No live checkout index was changed.

## Checks

At original HEAD `e3ce7acd8d` plus the pending isolation patch:

- `node --experimental-vm-modules --test apps/electron/test/qualification-sandbox-ports.test.mjs`: RED 2 pass / 19 assertion failures, then with implementation all 21 pass. Combined with `qualification-relay-loopback.test.mjs`: 24 pass / 0 fail / 0 skip. Captured in handoff `qualification-sandbox-ports-{red,green}.log`.
- `cd apps/electron && node --experimental-vm-modules --test test/qualification-coexistence.test.mjs test/main-runtime.test.mjs test/post-m1-phase-7-native-notifications.test.mjs`: 15 pass, 0 skips. Coexistence contract initially 5 expected RED failures, plus mutation-proof of completion/permission notification guard. These execute real modules with mocked OS boundaries; they do not prove packaged coexistence.
- `cd apps/web && npx --no-install tsc -p <handoff>/tsconfig.allpackaged.json`: initially TS2367 at `agent_runner.ts:1354`; same command exits 0 after dependency-resolution repair. See `packaged-tsc-after-sdk.log`.
- Read-only live `/health` returned `status:ok`; API PID 39728 and engine PID 39812 observed, gateway 4002 had no listener. No live listener was bound or signaled.
- GitNexus upstream: `buildEnvironment` LOW, direct caller AgentServerService; AgentServerService LOW, 4 direct importers; relay parser LOW, one direct caller. Authority reader CRITICAL, 4 direct callers/15 total dependents; its validation code was preserved. Zero indexed processes for these results; this is a graph limit, not a proof of zero behavioral risk.

## Notes

- No packaged app, model/provider call, live DB capture, push, merge, install, or service stop has occurred in this continuation. No subset is full qualification.
- Typecheck failure was dependency drift: qualification API node_modules resolved the main checkout's different vendored SDK via a relative link. A reversible handoff-local overlay retains the same installed dependency packages and selects this checkout's SDK; no packages installed, shared targets changed, assertions weakened, or product behavior changed for this repair. Original node_modules symlink and overlay receipt are preserved in the handoff.
- Native Dayflow service attachment remains unqualified; OS notification and external app launch paths are now actor-gated. Existing Dayflow Open expectations cannot count as real launch coverage under coexistence.
- User approved available Codex subagents instead of unavailable Opus. Their common brief is updated. Persistent scripts/config/evidence stay in handoff; private disposable fixture runtime roots retain their pre-existing `/private/tmp` authority checks.
- The user authorized compiler/test-runner use only of the expressly forbidden credential helper. Its contents have not been inspected or printed. The common brief records this exception.
- Remaining handoff stages: finish port/harness/runner isolation; full static/source checks; commit and guarded exact-source signed build; coexistence smoke; all requested windows; real-failure triage; clause reconciliation; paired improvement proof; final state/decision record.

## Source verification update

- Full web `npm run test:unit`: 145/145 initially; rerun after strict listener/process custody changes155/155 exited0 (`web-unit-943jjds4/check.log`). Private HOME/XDG and explicit DB/router/MCP paths; selected Vite SSR tests disable environment-file loading and HMR sockets.
- Full Electron `npm test`: 669 tests, 664 pass, 0 fail, 5 pre-existing native/integration gates skipped (`electron-full-6rn4v_v4/check.log`). It launches source Electron smoke only, with private userData and no native resource directory; auth/runtime startup is suppressed. The tracked screenshot was restored. An initial runner forced Hermes disabled and caused15 failures/16 cancellations in mocked host controls; removing that incorrect runner override restored the full suite without product/test assertion changes.
- API typecheck `node node_modules/typescript/bin/tsc --noEmit -p .`: exit0 (`api-tsc-fp6ikshm/check.log`). Electron and all-packaged typechecks exit0 after actor-port narrowing and harness typing adjustments. Web app/node and MCP typechecks also exited0 earlier.
- Isolation contract final:34 port/environment cases,9 global coexistence cases,5 native boundary cases,16 actual-service transport cases,5 owned-child signal cases; all pass. Native tests remain mocks, not native qualification. Initial port RED19 failures, global RED5, native RED3, backend RED7, Engraph RED2 and harness custody RED9 are retained in handoff logs.
- Combined isolation/fixture/legacy focused regression command earlier:118pass,0fail,3optional skips (`isolation-regressions.log`). These are a subset and are not full qualification.
- Full API Vitest started with clean HOME/XDG, envFile:false, SQLite fixture setup and2workers. Initial explicit sandbox marker caused normal-mode mock clients without bound transports to fail; retain its full result, then use a tested external Node network guard rejecting live-port connects/listens before the primitive instead of globally changing test semantics. No assertions are weakened for this environment correction.
- Org journey and live evaluator caps were previously200k/1.5m; actual paid settings are being bounded at100k. Fresh shipped default assertions remain distinct from paid test overrides. No paid call has occurred.
- Persistent source-check launcher and empty npm configs live in handoff. Initial shared `/dev/null` npm user/global config was rejected by npm itself before tests; distinct empty files resolved it. This was not a permission/classifier denial.

## Current product decisions

See the new2026-11-02 decisions for synthetic port/environment authority, native global-effect refusal and unowned engine fallback. Fourteen additional decision files reconcile the16 historical fixes since2026-10-28. None of these documents claims a new packaged or live evaluation pass.

- Pre-commit GitNexus detect_changes(all) reported59files/90symbols,0indexed processes,LOW aggregate risk. Scope matches runtime/harness/test/docs changes; new symbols and anonymous callbacks remain index limitations. Individual high/critical authority impacts were disclosed before bounded edits.
