# Rhythm qualification

## Current focus

Qualify the isolated Electron app with human approval for each
self-improvement apply and rollback. Flutter is excluded by user decision.

## Branch

Local qualification branch `test/feature-playwright-2026-10-19`. Tested
product checkpoint `04365c76646bc6b42185559869c8007ecb3acfa3`.

## Status

The two obsolete Hermes builds had already lost their regular payloads.
The surviving links and empty directories were removed after ownership and
use checks. The preserved source, manifests and results remain available.

Developer ID signing and strict verification passed on the surviving staged
app. Gatekeeper rejected its unnotarized signature. The sandbox smoke passed
before that rejection was identified. The full no-model run stopped and
drained. Daily Rhythm remained healthy.

## Tests

Source checks at the checkpoint include 10,177 API passes (440 skipped),
447 web passes, 791 Electron passes (5 skipped), and five passing typechecks.
The interrupted no-model summary recorded 68 passed, 4 failed, 1 skipped,
1 interrupted and 234 not run. The usage diagnostic and full qualification
remain open.

## Next step

Use a Gatekeeper-accepted artifact and repeat the sandbox smoke before
qualification windows. Preserve the interrupted run originals and triage
the reached failures without changing the existing assertions.

See [the November 12 run](runs/2026-11-12-qualification-gatekeeper-stop.md)
and handoff `nov12-gatekeeper-stop.json`.
