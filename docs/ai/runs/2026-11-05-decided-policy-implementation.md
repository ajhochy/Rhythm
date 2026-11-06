---
date: 2026-11-05
repo: rhythm
branch: test/feature-playwright-2026-10-19
pr: null
issues: []
status: unverified
tags: [run, rhythm]
---

# Implementation of recorded qualification decisions

## Scope update

The user explicitly abandoned Flutter on 2026-11-05. All seven owned,
uncommitted Flutter file changes were restored and the owned untracked test
was preserved in the handoff and removed from the checkout. Flutter is clean
and no longer part of this task or its verification gates. Current work is
Electron, web and backend only. Preservation/reversal receipt:
`flutter-abandoned-2026-11-05/receipt.json` in the handoff. Earlier Flutter
static-analysis and formatter receipts are historical, not required gates.

## Files

The working candidate adds authenticated-account and trusted desktop capability
checks to Org proposal approval, checks proposal ownership (admin/system for
system-global proposals), and records the authenticated actor. The web gateway
uses a separate authenticated approval transport rather than the ordinary local
transport that strips account Authorization. The intermediate Flutter
adaptation described in historical receipts below was abandoned and restored
at the user's instruction above.

Ten existing API approval/application/projection suites now supply real fixture sessions and the
ephemeral P-256 signing fixture for legitimate human actions. Forged actor,
validation, revision, replay and concurrent-apply assertions remain. The forbidden
credential helper was previously imported by the runner only and was not inspected.

## Checks

All commands below used the handoff wrappers, clean private HOME/TMP paths,
env-file loading disabled, the existing live-port guard, and serial API workers.
Source HEAD was `eff87ce95ba934d64b92182166cbf20b4f5cc21c` with explicitly
fingerprinted uncommitted candidate files. No app, engine, provider or model loan
was launched.

- RED: `python3 <handoff>/run-org-human-authority-contract.py red`:
  five failures and one pass. Original source accepted plain local, ordinary
  bearer, forged-capability and wrong-owner/global approval requests.
  Receipt: `final-org-human-authority-red-49hhuf9b/receipt.json`.
- Initial candidate: same wrapper `green`: six passes.
  Receipt: `final-org-human-authority-green-zdm4yzcd/receipt.json`.
- Related run: 57 passes/two failures. Adding a suite-wide real session had
  changed the existing sole-local-session fallback in two revision negatives.
  The fixture was corrected to create its approval session only in the
  legitimate approval case; both original refusal assertions were retained.
  Receipt: `final-org-human-authority-related-hri3pw5c/receipt.json`.
- `python3 <handoff>/run-o9-source-check.py api-related`: **59 passes**, six
  files; `final-api-related-w_rqp6gq/receipt.json`.
- Same wrapper `api-tsc`: exit 0;
  `final-api-tsc-2xr_07i4/receipt.json`.
- Same wrapper `web-tsc`: exit 0;
  `final-web-tsc-hksxvdmx/receipt.json`.
- Same wrapper `web-gateway`: **three passes**;
  `final-web-gateway-nx1adftn/receipt.json`.

Subsequent focused controls extended the intermediate candidate:

- Expanded HTTP account/ownership controls: **18 passes** at
  `final-api-http-t8gl3aql/receipt.json`, before central authority integration.
- Exact displayed-challenge web signing: **five passes**, including actual
  `createLiveGateway` composition, at `final-web-gateway-_4s80nb2/receipt.json`.
- Central authority original-source comparison: **12 failures / 25 passes**,
  `final-o9-central-red-jcum84k3/receipt.json`.
- Central V2 comparison against V1: **54 failures / 43 passes**,
  `final-o9-central-v2-red-agvz1bjq/receipt.json`.
- Same V2 tests with the eight-file implementation: **97 passes**, four files,
  `final-o9-central-v2-green-xjr1uxke/receipt.json`. This covers exact signed
  proposal/actor/report binding, isolated copied-database worker authority,
  output-root/context retirement, scope handoff and actual tool-execution claims.
  The test installer uses owned local artifacts and inert command/discovery
  dependencies; this is source integration evidence, not a real package install
  or packaged engine window.

These completed receipts report stable inputs/HEAD, closed children and zero
remaining owned group members.

Queue-controller integration now derives a challenge from each authorized raw
repository row and the authenticated approver. A single latest-report batch
supplies both tool challenge material and the closed display projection;
redacted apply JSON is never used as the authority preimage. The approval route
verifies the displayed signature and passes its opaque grant to central apply.

