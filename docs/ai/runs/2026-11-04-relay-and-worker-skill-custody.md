---
date: 2026-11-04
repo: rhythm
branch: test/feature-playwright-2026-10-19
pr: null
issues: []
status: in-progress
tags: [run, rhythm]
---

# Relay diagnostics and managed skill copy repair

H is `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02`.

## Files

- `org_evaluation_runtime.ts` makes only copied managed skill files writable in the private evaluation worker.
- `org_evaluation_runtime.test.ts` checks independent original and worker bytes and the exact scope of the mode change.
- `org_evaluation_managed_engine.live.test.ts` specifies raw JSON for both arms of the workflow and create-agent next-action tasks. Exact output assertions and arm comparisons remain in force.
- The coverage inventory and ledger narrow the reached clauses.

## Checks

- Signed 8818 relay diagnostic, `python3 -I -S -B H/parent-window-8818f1a50d.py relay`. Three passed, no retries, 161 unchanged daily observations, closed and drained. Originals retained at `H/relay-8818f1a50d-originals-7k99rhdq/custody.json`.
- Signed 8818 canonical case, `python3 -I -S -B H/parent-window-8818f1a50d.py org-seed-fixed`. It reached the correct schedule and failed on the catalog's bounded `engine_unverified` path before trigger. Original reports and the entire fixture were retained. Custody is `H/canonical-8818f1a50d-originals-v3i9g10i/custody.json`.
- Signed 8818 workflow and create-agent comparisons reached their original arms, then failed the exact final response on Markdown fencing. Settled tokens were 5,785 and 1,297 respectively. Changed arms did not run. Evidence was captured and the expired loan fixtures were scrubbed.
- Signed 8818 refine-skill ran both arms. The changed arm reported the original skill load hash and returned the original response. Its settled 11,022 tokens remained below the 100,000 cap.
- Worker copy regression, `python3 -I -S -B H/run-8818-worker-copy-unit.py org-evaluation-runtime-unit`. Red 20 passed and one failed on mode 0400 versus expected 0600. Green 21 passed. Both supervisors closed with stable inputs and empty owned process groups. Receipts are `H/final-org-evaluation-runtime-unit-odrf4qah/receipt.json` and `H/final-org-evaluation-runtime-unit-rsomcwhs/receipt.json`.
- API and all-packaged TypeScript checks exited 0. Sealed API tests passed 255/255. All three receipts show closed supervisors, stable inputs and empty owned process groups.
- The 8818 full API attempt used the older XDG wrapper and had 19 failures in the same five suites as the earlier wrapper-induced run. It completed with 9,481 passes and 440 skips. The earlier verified wrapper has different XDG handling and supplies the approved child-guard metadata. Current exact-source full verification is pending under that wrapper.

## Notes

The no-model seed repair and relay passes qualify their exact scoped claims.
The worker copy fix has unit evidence. Its new signed behavioral result, the
full no-model window, the remaining paid comparisons and snapshot remain open.
The user’s live Rhythm ports were reserved for read-only observation throughout
the completed diagnostic windows.
