---
date: 2026-10-26
repo: Rhythm
branch: test/feature-playwright-2026-10-19
pr: null
issues: []
status: seven full windows plus two short windows; revise passes; journey passes every behavior step and failed only its own cleanup (fixed)
tags: [run, rhythm, playwright, org-reviewer, qualification]
index: "[[Rhythm]]"
---

# AI qualification: final packaged windows and failure repair (2026-10-24 to 2026-10-26)

This run continues `2026-10-23-ai-qualification-orchestration.md`. Work moved from the reaped `/private/tmp` worktree to `~/Documents/Codex/rhythm-qualification/checkout`.

- The orchestrator was Claude.
- Opus subagents did diagnosis and repairs, each owning disjoint files.
- Each packaged window paused `com.ajhochhalter.rhythm-web-host` with the operator's approval and restored it on exit; the host was healthy after every window.
- No push, PR, merge, install, release or production write.

## Windows

| Revision | No-model (pass / fail, of which UNVERIFIED markers) | OpenAI specs | Anthropic org-eval | Live cases |
|---|---|---|---|---|
| `476e72ed67` | 76 / 113 (78) | 8 / 11 | 0 / 3 | 8 / 8 |
| `59ce665175` | 81 / 108 (85) | 9 / 11 | 0 / 3 | 8 / 8 |
| `763e1d54c7` | 94 / 95 (78) | 10 / 11 | 1 / 3 | 8 / 8 |
| `d3041bd4a3` | 94 / 95 (78) | 11 / 11 | 1 / 3 | 8 / 8 |
| `a432c89996` | 95 / 93 (77) | 10 / 11 (conversation:211 audit 404) | 1 / 3 | 8 / 8 |
| `5a94526db8` | 95 / 93 (77) | **11 / 11** | 1 / 3 (journey and revise reach their final step) | 0 / 8 (provider HTTP 429 ×5, sandbox no-signal ×3) |
| `fdc34a95df` | 95 / 93 (77) | **11 / 11** | 1 / 3 (journey: spec budget; revise: composed proposal failed re-execution) | **8 / 8** |

Each window:
- ran one `run_packaged_ai.mjs --project=no-model` qualification;
- ran one fresh 10-minute loan per paid spec, with the fixture scrubbed `--evidence-captured` after each;
- captured a fresh read-only owner snapshot for actual-snapshot and deleted it after use;
- ran all 8 gated live org-evaluation cases.

Hermes OpenAI Luna stays unrun because it needs the unreviewed static-key launcher.

Evidence directories:
- `~/Documents/Codex/rhythm-qualification/evidence-476e72ed67-final`
- `~/Documents/Codex/rhythm-qualification/evidence-59ce665175-rerun`
- `~/Documents/Codex/rhythm-qualification/evidence-763e1d54c7-rerun`
- `~/Documents/Codex/rhythm-qualification/evidence-d3041bd4a3-rerun`
- `~/Documents/Codex/rhythm-qualification/evidence-a432c89996-rerun`
- `~/Documents/Codex/rhythm-qualification/evidence-5a94526db8-rerun`
- `~/Documents/Codex/rhythm-qualification/evidence-fdc34a95df-rerun`
- `~/Documents/Codex/rhythm-qualification/evidence-ca73eb93f8-short` (journey and revise only)
- `~/Documents/Codex/rhythm-qualification/evidence-d595de101d-short` (journey and revise only)

## Defects found and fixed

