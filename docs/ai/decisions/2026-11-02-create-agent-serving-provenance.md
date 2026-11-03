---
tags: [decision, rhythm]
---

# Require actual serving-agent evidence in create-agent evaluations

## Context

Selected profile configuration and generic output events do not independently join the profile to the assistant that produced the scored output.

## Decision

For create-agent only, require exactly one output-matching assistant with actual info.agent equal selected profile, exact session/message identity and all text parts bound correctly. Hash selected/baseline/unrelated policies, projection and output provenance; preserve existing finally closure.

## Alternatives

Do not infer serving agent solely from requested prompt/profile or accept ambiguous output-matching history. Do not change ordinary app selection or other improvement kinds.

## Consequences

Actual-worker RED1pass/11fail thenGREEN12/12. Execute impactLOW2/direct worker entry; new helpers unindexed. Paired real model evaluation remains pending; this is source evidence only.
