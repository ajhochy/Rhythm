---
date: 2026-11-02
tags: [decision, rhythm]
---

# Index deferred research completion before publishing a finished run

## Context

The research indexer recognized only bare completion-tool parts, although deferred sessions store `mcp_dispatch` around the completion. Synthesis indexing could also trail the terminal run response through the bridge's idle hook. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

Accept completed MCP-family execute envelopes only when their inner name is a known research completion tool; index the inner `arguments`. Discovery operations are not completions. After a synthesis pass finishes, await its evidence indexing before returning the finished job to the run orchestrator.

## Alternatives

Inferring sources from report prose would bypass the structured completion contract. Depending exclusively on idle-hook timing leaves an observable completed run without its registered sources.

## Consequences

The final run response can include synthesis-registered evidence. Existing owner, run, pass and payload validation still applies. The regression contracts are `apps/api_server/src/__tests__/contract/issue_1289.test.ts` and `apps/api_server/src/__tests__/research_budget_finish.test.ts`.

This documents inspected source and tests, not a new test result. Packaged research and paid-model qualification remain separate evidence requirements.