| Commit | Defect | How it was found |
|---|---|---|
| `0b95e51fe9` | `session.command` sent no directory/agent/model: the engine used its own cwd and default agent, skipped profile/Dayflow/model refusals, and an SDK error left the client waiting | gap-automation `/command` never replied; now passes |
| `77241372c0` | A bounded reviewer batch over 23 KB dropped every profile/schedule summary, so the model guessed `targetRevision` and the cycle aborted | actual-snapshot inconclusive "target revision changed" |
| `8c792d670a` | Generated alternatives could switch `configPatch.field` (to a nonexistent model); composition trusted model-copied evidence ids | journey/revise children inconclusive |
| `1518698c14` | An unknown `goalId` (a one-character model typo) returned "held; do not retry", stopping the run permanently | coordinator two-goal |
| `363dced7c6` | Colony list connection was lost when a persisted selection was missing, or after a lost 3D scene's deferred disconnect | colony-sources, COLONY-05 |
| `a112b78aa0` | Engine title generation ran concurrently with the first answer through the provider guard (one current frame per session, bound to the runner generation); the answer's frame replaced the title's, which was held `proof_unavailable` and silently dropped | intermittent placeholder titles; session-autoname now passes |
| `c6fbe5c95c` | Composition relied on the model copying fragment bytes exactly; variants of one prompt share sentences | revise "portion does not match source change bytes" |
| `71dacf8b0f` | The embedded Hermes host's `safeStorage` call blocked the main thread forever in macOS "Keychain Not Found" UI under a qualification fixture HOME | every Hermes test froze; the main-thread sample showed `SecItemAdd → AuthorizationCopyRights` |

## Harness repairs

- **`59ce665175`:**
  - Teardown waits for the runtime ports and force-kills only descendants of this app, so one failure no longer cascades into "ports in use" for the next tests.
  - Once-per-launch full engine readiness, because first engine reconciliation took 16–58 s.
  - Gallery hashing.
  - Porcelain whitespace in the sessions spec.
  - Exact allow for an inconclusive Reviewer cycle's scheduler error.
- **`763e1d54c7`:**
  - Hermes failure diagnostics: process-tree `sample`s plus guest boot state.
  - actual-snapshot seeds before the worker launches the app (a regression from the readiness fixture).
  - Gallery hashes the Blob handed to `createObjectURL`, because CSP blocks a `blob:` fetch.
  - Exact allow for the deliberately denied Colony IPC.
  - Memory/sessions navigation.
  - The autoname spec records stream leases.

- **`ec6dbf6b6a`, `d3041bd4a3`, `b318f7731a`:**
  - COLONY-05 Back to list only in the narrow layout.
  - The router D2 race preloads modules: a cold import took ~57 ms against a 25 ms race.
  - The org-eval deterministic fixture grants the root `mcp_dispatch` plus the held-out key and denies `task`. Its `{"*":"deny"}` seed made both arms delegate the held-out read to a child, so final validation had no root evidence.
  - The settings spec reads only the reloaded document's catalog.

## Gap inventory

`a432c89996` reconciles `2026-10-20-ai-feature-test-inventory.json` with the d3041bd4a3 evidence:
- 1 row retired: `commands-and-managed-playbooks`.
- 17 rows narrowed to exactly what is unproven.
- Open rows go from 78 to 77.

Each change cites its passing test. Ledger section: `2026-10-23-coverage-ledger.md` → "d3041bd4a3 reconciliation".

## Checks (source, at `763e1d54c7`)

- **API:** 9,329 pass, 11 fail. The failure set is identical to the pre-change baseline: 7 fail on HEAD as well, plus the date-dependent `memory_vault_log`.
- **Electron:** 596 / 596.
- **Typechecks:** web, all packaged specs and harness, Electron, API and MCP are clean.
- **Web unit + harness:** pass.

Later source checks:
- **Engine session suite:** 471 pass (at `a112b78aa0`).
- **org-eval vitest:** 271 pass.
- **Router turn_routing:** 7/7.

## Window 6 (`5a94526db8`)

- **Confirmed:**
  - The conversation 404 fix: all 11 OpenAI specs pass.
  - The composition correction: revise now completes with a qualified replacement proposal.
  - The no-model tier is unchanged at 95.
- **journey:** passed every evaluation stage (diagnosis, qualification, human approval) for the first time. The post-approval real session then produced no assistant output within 60 s (23:05:54–23:06:55). No error was logged, but provider HTTP 429s followed in the live cases.
- **revise:** passed every behavior assertion and failed only its final job count. The spec's own seeded evaluation is created after its `jobsBefore` snapshot, so it was counted as new; this is fixed in the spec.
- **Live cases:** 0 / 8. Five failed with "Provider returned HTTP 429" and three with sandbox "no-signal" exit at the same stage. They passed in all five earlier windows, so this reads as provider quota exhaustion after six windows of real-model runs, not a code change.

