---
date: 2026-11-02
tags: [decision, rhythm]
---

# Strip only a managed skill's own frontmatter on editor round-trip

## Context

The editor reads the entire `SKILL.md` and submits it as the new body. The writer generated fresh frontmatter around that value, nesting the old block into model-visible skill text after each save. Source commit: `c0d04cae3739c03ff98e911368d3fbcb37c4fe02` (2026-10-28).

## Decision

Before the normal content scan and write, strip a leading frontmatter block only when its parsed name matches the skill being saved. Preserve the existing tag carry-forward behavior. A block naming another skill remains body content.

## Alternatives

Removing every YAML-looking block would damage quoted examples. Requiring callers to strip frontmatter independently leaves other writer entry points inconsistent.

## Consequences

`apps/api_server/src/__tests__/managed_skill_frontmatter_roundtrip.test.ts` covers repeated edits, preserved tags including category-derived tags, and a foreign-name quoted block. This is a write-path normalization; it does not claim a bulk repair of previously nested files.

The original implementation and regression bodies were reviewed for this retrospective record. No skill was read from a user store, edited through the running app, or qualified through a model turn.
