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

- No qualifying packaged pass, model/provider call, live DB capture, push, merge, install, or daily-service stop has occurred in this continuation. Two narrow smoke attempts are recorded below; the second launched the private app and failed at renderer configuration. No subset is full qualification.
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


## Isolation checkpoint and audit corrections

- Local commit `3dfeb68cabff8122f580357ce876d9c37dfac592` contains the first isolation checkpoint. The guarded build completed and `codesign --verify --deep --strict apps/electron/dist/Rhythm.app` exited0; packaged API build identity matched that commit. No packaged launch occurred. Subsequent audit corrections require another commit/build before smoke.
- The dependency overlay initially retained `.vite` and `.vite-temp` symlinks to the main checkout's API dependency directory. Metadata and Vitest's writer establish a results-cache write outside qualification during the first full API run; exact sole attribution cannot be proved from metadata alone. The overlay links were moved to named receipts and replaced with private directories. The main cache target was left as observed. This is an isolation limitation; do not report that every main-checkout file was untouched. Main source and live service identities were unchanged in observed checks.
- Engine `--version` imports eagerly create HOME/XDG/temp directories. The first build inherited the operator HOME, so its probes could access those global directories; no claim of complete filesystem isolation is made for that build. Future builds use a private handoff HOME/XDG/temp environment, with operator HOME limited to the explicitly requested signing process. Harness probes now receive fixture HOME/XDG/engine-home/temp before executing the binary. The app/backend also validate the private temp directory and propagate TMPDIR/TMP/TEMP to descendants.
- Harness path regression:8expected failures before the fix (`harness-paths-fabt7bfw/check.log`) and8pass after (`harness-paths-f60pshao/check.log`). Electron fixture temp contract:35pass/4fail RED, then39pass GREEN. These are source checks, not packaged coexistence.
- The second full API diagnostic retained nonstandard XDG and engine-port overrides. Independent source review accounts for25failures beyond11baseline:17config suffix mocks,1test-local HOME/XDG_DATA mismatch,4default-engine-port expectations,3qualification marker transport mocks in the first run. Final runner leaves XDG/engine overrides unset, derives paths from private HOME, keeps explicit private DB/router/MCP files, and retains the live-port primitive guard. That guard intercepted ordinary-mode unit code attempting4096; no protected socket primitive was called.
- The outer window launcher now uses exec replacement, so interruption reaches the existing owned-child shutdown chain. Its clean environment and script bytes are included in coexistence provenance. Compiler caches and runner temporary files are handoff-private.
- Requested org live cases need an additional lifecycle audit: Vitest exit alone does not prove detached worker/engine exit. Do not grant cleanup or qualification credit based only on central4097–4100drain. No live/model run has occurred while this remains unresolved.


## Follow-up source checks and remaining permission question

- Web full suite after probe/temp correction:163pass/0fail (`web-unit-cwt_hjdx/check.log`). Electron full suite:674total,669pass/0fail/5existinggated skips (`electron-full-5cm7wkav/check.log`). Screenshot restored.
- Second complete API diagnostic at3df:1178files,966pass/12fail/200skip;9809tests,9349pass/34fail/426skip,633.25s (`api-vitest-a3i3rtzx/check.log`, preserved receipt `api-vitest-diagnostic-xdg.json`). Twenty-two failures are the known XDG/default-port runner contamination, eleven are baseline, and one is a new sandbox relay-child exit1. The live-port primitive guard blocked19attempts to4096 from unit code before any socket primitive.
- The relay child inherits NODE_OPTIONS pointing to the handoff guard, while its macOS sandbox permits only its worker root and Node program directory. Its ignored stderr prevents confirmation, but source review strongly suggests a blocked preload file read. Per PROMPT.md's stop-on-permission-denial rule, no rerun has occurred; user authorization was requested for copying the exact audited guard into the already-allowed fixture and capturing bounded redacted stderr. Patch is prepared only in handoff/relay-fixture-guard.patch and remains unapplied pending answer. No sandbox allowlist expansion or guard removal is proposed.
- Evaluation SDK/client shutdown mock regression25/25, worker/runtime/managed-execution VM tests33/33, Docker custody mocked tests10/10, and API compiler checks passed. Independent final integration review is in progress; no real Docker or evaluation process launch has occurred. External loan lifecycle policy7/7, sentinel7/7 and real-shell/fake-child paid/API loop10/10 passed. These are mock/structural source checks and made no model calls.
- New refine-skill semantic pair is authored and compiler-checked. It asserts exact original/changed loaded skill hashes, same-task score0→1, signed artifact provenance, five isolation controls and a closed100kshared budget across two paid arms. It has not been run. The existing eight live case assertions are retained.


