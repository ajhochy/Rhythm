import { Fragment, useLayoutEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { subscribeWorkspaceAccess, type WorkspaceAccessChange } from '../gateway/workspace-access';

/** Retire private views and pending effects before another frame is exposed. */
export function WorkspaceAccessBoundary({ children }: { children: ReactNode }) {
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState<WorkspaceAccessChange | null>(null);
  useLayoutEffect(() => subscribeWorkspaceAccess(change => {
    flushSync(() => { setNotice(previous => change.reason === 'connected' && !change.pendingCancelled ? previous : change); setGeneration(value => value + 1); });
  }), []);
  const message = notice?.reason === 'authentication-denied'
    ? 'Connection authentication failed. Sign in again to reconnect.'
    : notice?.reason === 'connected'
      ? 'Connection confirmed. Pending sends were cancelled.'
      : notice?.reason === 'reconnected'
      ? `Connection restored. Private views were refreshed.${notice.pendingCancelled ? ' Pending sends were cancelled.' : ''}`
      : 'Project access changed. Private views were cleared.';
  return <>
    <Fragment key={generation}>{children}</Fragment>
    {notice && <aside className="toast workspace-access-notice" data-visible="true" role="status" data-testid="workspace-access-notice">
      <span>{message}</span><button type="button" className="secondary-button" onClick={() => setNotice(null)}>Dismiss</button>
    </aside>}
  </>;
}
