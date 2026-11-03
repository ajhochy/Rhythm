---
date: 2026-11-02
tags: [decision, rhythm]
---

# Give engine probes and temporary work fixture authority

## Context

The fork imports global path initialization before parsing `--version`; its temp root is `os.tmpdir()/opencode`. Fixture HOME applied only to the Electron child left an earlier version probe and descendant temp paths outside fixture custody.

## Decision

Use the same private fixture HOME/XDG/engine-home/temp environment for the version probe and app launch. Validate temp directory ownership, canonical path, private mode and non-symlink status before the probe and backend launch. Pin TMPDIR/TMP/TEMP for the synthetic actor. The external build launcher separately isolates build probes and compiler caches; signing retains its explicitly authorized operator context.

## Alternatives

Skipping provenance probes would weaken exact-source verification. Changing the fork's global defaults would affect ordinary users and is unnecessary for this qualification boundary.

## Consequences

Ordinary launches retain their environment. Synthetic probes/attachments stay inside owned fixtures. Source regressions establish the boundary; a rebuilt signed coexistence smoke is still required. Earlier builds that inherited operator HOME remain an explicitly recorded isolation limitation.
