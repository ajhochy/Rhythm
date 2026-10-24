---
date: 2026-10-23
repo: Rhythm
branch: test/feature-playwright-2026-10-19
pr: null
issues: []
status: source-verified; local build and packaged/live qualification pending
tags: [run, rhythm, playwright, org-reviewer, qualification]
index: "[[Rhythm]]"
---

# AI feature qualification: Claude orchestrator with Codex Terra workers

The task worktree `/private/tmp/rhythm-feature-playwright-2026-10-19` was fast-forwarded to mega `a018589282`.

Claude Code orchestrated parallel `codex exec -m gpt-5.6-terra` agents, each owning disjoint files in that one shared checkout:
- 4 read-only auditors;
- 11 + 9 + 3 + 7 + 5 + 5 implementers, across waves and repair rounds;
- 3 + 5 + 4 + 4 + 1 independent read-only reviewers.

No push, PR, merge, install, release or production write. The operator's live Rhythm, from the `eager-star` worktree on ports 4001/4096, was not touched.

## Ledger

`docs/ai/plans/2026-10-23-coverage-ledger.md` (raw audit JSON in `2026-10-23-coverage-audit/`) covers about 130 behaviors. Static verdicts at `a018589282`:
- improvement system: 0 covered, 18 partial, 7 missing assertion, 11 missing product;
- chat/router/Coordinator: 5 covered, 17 partial, 10 missing assertion, 3 missing product, 2 native-only;
- memory/skills/research: 8 covered, 14 partial, 8 missing assertion, 1 missing product;
- Dayflow/Hermes/Bot Crossing: 0 covered, 15 partial, 8 missing assertion, 1 missing product, 1 native-only.

All four brief leads were confirmed: journey 2-field settings; mixed model-flag suite; zero-diagnosis scan counted as a pass; delegation/scope/external adoption incomplete. 78 generated gap markers remain.

## Commits

| SHA | Content |
|---|---|
| `3cbab54467` | `computeNextRun` extracted to `schedule_next_run.ts` (fixed a config-doctor contract regression caused by importing the whole scheduler) |
| `f8f8886248` | Transcript byte bounds (only when over budget) + Flutter cursor; MCP reader paging/limits; web seq ordering (RED 3/3 on HEAD) |
| `c662d7ee92` | Org evaluation evidence integrity for all kinds (see commit body) |
| `6fa0e38fcf` | Revise flow; gallery media errors |
| `3b4196f66a` | Bot Crossing owned-session verification |
| `6d716a507b` | Packaged one-tier qualification commands; new Hermes/colony/org specs |

Pre-repair states are kept at `refs/wip/2026-10-23-{wave1,wave2,round4}`.

## Review history

| Round | Result |
|---|---|
| Wave 1 | Rejected: 3 critical, many high |
| Round 2 | Rejected |
| Round 3 | 0 critical |
| Round 4 | Improvement system medium-only |
| Final focused review of round-5 diff | 5 high recorded as limitations (below); 1 fixed by orchestrator (NULL delegate roster fence, RED/GREEN) |

The orchestrator personally found and fixed:
- **Wave-1 chat ID bug:** `msg_web_*` as the engine message id breaks the fork's lexical loop exit (`prompt.ts:2415-2459`), giving a runaway loop or hidden user turns. The feature was then reverted; see decision.
- **Transcript truncation:** wave-1 transcript paging truncated every text part over 32 KB.
- **Apply fence identity:** the fence lost its armed snapshot after reload (all evaluated approvals returned 409).
- **False artifact claim:** a recovery path recorded `producedArtifact: true`.
- **Live replacement reorder:** seq was lost on live replacement.
- **Bot Crossing:** the verifier had no usable credential.
- **Revise:** offered on global proposals.

## Checks (final tree = `6d716a507b`, before the docs commit)

| Suite | Result |
|---|---|
| API vitest `src/` | 9,269 passed / 409 skipped. Failures identical on clean HEAD `a018589282`: `agent_profile_projection_boundary`, `c2_runner_profile_identity`, `issue_1491_cloud_trigger_query`, `issue_738_agent_runner`, `org_optimizer_seed_agent_binding` ×3. `turn_routing` failed once under full-suite load and passes alone. The mobile-gateway global-revise test was updated to the 409 policy (13/13). |
| API, web, web-app, packaged-spec, MCP, Electron tsc | Clean |
| MCP | 237 passed |
| Web unit | 100 passed |
| Qualification-command tests | 10 passed |
| Rendered Review Queue Playwright | 11/11 (vite 4183, mocked API) |
| Flutter | `dart format` clean; `flutter analyze --no-fatal-infos` exit 0 (infos only); agents tests 745 passed |
| Electron colony/hermes | 139 passed, 10 failed. The same 10 fail on HEAD: native artifact/GUI-gated (`COLONY_NATIVE_ARTIFACT`, native Electron frames). |
| Web contract (`tests/contract`) | 71 passed, 5 failed (same 5 on HEAD: issue-1558 ×3, issue-1565 ×2) |
| GitNexus detect_changes | Medium; 1 indexed flow (session create). The index is about 340+ commits stale, so the blast radius was checked manually. |

Not run, because packaged and live runs need Rhythm quit (4001/4002/4096) and a fresh Anthropic token (at least 30 minutes): every packaged Playwright spec, every gated live/real-engine test, and Docker receiver tests. Nothing here is packaged-tested or real-model-tested.

## Recorded limitations

- Chat exact-once delivery (decision `2026-10-23-chat-delivery-id-reverted.md`).
- Workflow-format recipes fail closed (`workflow_dispatch_unwired`).
- Scope fields other than `allowedMcpsJson`, and real external MCP servers, are inconclusive.
- Startup reclaim assumes one evaluator per database.
- Scheduler dispatch/initial `next_run_at` writes are unfenced (pre-existing).
- From the final review, not fixed:
  - a failed create-agent retry uses two durable transitions (crash window);
  - a timing-revert conflict recompute can race a concurrent Trigger Now;
  - the Electron verifier relies on in-memory owned-runtime status (a squatter would need the port in a tiny window);
  - the MCP reader uses a conservative fixed limit rather than the engine's configured limit;
  - startup recovery is awaited before listen (fast SQLite, agent role only).
- NULL-owned proposals are not revisable.
- Gallery audio has no backend path.
- Native/OS checks (Dayflow permissions, notifications, Keychain, sleep/wake) are not automatable here.

## Cleanup

Scratch prompts/logs live in the session scratchpad; no fixtures were created and no build outputs were produced yet.
