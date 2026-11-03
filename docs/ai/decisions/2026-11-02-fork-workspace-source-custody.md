---
date: 2026-11-02
tags: [decision, rhythm]
---

# Verify fork workspace origins before compilation

## Context

The qualification checkout shared installed node_modules with the main checkout. Bun resolved `@opencode-ai/core`, the build script, SDK, UI and plugin workspace dependencies back into main, including three transitive authentication-package links. The qualified core lock repair had different bytes from the resolved file. Git revision, declared engine version, binary hash and signature checks all passed without detecting this mismatch. The subsequent Settings failure therefore did not establish that the lock repair had been exercised.

## Decision

Use qualification-owned dependency overlays. Link workspace packages to their canonical qualification directories and retain existing external dependencies through read-only links. Copy only the three installed authentication packages whose nested workspace backlinks require a private dependency context; record exact source/destination hashes. Replace only the qualification's previously verified node_modules symlink leaves. Keep private cache directories and executable links, and include their growth in the unchanged10GiB build budget.

Both Node build entry points must validate declared workspace resolution before invoking Bun or replacing outputs, immediately after compilation, and before publishing the staged binary or live identity. Traverse declared installed dependency edges from the root, engine and embedded app, including workspace devDependencies and transitive external packages. Reject foreign, missing or dangling workspace targets and source symlink escapes. Bind the receipt to package metadata and the critical core lock source; retain clean-tree, source revision, binary, architecture and signing checks. Changes across the fences refuse publication.

The receipt attests this bounded input contract. It is not a universal log of every compiler/plugin read. Registry dependency source bytes, undeclared dynamic imports and generated/network inputs need separate evidence when relevant. Record generated model-snapshot hashes after compilation. An old receipt cannot retroactively authenticate a build; rebuild and repeat behavioral verification.

## Alternatives

- A version stamp alone was insufficient: it described the intended source without checking module origins.
- Fixing only the engine's direct core link leaves build-script, embedded UI and transitive plugin paths unresolved.
- A bundler alias alone runs too late for the build script's static imports and does not govern the separate Vite build.
- Reinstalling into or editing the main dependency tree would affect another checkout. Private overlays preserve the existing installation.

## Consequences

Earlier qualification results retain their observed behavior and runtime-custody evidence, but cannot prove all workspace compiler inputs came from the declared checkout. The lock repair remains behaviorally unverified until a fresh guarded build and unchanged Settings test pass. Controlled filesystem tests verify pre-build refusal and publication fences without executing Bun, an engine, native tools or listeners. Ordinary builds with local workspace links remain supported.
