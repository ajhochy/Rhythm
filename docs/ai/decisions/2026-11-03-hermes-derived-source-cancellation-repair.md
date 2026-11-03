---
date: 2026-11-03
tags: [decision, rhythm]
---

# Build the Hermes cancellation repair from a truthful local source history

## Context

An owned Hermes host could finish a superseded request after its WebContents was destroyed, producing an audit error during restart. The recovered backend contained source files but no recoverable original Git history.

## Decision

Retain the sealed inputs. Reconstruct and verify 10,174 source files, omitting four environment/npm configuration files without reading them. Create an explicit filtered local baseline, then a separate narrow repair commit: `658d632d080956703a85148f7d965e1bd085b109`. Do not impersonate the old upstream commit. Git's nine ordinary PowerShell line-ending normalizations are recorded separately from copied-byte hashes.

The repair accepts only the exact superseded-request error on the two reviewed invocation channels when that same host is disposing and its retained sender is destroyed. Trust checks remain outside that catch; other errors, senders and live hosts still reject. There is no retry or disposal-error suppression.

## Alternatives

Patching a built module or rewriting an old manifest would break source provenance. Broad cancellation suppression could hide a live host failure. Neither is used.

## Consequences

The host candidate passed 19 sealed controls after five meaningful RED failures. A fresh independent checkout received a frozen npm install with scripts disabled, the verified sealed Python interpreter, and a new frozen editable installation of 74 packages. No old environment was reused.

The upstream native rebuild wrapper exited zero without finding root-hoisted node-pty. A subsequent provenance check refused the desktop build. The corrected explicit rebuild CLI supplied the project root, selected only node-pty and forced source compilation for Electron 40.10.2/arm64. Its Release binary hash matches the staged payload. Both new desktop/backend artifacts pass the existing validators and use the real derived commit. The backend build peaked at 9,920,517,714 bytes under the unchanged 10 GiB guard.

The shared pin and both external build-wrapper paths now select these artifacts. This local commit is retained in a verified bundle; current remote CI cannot fetch it. No release, installation, universal compiler provenance or packaged race-fix claim follows from these build receipts. Fresh signed-package behavior remains required.