- `run-o9-source-check.py api-http` before this wiring: **four failures /
  17 passes** (`final-api-http-ubxcfumg/receipt.json`). Three controls reached
  the missing displayed-challenge assertion; the unsigned decision reached the
  central authority refusal (403 rather than the route's expected 409).
- Same command after wiring: **21 passes**
  (`final-api-http-idot3qdm/receipt.json`).
- `run-o9-source-check.py api-related`: **74 passes / six files**
  (`final-api-related-x55w6yq_/receipt.json`), preserving existing evaluation,
  tool safety, failed retry, double-approval and revision race assertions.
- `run-o9-source-check.py api-tsc`: exit 0
  (`final-api-tsc-o2c889b9/receipt.json`).
- `run-o9-source-check.py web-gateway`: **five passes**
  (`final-web-gateway-3vwv06ec/receipt.json`).
- `run-o9-source-check.py web-tsc`: exit0
  (`final-web-tsc-h4nwmsvi/receipt.json`).
- Five independently scoped service/projection suites after real ephemeral
  signature/session migration: **32 passes**
  (`final-api-direct-h0sxkoq9/receipt.json`). They retain outcome races, target
  deletion/timing refusal, stale-skill preservation and exact closed tool reports.
- API typecheck after that migration: exit0
  (`final-api-tsc-nh9904ak/receipt.json`).

These are guarded source/HTTP checks. No app, engine or model was launched.

## Stopped broader API check

`run-o9-source-check.py api-vitest` started with the same source HEAD and
fingerprinted candidate, clean private HOME and a validator-required owned
`/private/tmp` runtime fixture. It was **stopped, not completed** after the log
audit found `UNIT_LIVE_PORT_REFUSED:4096` from older stream-bridge fixtures.
The live-port guard blocked the attempts before connection. Root verified the
exact child command and its owned process group before sending SIGTERM only
to that test group. Receipt: `final-api-vitest-9mqjmxw7/receipt.json`, exit143,
stable inputs/HEAD, child closed, zero owned group members. The exact reason and
signal custody are in `guard-stop.json` beside it. Running Rhythm health was200
after closure. No live process was signalled, port bound, guard widened or
affected test retried.

The interrupted run also reached older unsigned direct-apply and anonymous
queue fixture regressions; there is no final suite aggregate. A read-only audit
of the prior `final-api-vitest-g14phu5q/check.log` found the same live-port guard
refusals. Its9501 passed assertions remain historical assertion evidence,
**not a clean full-API isolation pass**. The expected synthetic filesystem
failure controls are distinct from these unintended network attempts.

The affected stream fixtures and complete API gate remain stopped under the
handoff rule. Independent source work and bounded checks that do not execute
those fixtures can continue. No coverage or isolation requirement is waived.

## Focused rollback comparison

The original 44-case packet is preserved with its RED result (21 failures /
23 passes) at `final-api-rollback-red-qjyrxk9i/receipt.json`. Review identified
canonical-writer compatibility and unsupported-kind fixture prerequisites;
the independently reviewed V2 successor preserved strict file/edit authority
and repaired those prerequisites without changing ordinary writer bytes.

- `run-o9-rollback-v2-contract.py red`: **19 failures /36 passes**, 55 cases,
  `final-api-rollback-v2-red-xi4las_u/receipt.json`.
- Same wrapper `green`: **55 passes /two files**,
  `final-api-rollback-v2-green-4py0dkyv/receipt.json`.
- The frozen comparator verifies eight matching canonical writer byte hashes:
  normal/model/scope/manager profiles, each fresh and existing. The comparison
  is retained at `o9-rollback-v2-canonical-comparison.json` in the handoff.

These checks cover signed manual rollback authority, target/file compare and
swap, preservation of later edits, and automatic rollback holding for human
review. Controller/client rollback signing is still unwired, and unsupported
rollback adapter kinds remain open. This is source evidence, not packaged proof.

The first 27-case writer-context run used threads and failed its native-HOME
fixture prerequisite (22 failures /five passes at
`final-api-applier-context-red-ahva5bb7/receipt.json`). It is not accepted as
behavioral RED evidence. A pure Node diagnostic confirmed that thread-local
HOME differs from the native `os.homedir()` root; a reviewed successor separates
forked writer controls from a one-case thread mismatch refusal control.
Neither successor test invocation nor its implementation is adopted yet.

`run-o9-after-rollback-source-check.py api-tsc` exited2 at
`final-api-tsc-9qdxntf3/receipt.json`, closed with stable inputs/HEAD and zero
owned group members. Its sole diagnostic is the writer-context test fixture
returning an optional revision where `ProjectionOutcome` requires a number.
The typed prerequisite repair is pending; no typecheck pass is claimed.

Every completed test/type receipt above reports stable inputs/HEAD, closed child
and zero remaining owned group members. Two initial web wrapper preparations
stopped before a test child because the API-only env-file preflight used the web
cwd. The corrected wrapper checks the actual API config; neither preparation is
product-test evidence.

## Notes

The HTTP candidate is an intermediate boundary, **not full
enforcement of the new human-approval policy**. Read-only review found older
automatic apply, repair and skill-refinement writers. The proposal-bound authority
at the actual apply seam, exact reviewed-state binding, and separately admitted
copied-database evaluation authority passed their 97 focused source controls;
controller/client composition and automatic-producer changes remain in progress.
Rollback authority has 55 focused passing controls; route/client composition and remaining adapter coverage are still open.
An independent writer-seam review also found awaits inside create-agent and
external-adoption appliers after the central pre-entry check; context must be
rechecked at those actual writes. The 97-case central packet does not close that
additional gap. A separate tests-first extension is in preparation.

Independent source audits are retained in the handoff:
`o9-all-apply-authority-audit.md` (in preparation),
`2026-11-05-project-privacy-audit.md`,
`dayflow-nov5-device-sharing-source-audit.md`, and
`2026-11-05-gallery-hosted-reconnection-audit.md`.
Project privacy must cover session/cwd, mobile and Coordinator entry points;
Gallery must preserve project/session ownership and cannot invent provider
provenance; device-wide Dayflow source consent must retain private receiving
conversation authorization. No coverage row is closed by these audits.

GitNexus is stale at the handoff baseline. Controller approval reported LOW
(one direct router caller, five impacted); web gateway LOW (three impacted);
gateway composition LOW (four impacted); Flutter approval LOW (three impacted).
The Flutter constructor/class impact was run after its initial injection edit,
which did not meet the required ordering; it returned LOW (five impacted) and
the current subclass/default-constructor callers are being checked explicitly.
Test symbols are unindexed and were reviewed manually. Proposed Gallery store
and project repository changes returned CRITICAL; those warnings were reported
before candidate drafting and require complete entry-point review.

Full checks, signed build, source-import
admission and packaged real-API/engine verification have not run for this
candidate. The latest signed product remains `973b9e8285` / Hermes `e270d200`.
The prior full qualification failures and custody boundaries remain open.
