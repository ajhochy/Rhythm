---
tags: [decision, rhythm]
---

# Refresh an open research magazine when following a section link

## Context

The dashboard keeps artifact tabs mounted while the user visits the agent discussion. A research magazine asks the host for `research.focus` only when its iframe starts. Returning through a section link updated the host's anchor reference but left the cached iframe at its previous scroll position. The selected-section Ask qualification extension exposed this missing path before another model run.

## Decision

A valid anchored artifact route refreshes an already-open tab through its existing `loadTab` mechanism. That replaces the document and bridge generation, allowing the startup focus request to receive the new anchor. First opens still load once; ordinary tab selection and state-only updates preserve document identity. Unanchored or invalid-anchor routes clear stale focus.

No bridge capability, CSP, sandbox permission, artifact state write or discussion creation was added. GitNexus reported LOW impact for `openArtifact` (two direct callers), `openFromHash` and `LiveArtifactsWorkspace`; indexed process coverage is limited.

## Alternatives

- Add a new host-to-frame focus event: rejected because the existing bounded reload mechanism already owns frame and bridge cleanup.
- Change only the focus reference: insufficient because a cached document does not request focus again.
- Scroll the frame from the test: rejected because that would bypass the product behavior under qualification.

## Consequences

The actual-component regression reproduced three failures before the change and passed all six cases afterward. It checks repeated and changed anchors, closed old channels, unchanged state and revisions, normal cached selection, invalid anchors, first-open count and unavailable artifacts. The full web suite subsequently passed 218/218; web app and packaged typechecks exited 0. These are source checks. The paid packaged test must still prove real section selection, reuse of the frozen discussion and visible anchored return without another model turn.
