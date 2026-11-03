---
date: 2026-11-02
tags: [decision, rhythm]
---

# Recognize the native-granted sandbox origin

## Context

The first app-launching coexistence smoke failed in renderer startup because `createLiveGateway` accepted the trusted synthetic actor grant only at port4001. Electron already validated the fixture and supplied its sandbox API base4098, engine base4097 and matching production-base grant through document-owned IPC.

## Decision

Allow the exact shared sandbox API/engine pair only when the native qualification grant, validated API base and production base match, with matching trusted expected bases. Preserve the existing fixture4001 case. Keep ordinary remote production HTTPS validation and ordinary local bearer stripping unchanged. Browser/Vite environment values cannot supply the native grant.

## Alternatives

Changing the production HTTPS validator or trusting an environment switch would widen the boundary unnecessarily. Returning to port4001 would violate the daily-runtime coexistence requirement.

## Consequences

The renderer can use the already validated private actor's ordinary owner session on sandbox4098. Foreign origins, mismatched grants and arbitrary port pairs remain refused. Source regression and a rebuilt packaged smoke are required; this decision does not itself establish a pass.
