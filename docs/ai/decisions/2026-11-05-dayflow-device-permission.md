---
date: 2026-11-05
tags: [decision, rhythm]
---

# Device-wide Dayflow permission and imported activity

## Context

On 2026-11-05 the user answered no to a question that combined separate
Dayflow permission per Rhythm account with separate imported activity.
In the separate follow-up the user confirmed that imported Dayflow activity
should also be shared between Rhythm accounts on that Mac.

## Decision

Use device-wide Dayflow permission across Rhythm accounts on the same Mac.
Share imported Dayflow activity between those accounts. The sharing scope
is Dayflow imports on that Mac.

## Alternatives

Separate permission for every Rhythm account was presented in the question.
The user declined that requirement.

## Consequences

Device-wide consent and imported activity sharing are decided.
Implementation and sandbox verification remain pending.
