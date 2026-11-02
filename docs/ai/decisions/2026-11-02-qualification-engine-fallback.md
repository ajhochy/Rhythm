---
date: 2026-11-02
tags: [decision, rhythm]
---

# Qualification engine transport fails closed

## Context

OpencodeClientService.serverUrl previously returned the daily engine URL on port 4096 when no owned server or attached transport existed. A failed or disposed qualification client could therefore contact the daily engine even though startup used sandbox ports.

## Decision

When the qualification fixture marker is defined (including an empty marker) or qualification sandbox mode is enabled, an absent bound engine transport throws before a request. Bound qualification transports, existing dev-sandbox guards and normal-launch fallback semantics remain unchanged.

## Alternatives

Returning a guessed sandbox URL could contact an unrelated listener and would hide lost transport ownership. Fixing callers individually would leave other transport entry points exposed.

## Consequences

A complete-source transpile/VM test captured seven RED failures and then sixteen GREEN cases, with mocked imports and network. It exercises actual readFileContent outcomes without loading API setup, secrets, database or network dependencies. Full API compilation and sandbox behavioral verification remain separate pending gates. The parent class has high graph impact; the getter change is narrowly scoped to explicit qualification markers.
