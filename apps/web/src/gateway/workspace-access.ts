export interface WorkspaceAccessChange {
  reason: 'connected' | 'revoked' | 'reconnected' | 'authentication-denied';
  pendingCancelled?: number;
}
const listeners = new Set<(change: WorkspaceAccessChange) => void>();
export function invalidateWorkspaceAccess(change: WorkspaceAccessChange = { reason: 'revoked' }): void {
  for (const listener of [...listeners]) listener(change);
}
export function subscribeWorkspaceAccess(listener: (change: WorkspaceAccessChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