## Evaluation lifecycle and final source freeze

- Evaluation-only SDK shutdown awaits initialization, a bounded exact-owned `/global/dispose` request, and exact child closure. Private fd4 records the detached engine groups before readiness and acknowledges shutdown; the trusted parent then observes group vacancy without signaling discovered PIDs. Ordinary SDK shutdown remains unchanged.
- Parent-owned pending lifecycle receipts are created before worker/bridge and Docker activity. The loan runner requires complete receipts before scrubbing; uncertainty retains fixture files and stops advancement. Managed invocation and vetting use an exact container ID, nonce label, name and mount identity, bounded daemon checks, and positive absence before marking complete. All Docker custody tests are mocked; real daemon compatibility is unverified. The bounded outer grace may conservatively stop before slow inner cleanup finishes; no timeout grants cleanup authority.
- Focused source evidence: SDK/client25pass (`evaluation-engine-shutdown-green.log`); worker/runtime/managed VM33pass (exact command in `worker-lifecycle-implementation-2026-11-02.md`); Docker10pass (`docker-custody-final-g2n9ydiq/check.log`). Docker creation-race RED and initial7failure RED are retained. API typechecks passed after the product changes.
- Engraph fixture teardown now waits on the exact spawned child handle and its close event, avoiding a signal to a recycled numeric PID. The all-packaged TypeScript check exited0 afterward (`final-packaged-tsc.log`).
- Corrected remaining API suite is running with only `org_evaluation_routed_relay.test.ts` excluded pending the permission answer. This is explicitly a partial rerun, not a full API pass. Known baseline failures remain separate from regressions.
- Read-only preflight again observed healthy daily API39728/engine39812 under app39450 with unchanged start times, and all4097–4100 sandbox listeners vacant. No packaged app has launched.

- Final web app/node, all-packaged, Electron and MCP TypeScript checks each exited0 (`handoff/final-static-mkmzmt5i/receipt.json`); API typecheck had already exited0 after the final product edits.

## Corrected API remainder result

- `python3 <handoff>/run-source-check.py api-vitest-except-relay` completed in586.95s:1179files (972pass/7fail/200skip),9844tests (9405pass/12fail/427skip),exit1. Log:`api-vitest-except-relay-yg0pi_qi/check.log`. It started at3df plus the frozen source subsequently committed as7acfd05d06; no product edits occurred during the run.
- Eleven failures match the documented baseline. The only additional failure is the pre-existing worker receipt-contract mock lacking the newly required `disposeEvaluationAsync` method. The actual runtime adapter, new SDK25 and Docker10 tests pass in the remainder run. A narrow mock-interface correction is pending, retaining all receipt assertions; the relay file remains excluded pending user authorization.
- Local checkpoint7acfd05d06 contains the final lifecycle/probe product changes. Both independent source reviews found no additional blocker to the first smoke after an exact-source rebuild. Staged GitNexus detected33files/61indexed symbols/1evaluation execution flow,medium risk; new symbol indexing limits remain. Nothing has been launched or qualified from this checkpoint.

- Receipt-contract mock correction: one async no-op interface method added; all existing outcome assertions retained. Focused guarded private-env Vitest1/1pass,exit0 (`worker-contract-focused-5i2vwxpb/check.log`). The remainder suite was not rerun after this test-only correction. Its19protected-port attempts were intercepted before the socket primitive. Final read-only daily health and process identities remained unchanged.

## First exact-source smoke attempt

- Guarded build at`e1231956dba03e3bd7fcecd028125fd1adffe1aa` completed exit0. Strict deep signature validation passed; packaged API identity and privately probed bundled engine version matchedHEAD. Receipt:`handoff/verified-build-e1231956db.json`. This is Developer ID sign-only, not notarized; no installed app was replaced.
- Exact command:`python3 <handoff>/run-window.py smoke`. It failed before Playwright or the app launched because `run_packaged_ai.mjs` required the current moving `mega/2026-09-29-consolidation` ref to be an ancestor of the signed source. That ref is now`d3b9bce8ee9d71805ad814b40dd689155ebaeda6`; shared merge-base is`a018589282e3a25cc778ecd244859742d758bdbb`. The handoff branch starts from the explicitly approved`e3ce7acd8dac2e0c0cef36e741c20336f0f4ff07`. This is a provenance-reference drift, not an app/runtime result or permission denial.
- Sentinel receipt:`handoff/evidence-e1231956db-smoke-UMNVLK/live-runtime.json`:command exited1 without a signal;3observations retained unchanged daily health/listener/ancestor identities; sandbox drained; no coexistence-pass receipt granted. Fixture/evidence retained.
- Sandbox ancestry fix is being limited to requiring the exact handoff baseline as ancestor, preserving the ordinary-mode guard and all source/signature/fixture assertions. It requires a regression test and another local commit/rebuild before the first app launch.

