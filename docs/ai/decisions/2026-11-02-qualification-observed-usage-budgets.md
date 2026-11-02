---
date: 2026-11-02
tags: [decision, rhythm]
---

# Preserve observed spend and apply it before each recipe dispatch

## Context

Runner completion writes with null usage erased tokens and cost already recorded by the stream bridge. Recipe dispatch also returned no observed spend, and fan-out checked budgets only between passes. Both could leave a bounded workflow spending after its budget should stop it. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

On an existing message, preserve stored token/cost values when the structured upsert supplies null; explicit supplied values still replace them. Recipe dispatch sums engine assistant-message usage from persisted `info_json`, returns it even when provider proof fails, and checks the refreshed run budget before each pending agent child.

## Alternatives

Null is not evidence of zero spend. A fan-out-wide precheck cannot account for spend or execution counts added by earlier children in the same pass.

## Consequences

The fallback token total adds input, output, reasoning and cache counters when no positive total is provided. Providers that include reasoning in output can be conservatively overcounted; this is a budget fence, not invoice reconciliation. No historical erased usage is reconstructed.

Regression contracts: `runner_final_upsert_keeps_bridge_tokens.test.ts` and `recipe_workflow_budget_accounting.test.ts` under `apps/api_server/src/__tests__/`. Their bodies were inspected; no tests or model evaluations were run for this retrospective record.
