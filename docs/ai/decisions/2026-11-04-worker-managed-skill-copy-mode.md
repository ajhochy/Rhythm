---
tags: [decision, rhythm]
---

# Allow managed skill updates in the private evaluation copy

## Context

The signed refine-skill comparison produced a different candidate manifest
but the engine tool reported the original skill body hash in both arms.
The fixture stores frozen inputs read-only, and the worker copied that mode
to its own `skills/<slug>/SKILL.md`. The body applier can update the copied
database while a managed file write fails. The engine reads the managed file.

## Decision

Set owner read/write mode on regular managed `SKILL.md` files after copying
them into the admitted private worker directory. Keep the input fixture
read-only and preserve the modes of other copied configuration files. The
existing sandbox policy and symlink rejection continue to apply.

## Alternatives

Changing the source fixture mode would remove the frozen input invariant.
Treating a changed database or manifest as sufficient proof would miss the
engine behavior that exposed the defect.

## Consequences

The worker can project revised skill bytes using the existing body appliers.
A completed comparison still requires the tool to report the expected loaded
body hash and the model to produce the expected answer. The owning regression
checks a writable private copy, a read-only reference file and byte-exact
preservation of the original fixture.