- Ancestry regression: full-runner VM RED2fail/6pass, GREEN8/8 (`ancestry-red-2tkzrd3p/check.log`, `ancestry-green-2ergym4_/check.log`). Foreign ancestry, dirty/untracked product source, invalid fixture/ports and no-model gate refusals remain covered. Independent read-only review found no guard weakening. No app/engine/model was executed by these mocked checks. Last guarded build phase peak was6,626,558,824bytes within the unchanged10GiB cap.

## Second smoke: renderer sandbox-origin wiring

- Exact-source guarded build and strict signature check at`148e08cdb0ad9c7c47e244f8620d89cdcadea849` passed; checkout was clean. The corrected runner passed ancestry and launched the packaged owner-identity test.
- The test failed before the signed-in account assertion: the renderer's `createLiveGateway` recognized only the original trusted fixture origin4001, so the validated4098production-base fixture grant fell into the ordinary remote-HTTPS validator. Evidence:`handoff/evidence-148e08cdb0-smoke-PYiSyL/smoke.log` plus captured screenshot/trace. This is a product fixture-wiring failure, not a permission denial.
- Sentinel retained25health/listener/ancestor observations, unchanged daily Rhythm identities, owned command exit1 without supervisor signal, and positive sandbox-port drain. No coexistence pass was granted, no model calls occurred, and the screenshot fixture was restored by the wrapper.
- Read-only source review traced the existing trusted grant: exact-build actor validation in Electron main, document-owned IPC, frozen preload value, and native-only forwarding in main.tsx. The correction is limited to exact4098API/4097engine plus matching grant and production base. Normal remoteHTTPS and authorization behavior remain unchanged. GitNexus createLiveGateway LOW,4upstream/1direct/0indexedprocesses.

- Renderer regression: RED1fail/15pass reproduces the exact HTTPS startup error; GREEN16new plus3coordinator cases=19/19 (`gateway-green-kvmz82x4/check.log`). API/web/all-packaged and Electron typechecks exited0. Independent source review found no widened grant or header boundary.
- Full web unit rerun after the gateway fix passed187/187,0fail/0skip, including the8ancestry cases. A second full run after dependency-overlay adjustment also passed187/187 (`web-unit-0t4348qg/check.log`; first:`web-unit-8o11hc4c/check.log`). No renderer/live behavior is claimed from source tests.
- Root/web dependency links still exposed default shared cache paths, so a read-only owning-code/metadata audit was performed. Vite5.4.21 uses the qualification config's `.vite` directory and adjacent config temp bundle; those private cache writes were observed. Main web `.vite-temp` was empty with October21timestamps, and root Vitest results also had October21timestamps. No additional shared-cache write is evidenced; this does not undo the separate earlier API-cache incident.
- Qualification-only root/web dependency overlays now preserve the original links and installed package/executable targets while providing private `.vite`, `.vite-temp`, `.cache` and `.bin` directories. Receipt:`handoff/root-web-cache-overlay.json`. Main cache targets were not changed. The guarded build watches these private caches plus checkout web `.vite` without changing the10GiB cap.

## Coexistence smoke passed at d570442378

- Renderer fix committed as`d570442378da76debf639ade27c317eef080a195`; guarded exact-source build completed exit0 and strict Developer ID signature/source identity checks passed. Bundle digest:`9ce50ec4cbd8e53115fcc2a6472019c35e37e7fb98041083eebb13653f75727c`.
- `python3 <handoff>/run-window.py smoke`:1passed,0failed,0skipped,21.5s; retained evidence:`handoff/evidence-d570442378-smoke-Ijkk7H/`. Sentinel window01:02:25–01:02:53UTC on2026-11-03 (Nov2local) recorded24healthy observations with unchanged daily API39728,engine39812,app39450 and ancestry. Exact owned command exited0 with no supervisor signal and all sandbox ports drained.
- Matching coexistence receipt:`handoff/coexistence-d570442378da76debf639ade27c317eef080a195.json`; supervision digest:`77b91f48b6ef85b0d312c5072922d31ef5cb92b442ac40bc354f83e465abe877`. This proves only the diagnostic owner-identity coexistence smoke, not native Dayflow, paid behavior, evaluation teardown or full qualification.
- The full no-model suite has now started against the same committed signed source. No paid/model or live owner snapshot call has occurred. Repo source is frozen while it runs; reviewer agents are preparing clause mappings and read-only failure triage.

