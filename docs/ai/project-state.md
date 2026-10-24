# Rhythm — project state

## Current focus

AI feature qualification against the current mega source: improvement-system (Org Reviewer pre-review evaluation, all 18 kinds) correctness plus broader AI coverage. Source work is committed and source-verified; the local signed build and packaged/real-model qualification are next.

## Active branch / PR

- Worktree `/private/tmp/rhythm-feature-playwright-2026-10-19`, branch `test/feature-playwright-2026-10-19`, based on mega `a018589282`. Commits `3cbab54467`..`6d716a507b` plus docs. No push, PR, merge, install or release.
- The operator's daily Rhythm runs from the `eager-star` worktree (4001/4096); it was not touched.

## In progress

- 2026-10-23 packaged/real-model results are in `docs/ai/runs/2026-10-23-ai-qualification-orchestration.md`. Final local signed build `99a5c8bba2`. verification-gate FAIL (UNVERIFIED gaps, routed/managed live failures, journey and revise inconclusive).

- Build and sign locally from the committed revision (`/private/tmp/rhythm-ai-final-native-build-sign-20261020.sh` pattern, build guard), then write the org-evaluation live identity (`tools/testing/write_org_evaluation_live_identity.mjs`).
- Packaged no-model tier, then the paid tier and gated live org-evaluation tests. These need Rhythm quit and a fresh Anthropic login.

## Risks / known issues

- Recorded limitations: `docs/ai/runs/2026-10-23-ai-qualification-orchestration.md` and decisions `2026-10-23-*`. Most notable: chat exact-once delivery deferred; workflow-format recipes fail closed; real external MCP scope inconclusive.
- The GitNexus index is stale (300+ commits).
- About 50 old `/private/tmp/rhythm-ai-fixture-*` no-model fixtures from Oct 20–21 still await an explicit cleanup pass.

## Test status

Source only (see run log): API 9,269 pass (7 failures identical on HEAD); MCP 237; web unit 100; rendered review queue 11/11; Flutter 745 + analyze clean; Electron colony 139 (10 HEAD-identical native-gated failures). Nothing is packaged-tested or real-model-tested yet.

## Next step

Diagnose with the evidence directories (not fresh guesses):
1. Routed live: "Private engine did not complete the selected work", and "effective configuration changed between prepare and run" on the scheduled-time case.
2. Managed live: the rhythm-only held-out scope case fails in the sandbox worker.
3. Actual-snapshot: profile projection mismatch on `AI-Trend-Researcher`.
4. Bot Crossing scene inventory (pre-existing, also fails on `53a2c94b8e`).

Each paid rerun needs a fresh 10-minute loan; Anthropic loans need the operator's Rhythm running to refresh the token first.