## Window 7 (`fdc34a95df`, 2026-10-27)

Provider quota had recovered. OpenAI 11 / 11, live cases 8 / 8, actual-snapshot passes, no-model unchanged at 95.

- **journey:** inconclusive, "Whole-run evaluation token budget limit reached". The spec lowers the budget to 100k. Each provider call reserves its input bytes plus its max output (`org_evaluation_provider_gate.ts` `reservedTokens`), about 29k late in a run, against 65k of exploration budget. Window 6 finished with 32,049 exploration tokens left; window 7 had settled 36,041 and its next reservation was refused. The product enforced the budget correctly; the spec budget left one call of headroom. The spec now uses 200k and records the evaluation detail before asserting.
- **revise:** the revision child was inconclusive with "Composed proposal did not pass safe execution". The real model's composed change did not score 1 on every probe when re-executed. The run kept no per-candidate scores, so the cause (a bad merge or model variance) cannot be told apart. The spec now attaches every candidate's change and probe scores when the child does not qualify.
- Both spec changes are typechecked, not yet packaged-confirmed.

## Short window (`ca73eb93f8`, journey and revise only)

- **journey:** the 200k budget held. The evaluation qualified and passed human approval, then the post-approval check read empty output, as in window 6. Root cause is a spec bug: it kept messages with `role === 'assistant'`, but stored agent-session roles are `input` / `output` / `system`, so it could never see a reply. The rate-limiting explanation recorded for window 6 was wrong. The spec now reads `output` rows, like the other passing specs.
- **revise:** the new per-candidate scores showed the composition was byte-identical to variant 1, and every candidate scored 1 on `tool-request` and 0 on `arbitrary-question`. The Reviewer's case required `READY-2753178d4e39` and excluded `"4"`, which the required token itself contains, so no candidate could ever pass. This is a product defect in `scoreEvaluationExecution`: forbidden terms are now checked against the output with required tokens removed. `READY-…` passes and `READY-… 4` still fails. A new runtime test fails without the fix. Org-eval vitest: 273 pass. API typecheck is clean.

## Second short window (`d595de101d`)

- **revise: passes.** This confirms the scoring fix.
- **journey:** every behavior step passed (evidence `status: qualified-approved-used`). Qualification, human approval and a fresh post-approval session all worked, and the changed profile replied `READY-…`. Only the spec's own fixture cleanup failed, with "FOREIGN KEY constraint failed". Approving an agent-config proposal starts post-apply monitoring, whose `agent_org_post_apply_events` row references the proposal. The cleanup now deletes that owned row first. An in-memory reproduction fails in the old order and passes in the new one. This is not yet packaged-confirmed.

## After window 5 (source-verified, not yet packaged-confirmed)

- **conversation:211 404:** the stream bridge falls back to the engine `ses_` id for an engine session with no local row. The web store reloaded `detail()` on that id when it went idle, and the API logged a 404. The store now skips engine ids. A new E21 test fails without the fix.
- **revise:** the composer claimed a retained fragment that is absent from its own composed value. Composition now gets one bounded correction with the exact rule, then fails as before. A new coordinator test fails without the fix.
- **journey:** the Reviewer made no diagnosis in a 3.7 s `completed_no_op` run. The fixture DB and engine log were scrubbed, so the cause can't be recovered. The spec now attaches the Reviewer run and transcript on this failure.

## Remaining

- **Gap markers:** 77 open gap rows remain. These need disposable or native fixtures, or are not automatable here: native Dayflow, mobile/device, account switching, and elapsed TTLs.
- **Deliberate UNVERIFIED cases:** 15 in-test UNVERIFIED cases need disposable primary/run databases or native dialogs.
- **Dayflow artifact validation:** fails on this Mac (spctl / Code Signing subsystem); environment.
- **Hermes OpenAI Luna:** unrun, because it needs the unreviewed static-key launcher.
- **Held-out tool reachability:** a deny-all profile cannot reach the held-out tool. This is a product follow-up.
- **E21-c4:** a stale contract test, outside the qualification suites.

