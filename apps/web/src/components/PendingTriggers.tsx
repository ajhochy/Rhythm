import { useEffect, useRef, useState } from 'react';
import { useGateway } from '../gateway/context';
import { useAuthUser } from '../gateway/auth';
import type { PendingTrigger } from '../gateway/pending-triggers';
import { seedComposer } from '../composerSeed';
import { navigate } from './Shell';

/** An accepted trigger is a draft invitation. Only the separate composer Send executes it. */
export function PendingTriggers() {
  const gateway = useGateway();
  const owner = useAuthUser()?.user.id;
  const origin = gateway.environment?.apiBase;
  const domain = gateway.domains.pendingTriggers;
  const active = gateway.mode === 'live' && Number.isSafeInteger(owner) && !!domain;
  const scope = `${active ? owner : ''}:${origin ?? ''}`;
  const currentScope = useRef(scope);
  const currentDomain = useRef(domain);
  const [view, setView] = useState<{ scope: string; domain: typeof domain; rows: PendingTrigger[]; error: string | null }>({ scope, domain, rows: [], error: null });
  const [opening, setOpening] = useState<number | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);
  // Retire old credentials during render, before passive cleanup can run.
  // Domain identity carries the auth generation without retaining token text.
  if (currentScope.current !== scope || currentDomain.current !== domain) {
    generation.current++;
    currentScope.current = scope;
    currentDomain.current = domain;
  }

  useEffect(() => {
    const run = ++generation.current;
    let closed = false, reading = false;
    pending.current = false; setOpening(null); setView({ scope, domain, rows: [], error: null });
    if (!active || !domain) return;
    const refresh = async () => {
      if (closed || reading) return;
      reading = true;
      try {
        const rows = await domain.list();
        if (closed || currentScope.current !== scope || currentDomain.current !== domain) return;
        const owned = rows.filter(row => Number.isSafeInteger(row.id) && row.triggeredByUserId === owner);
        setView(previous => ({ scope, domain, rows: [...new Map(owned.map(row => [row.id, row])).values()],
          error: previous.scope === scope && previous.error?.startsWith('Open') ? previous.error : null }));
      } catch {
        if (!closed && currentScope.current === scope && currentDomain.current === domain) setView(previous => ({ ...previous, error: 'Pending triggers unavailable. Showing the last known cards.' }));
      } finally { reading = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => { closed = true; if (generation.current === run) generation.current++; window.clearInterval(timer); };
  }, [active, domain, owner, scope]);

  const open = async (row: PendingTrigger) => {
    if (!domain || !row.openDraftBinding || pending.current || currentScope.current !== scope || currentDomain.current !== domain) return;
    const run = generation.current;
    pending.current = true; setOpening(row.id);
    try {
      const result = await domain.openDraft(row.id, row.openDraftBinding);
      if (currentScope.current !== scope || currentDomain.current !== domain || generation.current !== run) return;
      if (result.state !== 'ready' || result.triggerId !== row.id || result.profileId !== row.profileId
        || !result.sessionId || typeof result.draft !== 'string'
        || result.openDraftBinding.version !== row.openDraftBinding.version || result.openDraftBinding.digest !== row.openDraftBinding.digest) {
        throw new Error('Open result did not match the reviewed trigger');
      }
      seedComposer(result.sessionId, result.draft);
      navigate(`/agents?sessionId=${encodeURIComponent(result.sessionId)}`);
    } catch {
      if (currentScope.current === scope && currentDomain.current === domain && generation.current === run) setView(previous => ({ ...previous, error: 'Open outcome uncertain; needs attention. No message was sent.' }));
    } finally {
      if (currentScope.current === scope && currentDomain.current === domain && generation.current === run) { pending.current = false; setOpening(null); }
    }
  };
  if (!active || view.scope !== scope || view.domain !== domain || (!view.rows.length && !view.error)) return null;
  return <aside aria-label="Pending triggers">
    {view.error && <p role="alert">{view.error}</p>}
    {view.rows.map(row => <div key={row.id} className="menu-item stacked" data-testid={`pending-trigger-${row.id}`}>
      <strong>{row.taskTitle ?? 'Accepted event'}</strong>
      <small>{row.profileId ?? 'Target profile unavailable'}</small>
      <p>Open an editable draft, then choose Send to run it.</p>
      <button type="button" disabled={opening !== null || !row.openDraftBinding || !row.profileId} onClick={() => void open(row)}>Open</button>
    </div>)}
  </aside>;
}
