# Rhythm — project state

## Focus

Local sandbox qualification on `test/feature-playwright-2026-10-19`.
The latest tested signed product is 973b9e8285 with derived Hermes
e270d200. The final documentation commit records its receipts. Overall
qualification remains open.

## Verified evidence

- API source passed 9,501 tests with 440 gated skips at 4d2967fe41 and
  is unchanged at the latest signed product. All five final TypeScript
  checks passed, along with 768 Electron tests and 377 web tests.
- The Hermes actual-component regression failed three of six controls
  on the original and passed all 477 related tests plus renderer types
  with the fix. The signed four-case sequence and the separate two-case
  disposal/MCP sequence passed, closed and drained.
- All 26 original paid selectors passed across signed 769a7aaee8,
  6439bb3dd0 and b7e8050b3f. Seven managed comparisons passed across their
  recorded signed revisions. Six additional comparisons reached exact
  model-output, tool or scoring failures.
- The signed 4d2967fe41 owner snapshot passed history/profile preservation.
  Both raw capture and loan fixture were scrubbed. Controlled signed
  5376026144 automatic Dayflow proved two ticks, bound/unbound isolation
  and a visible ambiguous-history hold with its fixture retained.

## Open qualification

The complete 4d2967fe41 no-model sweep recorded 256 passes, 50 failures
and one skip. Thirty-one failures were inventory markers, 16 were
prerequisites and three were the Hermes draft failures later repaired in
the signed targeted sequence. The complete sweep was not rerun at
973b9e8285.

The inventory has 30 open user-feature rows and two audit boundaries.
The full API import audit remains review-required. Native Save and browser
recon reached guard refusals. Flutter stopped at a blocked Gradle download
before widget assertions. Docker cases 7 and 8 lack an admitted daemon.
Physical, hosted, real OAuth and attributable native cases retain their
named prerequisites.

The canonical paid behavior passed but its source-digest check failed and
the fixture remains retained. The revision child reached its 100,000-token
cap, left its request pending, removed its fixture and failed source-hash
verification. These separate custody results remain unqualified.

## Decided policy

O9 is resolved. Every proposed self-improvement change requires explicit
human approval before application. Implementation and sandbox verification
remain pending. See the [decision](decisions/2026-11-05-self-improvement-human-approval.md).

The user authorized one paid OpenAI message through the isolated Hermes
sandbox to verify real chat and saved history. Execution and evidence
review remain pending. See the [authorization](decisions/2026-11-05-hermes-one-turn-test-authorization.md).

The user authorized a sandbox-only usage input to verify provider percentage
semantics, including 75% used becoming 25% remaining. Implementation and
verification remain pending. See the [decision](decisions/2026-11-05-sandbox-usage-test-input.md).

The user authorized sandbox compatibility testing for Dayflow 2.7.5 and
adding it to supported versions after those checks pass. Testing and the
version update remain pending. See the [decision](decisions/2026-11-05-dayflow-275-conditional-support.md).

The user selected device-wide Dayflow permission and shared imported
Dayflow activity across Rhythm accounts on the same Mac.
See the [decision](decisions/2026-11-05-dayflow-device-permission.md).

Connected phones and computers stay authorized until manually removed or
revoked. The user declined automatic expiry. See the
[decision](decisions/2026-11-05-relay-device-grant-lifetime.md).

New Rhythm projects belong to their creator and are private until the
creator chooses to share them. Implementation and verification remain
pending. See the [decision](decisions/2026-11-05-new-project-privacy.md).

Browser/hosted conversations should receive AI-generated titles based on
their content. Implementation review and verification remain pending.
See the [decision](decisions/2026-11-05-hosted-conversation-titles.md).

Images created by the AI within a project should automatically appear in
that project's Gallery. Implementation review and verification remain
pending. See the [decision](decisions/2026-11-05-generated-images-gallery.md).

Conversation connections should recover automatically to the same
authorized conversation and restore its history. Implementation review
and verification remain pending. See the
[decision](decisions/2026-11-05-conversation-reconnection.md).

## Next work

All decisions listed in the handoff have responses recorded above.
Implement and verify the approved behavior in the isolated qualification
sandbox, beginning with human approval for self-improvement changes.

[Exact results and every remaining boundary](runs/2026-11-04-sandbox-final-validation.md)
