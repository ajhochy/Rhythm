# Rhythm — project state

## Current focus

AI feature qualification of the mega source: the improvement system (Org Reviewer pre-review evaluation, all 18 kinds) plus broader AI coverage. Seven packaged windows (2026-10-25 to 2026-10-27) drove failures down. All fixes are committed locally.

## Active branch / PR

- Checkout `~/Documents/Codex/rhythm-qualification/checkout`, branch `test/feature-playwright-2026-10-19`, based on mega `a018589282`. HEAD is past `a432c89996` (see the run log).
- No push, PR, merge, install or release.
- The operator's daily Rhythm (`com.ajhochhalter.rhythm-web-host`, ports 4001/4096) was paused only for each approved window and restored healthy after every one.

## Latest qualification (signed `fdc34a95df`, window 7)

- **No-model:** 95 pass. The 93 failures are 77 generated gap markers, 15 deliberate in-test UNVERIFIED cases, and Dayflow artifact validation (an environment issue: macOS spctl/codesign subsystem).
- **Paid OpenAI:** 11 / 11.
- **Paid Anthropic org-eval:** actual-snapshot passes on real data. journey and revise fail (see below).
- **Gated live org-evaluation:** 8 / 8 (managed 2, routed 6).

## In progress

At the final source, every tier has now passed in a packaged run except one step:
- window 7 (`fdc34a95df`): no-model 95, OpenAI 11 / 11, actual-snapshot, live 8 / 8;
- short window `d595de101d`: revise passes. journey passes every behavior step (qualify, approve, changed behavior) and failed only its own fixture cleanup.

That cleanup's delete order is fixed after the window: the post-apply event row now goes before the proposal. This is not yet packaged-confirmed.

## Risks / known issues

- **Held-out tool gating (fix on branch `fix/org-eval-deny-all-heldout`, commit `7a9d9edda7`, not merged):** a deny-all profile (`{"*":"deny"}`) can never pass pre-review evaluation, because the harness-injected held-out tool is gated by the candidate's own permissions. The failure reads "has not improved" instead of "held-out tool unreachable".
- **Stale E21 test:** `electron-e21-reconciliation.spec.ts` E21-c4 predates the buffered-delta reconciliation design (its mock returns only "persisted transcript"). It fails at HEAD and is outside the qualification suites.
- **Recorded limitations:** see `docs/ai/runs/2026-10-23-ai-qualification-orchestration.md` and decisions `2026-10-23-*`.
- **GitNexus:** the index does not cover this checkout.

## Test status

Source at the final HEAD: see `docs/ai/runs/2026-10-26-ai-qualification-final-windows.md`. The API failure set equals the pre-change baseline: 7 fail on HEAD as well, plus the date-dependent `memory_vault_log`.

## Next step

1. Optionally re-run journey in a short window to confirm its cleanup fix (needs approval to pause rhythm-web-host).
2. Then decide whether to open a draft PR from this branch.
