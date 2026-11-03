---
date: 2026-11-02
tags: [decision, rhythm]
---

# Pin the authorized sandbox qualification ancestry

## Context

The handoff explicitly authorizes qualification starting at `e3ce7acd8dac2e0c0cef36e741c20336f0f4ff07`, including local fixes and rebuilds. The first smoke at `e1231956db` stopped before app launch because the harness checked ancestry against the moving `mega/2026-09-29-consolidation` branch. That ref had advanced to a different line, while the qualification source remains a descendant of the approved handoff.

## Decision

For sandbox qualification, require the literal approved handoff commit as an ancestor of the signed source revision. Keep the ordinary-mode ancestry check unchanged. No environment-selected baseline or ancestry bypass is accepted. Signature, exact source identity, clean executable inputs, synthetic fixture authority, runtime ports and coexistence monitoring remain required.

## Alternatives

Moving the mega branch would alter unrelated repository state. Removing ancestry checks would discard provenance. Merging the current mega branch would introduce unrelated, unqualified product changes.

## Consequences

Advancing unrelated refs no longer invalidates this authorized qualification line. A foreign revision still fails. This baseline is deliberately specific to the current qualification handoff; future qualification lineage requires an explicit reviewed update. No packaged coexistence pass is implied by the ancestry correction.
