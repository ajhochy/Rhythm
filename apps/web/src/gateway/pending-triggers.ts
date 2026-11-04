export interface PendingTriggerBinding { version: 1; digest: string }
export interface PendingTrigger {
  id: number;
  triggeredByUserId: number | null;
  taskTitle: string | null;
  profileId: string | null;
  prompt: string | null;
  openDraftBinding?: PendingTriggerBinding | null;
}
export interface OpenedTriggerDraft {
  triggerId: number;
  state: 'ready';
  sessionId: string;
  profileId: string;
  draft: string;
  openDraftBinding: PendingTriggerBinding;
}

export function createLivePendingTriggers(apiBase: string, token: string | undefined, fetcher: typeof fetch = fetch) {
  const request = async <T,>(path: string, body?: PendingTriggerBinding): Promise<T> => {
    if (!token?.trim()) throw new Error('Pending triggers require authentication');
    const result = await fetcher(`${apiBase}/claude-triggers${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!result.ok) throw new Error(body ? 'Open outcome uncertain; needs attention.' : 'Pending triggers unavailable.');
    return await result.json() as T;
  };
  return {
    list: () => request<PendingTrigger[]>(''),
    openDraft: (id: number, binding: PendingTriggerBinding) => request<OpenedTriggerDraft>(`/${encodeURIComponent(id)}/open-draft`, binding),
  };
}
