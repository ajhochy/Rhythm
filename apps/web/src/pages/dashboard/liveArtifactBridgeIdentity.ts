import type { LiveArtifact } from '../../gateway/live-artifacts';

/**
 * What the host side of an artifact frame bridge is bound to: the artifact, the exact bundle the
 * document was rendered from, and its declared capabilities. A change to any of these must revoke the
 * bridge. State revisions are deliberately excluded: the bridge's own state.update bumps them, and
 * rebinding on that closed the document's only MessagePort, so its next request was silently dropped.
 */
export function artifactBridgeIdentity(
  detail: Pick<LiveArtifact, 'id' | 'currentBundleRevision' | 'currentBundleHash' | 'declaredCapabilities'> | null,
): string | null {
  return detail
    ? JSON.stringify([detail.id, detail.currentBundleRevision, detail.currentBundleHash, [...detail.declaredCapabilities].sort()])
    : null;
}
