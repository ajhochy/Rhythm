# Rhythm — project state

## Current focus

AI feature qualification of the mega source: the improvement system (Org Reviewer pre-review evaluation, all 18 kinds) plus broader AI coverage. Five packaged windows (2026-10-25/26) drove failures down. All fixes are committed locally.

## Active branch / PR

- Checkout `~/Documents/Codex/rhythm-qualification/checkout`, branch `test/feature-playwright-2026-10-19`, based on mega `a018589282`. HEAD is past `a432c89996` (see the run log).
- No push, PR, merge, install or release.
- The operator's daily Rhythm (`com.ajhochhalter.rhythm-web-host`, ports 4001/4096) was paused only for each approved window and restored healthy after every one.

## Latest qualification (signed `a432c89996`, window 5)

- **No-model:** 95 pass. The 93 failures are 77 generated gap markers, 15 deliberate in-test UNVERIFIED cases, and Dayflow artifact validation (an environment issue: macOS spctl/codesign subsystem).
- **Paid OpenAI:** 10 / 11. conversation:211 hit a 404 audit, fixed after the window.
- **Paid Anthropic org-eval:** actual-snapshot passes on real data. journey (the Reviewer made no diagnosis; the spec now captures the Reviewer transcript) and revise (composer portion slip; now retried once with the exact rule) fail.
- **Gated live org-evaluation:** 8 / 8 (managed 2, routed 6).

## In progress

Window 6 (`5a94526db8`) confirmed:
- the 404 guard: OpenAI 11 / 11;
- the composition correction: revise completes.

journey passed every evaluation stage, then its post-approval run produced no output while the provider was rate-limiting (HTTP 429). That same rate limiting failed all 8 live cases.

revise's last assertion was a spec bug: it counted the seeded evaluation as new. That is fixed after the window.

Re-run journey, revise and the live cases once provider quota recovers.

## Risks / known issues

- **Held-out tool gating (fix on branch `fix/org-eval-deny-all-heldout`, commit `7a9d9edda7`, not merged):** a deny-all profile (`{"*":"deny"}`) can never pass pre-review evaluation, because the harness-injected held-out tool is gated by the candidate's own permissions. The failure reads "has not improved" instead of "held-out tool unreachable".
- **Stale E21 test:** `electron-e21-reconciliation.spec.ts` E21-c4 predates the buffered-delta reconciliation design (its mock returns only "persisted transcript"). It fails at HEAD and is outside the qualification suites.
- **Recorded limitations:** see `docs/ai/runs/2026-10-23-ai-qualification-orchestration.md` and decisions `2026-10-23-*`.
- **GitNexus:** the index does not cover this checkout.

## Test status

Source at the final HEAD: see `docs/ai/runs/2026-10-26-ai-qualification-final-windows.md`. The API failure set equals the pre-change baseline: 7 fail on HEAD as well, plus the date-dependent `memory_vault_log`.

## Next step

1. Optionally run window 6 on the final HEAD with `scratchpad/paid/rerun-window.sh` (it needs the operator to approve pausing rhythm-web-host).
2. Then decide whether to open a draft PR from this branch.