## First full sandbox no-model window at d570442378

- Exact command: `python3 <handoff>/run-window.py no-model`. Full unfiltered no-model tier: **301 tests; 212 passed, 88 failed, 1 skipped, 0 flaky**, 30.9 minutes. Fresh JSON start `2026-11-03T01:04:13.532Z`; evidence `handoff/evidence-d570442378-no-model-im5CJl/ai-behavior.json`. This is a failed full qualification run, not a subset pass.
- The 88 failures comprise 33 explicit inventory markers and 55 non-marker failures. Terminal-error review reconciled the 55: 34 shared stale-log readers, 2 direct stale-log readers, 1 MP4 cache-path mismatch, 2 pinned Colony scanner defects, 1 post-restart Settings request stall, 1 Hermes sign-out cancellation audit, 7 native Dayflow refusals, 1 external Dayflow Open refusal, 1 invalid-artifact fixture prerequisite, 1 real credential/OAuth prerequisite, 1 Linux prerequisite, 1 mobile prerequisite and 2 separate relay-loopback prerequisites. Detailed map: `handoff/no-model-d570442378-terminal-classifications.json`. Transient failed polling samples were not treated as terminal causes.
- One explicit skip: `packaged-ai-gap-tools.spec.ts:3`, unavailable real host cannot create a pinned dead shortcut. No skipped or prerequisite-only case receives coverage credit.
- Guardian interval `2026-11-03T01:04:10.131Z`–`01:35:13.365Z`: 1,573 successful health snapshots; all recorded listener+ancestor identities exactly equal. Daily app 39450 / API 39728 / engine 39812 unchanged, 4002 empty. Owned command exited 1 without a supervisor signal; child closure and all sandbox-port drain positively confirmed. Guardian status is `failed` because the test command failed, not a successful qualification receipt. Screenshot restored.
- Passing controlled cases include signed Colony artifact corruption/refusal/retry and identity-bound profile state; Dayflow installed artifact validation/refusal and consent/import safeguards. They do not prove native attachment, external launch, real provider/OAuth, paid behavior, or installed release. Org reviewer has five specific fresh no-model passes only; see `handoff/org-reviewer-current-evidence-d570442378.md`.
- No paid/model call or owner snapshot capture occurred. No unexpected actual permission/classifier denial was found in this window's reviewed terminal errors. The separate API relay preload permission question remains pending and its patch unapplied.

## Confirmed harness repairs and capture custody

- Shared and direct log readers now use the harness-owned `PACKAGED_LOG_PATH`; the MP4 assertion uses the API's validated fixture temp directory, retaining byte/key/hash and decoded-media assertions plus exact-owned cleanup. Source impact is LOW for indexed log helpers; anonymous test callbacks are unindexed/UNKNOWN and were inspected directly.
- Pure log regression reproduces original bug: 3 fail / 1 ordinary-control pass (`handoff/companion-log-red-3kxulxka/check.log`). Adopted top-level test is discovered by the full web command. After path repairs and the added separate Dayflow status-only disappearance case: **191/191 web unit tests passed**, 0 fail / 0 skip (`handoff/web-unit-_re33u3d/check.log`); all-packaged typecheck exited 0 (`handoff/post-window-types-74v5xtkw/check.log`). No repaired packaged case has rerun yet. The original positive Dayflow Open case and its assertions remain intact.
- Owner snapshot orchestration now accepts an explicit private owner request, precreates exact capture custody, validates fixture owner 1, runs only the fixed 100k actual-snapshot case through the loan runner, and requires exact child closure plus confirmed loan scrub before deleting only the capture's expected files/root. It never prints snapshot payload or owner input. Capture CLI optional custody argument and external runner were reviewed; 21 sealed mocked lifecycle/ownership cases passed in `handoff/snapshot-custody-mocks-9svtbrvl/`. Applied bytes match the tested candidate except a module docstring. Python AST/bash/node syntax checks passed. No real capture or loan has run. New supervision bytes require fresh coexistence smoke after the next committed build.
- Colony source repair is blocked on recoverable exact source: public HTTPS fetch with all credential helpers disabled returned `upload-pack: not our ref a1f113340e643c50325ac1c1e0fc1ed0ed2e066b`. This is missing source identity, not a permission/authentication denial. The recovered input contains built artifacts only, and targeted prior-transcript pointers identify only the same source-less recovered root. No artifact bytes or pin were altered. User was asked for an intact checkout/Git bundle path; independent work continues.

