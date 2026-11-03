---
date: 2026-11-03
repo: rhythm
branch: test/feature-playwright-2026-10-19
pr: null
issues: []
status: source-checked-runtime-pending
tags: [run, rhythm]
index: "[[Rhythm]]"
---

# Provider discovery and relay correlation repair checkpoint

This checkpoint includes adopted repairs on top of `5376026144eabb28cf77fdbf3d4b3dec38e72f4f`. It has source-check evidence, not a new signed build or packaged runtime pass. The earlier signed Dayflow pass below belongs to 5376 and does not qualify the newly adopted repairs. No paid call was made during this repair continuation; existing caps and daily-Rhythm isolation remain in force.

## Files changed

- Provider discovery reuses the existing bounded snapshot; its actual-service controls, packaged diagnostic and fixture gate were added. See [the provider decision](../decisions/2026-11-03-provider-discovery-bound.md).
- Relay protocol/client and the packaged relay helper add optional replay correlation; existing sequence/transcript/dedup assertions remain. See [the relay decision](../decisions/2026-11-03-relay-resync-correlation.md).
- The optional public plugin copier and creator hook provision two fresh synthetic config roots. API sealed registrations and a web discovery wrapper include the new controls.
- The additive O8 case asserts that a concurrent edit after Apply makes Revert conflict without mutating the proposal, audit state or edited target. It has no new packaged pass yet; generated O2 rollback/verification prose remains unsupported by the inspected path.
- External window changes preserve unfiltered full no-model selection while retaining its originals for metadata/custody review; a successful child maps to pending exit 3. The fixed provider diagnostic supplies only its reviewed public artifact pair. CROSS retention remains separate. No automatic full-suite/privacy qualification follows.

Exact 15-file source/external adoption bindings are in `/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/provider-relay-adoption-tu_aknd7/receipt.json`. API/web discovery registrations were integrated afterward by the parent. Later provider helper/spec edits only removed proposal headers and corrected the comment describing pre-cold-start fixture provisioning; they changed no behavior. The base revision in source-check receipts is the committed 5376 base; adopted working-tree bytes are bound by the adoption and selected-input hashes, not represented as a signed 5376 artifact.

## Checks run

The parent ran these commands with its private clean environment and applicable live-port guard. The documentation author ran no checks or runtime. Define `H=/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02`; the fixed runner entries and corresponding evidence paths are (expanded child commands are recorded in the named receipts):

| Command | Observed result | Evidence under H |
|---|---|---|
| `python3 "$H/run-source-check.py" api-tsc` | exit 0 | `api-tsc-2bzzet5z/check.log`; `api-tsc-latest.json` at cutoff |
| `python3 "$H/run-source-check.py" web-tsc` | exit 0 | `web-tsc-nx1w_5a5/check.log`; `web-tsc-latest.json` at cutoff |
| `python3 "$H/run-source-check.py" packaged-tsc` | exit 0 | `packaged-tsc-s5og5fan/check.log`; `packaged-tsc-latest.json` at cutoff |
| `python3 "$H/run-source-check.py" electron-tsc` | exit 0 | `electron-tsc-nesewy1v/check.log`; `electron-tsc-latest.json` at cutoff |
| `python3 "$H/run-source-check.py" mcp-tsc` | exit 0 | `mcp-tsc-wtiykuem/check.log`; `mcp-tsc-latest.json` at cutoff |
| `python3 "$H/run-selected-check.py" api-sealed green` | parent-confirmed 255/255, exit 0; selected inputs stable | `api-sealed-green-5_m32fsj/receipt.json` and `check.log` |
| `python3 "$H/run-source-check.py" web-unit` | parent-confirmed 360/360, exit 0 | `web-unit-36te4eay/check.log`; `web-unit-latest.json` at cutoff |
| `python3 "$H/run-source-check.py" electron-full` | parent-confirmed 745 pass / five gated skips / zero failures, exit 0 | `electron-full-c9b5t2be/check.log`; `electron-full-latest.json` at cutoff |
| `python3 "$H/run-source-check.py" api-vitest` | 9,426 pass / 436 gated skips / zero failures, exit 0 | `api-vitest-zh47uu82/check.log`; `api-vitest-latest.json` |

The receipts preserve expanded child commands. API types use `/Users/ajhochhalter/.local/bin/node node_modules/typescript/bin/tsc --noEmit -p .`; packaged types use the same Node executable with `node_modules/typescript/bin/tsc -p "$H/tsconfig.allpackaged.json"`. Web/Electron/MCP types use `/Users/ajhochhalter/.local/bin/npm run typecheck` in their respective apps. Web units use `npm run test:unit`; API Vitest uses `node node_modules/vitest/vitest.mjs run --no-file-parallelism --maxWorkers=2`. Mutable `*-latest.json` pointers are identified only as cutoff observations; the named run directories are the durable locations.