## Integrated anchor and sign-out regressions

- The research magazine now refreshes an existing document through its established reload path when a valid section anchor is followed. Actual-component RED: three failures; GREEN: six passes. Ordinary cached selection, first-open count, state-only updates, old bridge closure and missing artifacts remain checked. Evidence: `handoff/anchor-return-checks/{red.log,green.log,checks.json}`. The paid research spec additionally checks selected-section Ask, the same frozen discussion/context, unchanged messages/state/revisions, and real visible anchor return without submitting another turn. It has not run.
- Hermes sign-out audit now seals an inode-bound, prefix-digested byte interval only after the exact old shell and captured guest pages close, before reconnect/new sign-in. Only the pinned prepare-disposal stack is allowed inside that interval. Empty captures, missing closure, replacement/rewrite and errors from the new identity fail. Actual-module RED had four failures; final GREEN passed 21/21, including a final pathname-rotation control. Evidence: `handoff/hermes-audit-green-nkbvw_2q/test.log`. Independent source reviews found no actionable blocker in either repair.
- The invalid-Dayflow placeholder now uses a private APFS clone, proves the valid candidate first, changes one sealed resource, then retains the original status/UI/Open refusal and no-new-process assertions. Cleanup checks the exact clone identity. A separate status-only disappearance test does not grant native Open coverage. Both await packaged execution.
- Integrated command `python3 <handoff>/run-source-check.py web-unit` exited 0: **218 tests, 218 passed, zero failures/cancellations/skips** (`handoff/web-unit-7lo_kkyo/check.log`). The all-packaged and web app TypeScript commands both exited 0 (`handoff/integrated-types-umtivb9b/receipt.json`). Source is d570 plus the reviewed repairs; no packaged result is claimed from these checks.
- Updated sentinel mocked regressions passed 7/7 after the snapshot helper entered its supervision digest (`handoff/snapshot-sentinel-regression-ayadxyet/check.log`). The API remainder is rerunning after the receipt-mock correction, still excluding the pending relay permission case.

- Staged GitNexus detection exited 0: 17 files, 24 indexed symbols, zero indexed processes, LOW aggregate risk. New helpers and anonymous callbacks remain indexing limitations; direct diff review confirmed the intended runtime/test/capture scope. Receipt: `handoff/integrated-d570-impact.json`.

## Second corrected API remainder and fixture lifecycle correction

- `python3 <handoff>/run-source-check.py api-vitest-except-relay` finished in 561.90 seconds, exit 1: 1,179 files (972 passed, 7 failed, 200 skipped); 9,844 tests (9,405 passed, 12 failed, 427 skipped). Evidence: `handoff/api-vitest-except-relay-gfoftwzc/check.log`. The relay file remains excluded pending the separate guard-preload permission answer; this is not a full API pass.
- Eleven failures are the documented baseline. The earlier receipt-contract mock now passes. The additional failure is `research_projects_local_owner.test.ts`, empty pairing → HTTP 401: fetch received zero response bytes and `UND_ERR_SOCKET: other side closed`, before any observed handled-UNAUTHORIZED route entry. The unchanged focused file then passed 3/3 (`handoff/research-owner-diagnostic-u2k56x93/check.log`). No production ownership regression or permission denial was established; exact port reuse or cross-family collision was not recorded.
- Source review found concrete fixture lifecycle gaps: wildcard `listen(0)`, unread response and unawaited close. The fixture now reuses the existing `startTestServer` helper, already used by the adjacent Cookbook owner tests. That helper binds IPv4 loopback, disables pooled keep-alive, waits for listening and closes only its own connections/server. The response body is consumed, all three status assertions are retained, and teardown is awaited. GitNexus `start` was unindexed/UNKNOWN; direct source shows one parameterized-test caller. No production route/helper changed, and no retry or status relaxation was added.

- Corrected Research Projects plus adjacent Cookbook owner cases passed 6/6, exit 0 (`handoff/research-owner-corrected-stvfaajq/check.log`). API TypeScript exited 0 (`handoff/api-tsc-7h9brjwi/check.log`). The failed aggregate is retained; no aggregate pass is inferred from this focused rerun.

- Final staged GitNexus detection after the owner-fixture and ledger changes: 23 files, 32 indexed symbols, zero indexed processes, LOW aggregate risk; exit 0. Index limitations remain. All staged diffs passed whitespace checks. No aggregate/native/paid qualification is claimed.