The fresh Electron result supersedes the historical `electron-full-_n4_0if5` source-check receipt. Its exact child command was `/Users/ajhochhalter/.local/bin/npm test` in `apps/electron`; neither result is a packaged runtime pass.

Controlled RED/GREEN evidence, all with stable inputs and closed children/owned groups:

| Boundary | RED → GREEN | Exact recorded child command and receipts under H |
|---|---|---|
| Actual provider service | 4 pass / 8 fail → 12/12 | RED: `/Users/ajhochhalter/.local/bin/node "$H/provider-bound-red-zo_ngrs7/services/opencode_client_service_provider_discovery.test.mjs"`; GREEN: `/Users/ajhochhalter/.local/bin/node "$H/provider-bound-green-47wbc_47/services/opencode_client_service_provider_discovery.test.mjs"`; both `receipt.json` files |
| Actual relay client/protocol/helper | 3 pass / 23 fail → 26/26 | RED: `/Users/ajhochhalter/.local/bin/node "$H/relay-fence-red-l63flj0d/apps/api_server/src/__tests__/relay_uplink_resync_fence.test.mjs"`; GREEN: `/Users/ajhochhalter/.local/bin/node "$H/relay-fence-green-209xew6o/apps/api_server/src/__tests__/relay_uplink_resync_fence.test.mjs"`; both `receipt.json` files |
| Actual fixture creator/copier | 16 pass / 4 fail → 20/20 | RED: `/Users/ajhochhalter/.local/bin/node --experimental-vm-modules "$H/plugin-provision-red-42_s30wb/stage/qualification_plugin_dependencies.test.mjs"`; GREEN: `/Users/ajhochhalter/.local/bin/node --experimental-vm-modules "$H/plugin-provision-green-lucnnu3x/stage/qualification_plugin_dependencies.test.mjs"`; both `receipt.json` files |
| Fixed provider wrappers | 14 Node + seven Python methods pass | `provider-window-controls-my1lrlx9/receipt.json`: Node `--experimental-vm-modules --test "$H/provider-window-unapplied/provider-sentinel-controls.test.mjs"`; `/usr/bin/python3 -I -S -B "$H/provider-window-unapplied/provider-launcher-controls.py"` |

Controlled service/fixture/wrapper tests are not live engine, real filesystem-race or provider evidence.

## Preserved signed Dayflow result

The exact parent-supervised command was `/usr/bin/python3 -I -S -B "$H/run-window.py" dayflow-automatic`, from 2026-11-03 22:07:32.480224Z to 22:38:43.916157Z. `dayflow-automatic-5376-parent-a3svxyql/receipt.json` records exit 0, child closed, stable inputs and zero remaining owned-group members.

`dayflow-5376-originals-g5k3pab_/custody.json` records the dedicated two-tick/three-receiver pass, completed case, ambiguous-history hold, one exact history-hold frame, six scripted requests, zero unexpected/manual requests and 1,572 guardian observations. Case, HTML and report originals were renamed with their recorded identities, not copied; fixture and evidence remain retained. This is no-model automatic import/receiver evidence for 5376, not native-device, paid, provider-repair, relay-repair or full-suite qualification. Clause reconciliation remains separate.

## Notes and remaining work

The known 5376 relay diagnostic remains **two passed / one failed**: real-offline and grant passed; uplink failed only the restart replay-order assertion at line 213. The new controlled fence reproduces live-prefix contamination but does not prove that historical output was disordered inside an individual drain. The provider bypass is source-backed, but its repair does not establish the cause of the older boot/API-readiness stall.

Final pre-build GitNexus analysis (`provider-relay-gitnexus-final-gfckapn9`) found 18 staged files / 25 symbols, LOW risk and zero flows. The comparison with main covers the inherited long branch: 2,293 files / 17,880 symbols / 60 flows, CRITICAL. That broader result is not a clean qualification claim or the blast radius of only these repairs.

The full API run closed after 1150.94s: 981 files passed and 200 gated files skipped. Build/sign and verify the committed repair checkpoint next. Obtain a new matching-source coexistence smoke before the fixed provider diagnostic and unchanged three-case relay diagnostic. Run the full unfiltered no-model window with its metadata-only pending-custody handling; complete final privacy admission before any later command can reuse shared report outputs. CROSS privacy is still open. New O8 assertions, current paid/org comparisons and approved canonical seed proof still need their required real evidence; no row is closed from source counts or controlled passes here. Existing 100k whole-run and ten-minute loan limits remain unchanged.

The pinned public payload also completed a real two-root copy with original config bytes unchanged, stable inputs, a closed child and zero owned-group members (`plugin-public-copy-azd_u_3k/receipt.json`). This proves actual public byte-copy admission, not an engine pass. Only adopted provider spec/helper comments changed after typechecks; their code and assertions were unchanged.
