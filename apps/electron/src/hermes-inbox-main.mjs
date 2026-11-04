import { randomUUID } from 'node:crypto';

/** Main-only adapter. Guest IDs select a previously listed event; they never
 * supply an origin, approval tuple, signer or capability.
 * @param {{getContext: (access?: 'read' | 'interaction') => any, verifySession: (id: string) => Promise<string | null>,
 * confirm: (window: any, options: any) => Promise<{response: number}>}} options */
export function createHermesInboxMain(options) {
  const generation = randomUUID();
  /** @type {any} */ let initial;
  /** @type {Map<string, any>} */ const listed = new Map();
  const deciding = new Set();
  const attempted = new Set();
  /** @param {any} [expected] @param {'read' | 'interaction'} [access] */
  function assertContext(expected, access = 'interaction') {
    const current = options.getContext(access);
    if (!initial) initial = current;
    for (const previous of [initial, expected].filter(Boolean)) {
      for (const key of ['serverOrigin', 'ownerUserId', 'token', 'authGeneration', 'accountGeneration', 'documentEpoch', 'window', 'signer']) {
        if (current[key] !== previous[key]) throw new Error('Rhythm inbox context changed');
      }
    }
    return current;
  }
  /** @param {any} value @param {string[]} keys */
  const exact = (value, keys) => Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
  /** @param {any} input @param {string[]} keys */
  const input = (input, keys) => {
    if (!exact(input, [...keys, 'signal']) || !(input.signal instanceof AbortSignal) || input.signal.aborted) throw new Error('Invalid Rhythm inbox request');
    return input.signal;
  };
  /** @param {any} context @param {AbortSignal} signal @param {'read' | 'interaction'} [access] */
  const current = (context, signal, access = 'interaction') => { if (signal.aborted) throw new Error('Rhythm inbox request cancelled'); assertContext(context, access); };
  /** @param {any} context @param {AbortSignal} signal @param {string} route
   * @param {{method?: string, body?: any, capability?: string}} [request]
   * @param {'read' | 'interaction'} [access] */
  async function readJson(context, signal, route, request = {}, access = 'interaction') {
    current(context, signal, access);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const response = await fetch(`${context.serverOrigin}${route}`, {
      method: request.method ?? 'GET', redirect: 'error', signal: requestSignal,
      headers: { authorization: `Bearer ${context.token}`, ...(request.body ? { 'content-type': 'application/json' } : {}),
        ...(request.capability ? { 'X-Rhythm-Human-Approval': request.capability } : {}) },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
    });
    /** @type {ReadableStreamDefaultReader<Uint8Array> | undefined} */ let reader;
    try {
      current(context, signal, access);
      if (!response.ok || Number(response.headers.get('content-length') ?? 0) > 1048576) throw new Error('Rhythm inbox request unavailable');
      reader = response.body?.getReader();
      if (!reader) throw new Error('Rhythm inbox response unavailable');
      const chunks = []; let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        current(context, signal, access);
        if (done) break;
        size += value.byteLength;
        if (size > 1048576) throw new Error('Rhythm inbox response too large');
        chunks.push(value);
      }
      current(context, signal, access);
      return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
    } catch (error) {
      // Headers can arrive after retirement, before a reader exists. Close the
      // exact owned response on every failure path and await that closure.
      try { if (reader) await reader.cancel(); else await response.body?.cancel(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Rhythm inbox response closure failed'); }
      throw error;
    }
  }
  /** @param {any} context @param {AbortSignal} signal */
  const capability = async (context, signal) => {
    current(context, signal);
    const result = await context.signer.capability();
    current(context, signal);
    if (typeof result !== 'string' || !result) throw new Error('Rhythm approval capability unavailable');
    return result;
  };
  /** @param {any} context @param {AbortSignal} signal @param {any} event @param {string} decision @param {string} cap */
  const canonical = async (context, signal, event, decision, cap) => {
    const rows = await readJson(context, signal, '/agent-approvals?status=pending', { capability: cap });
    const matches = Array.isArray(rows) ? rows.filter(row => row.id === event.referenceId) : [];
    const row = matches.length === 1 ? matches[0] : null;
    if (!row || row.sessionId !== event.sessionId || row.status !== 'pending'
      || typeof row.decisionNonce !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(row.decisionNonce)
      || (row.payloadDigest !== null && (typeof row.payloadDigest !== 'string' || !/^[a-f0-9]{64}$/.test(row.payloadDigest)))
      || !['action', 'preview', 'consequence'].every(key => typeof row[key] === 'string' && row[key].length <= 65536)) throw new Error('Canonical Rhythm approval unavailable');
    if (decision === 'approve' && row.expiresAt !== null && (!Number.isFinite(Date.parse(row.expiresAt)) || Date.parse(row.expiresAt) <= Date.now())) throw new Error('Rhythm approval expired');
    return row;
  };
  return {
    identity() {
      const context = assertContext(undefined, 'read');
      return { serverOrigin: context.serverOrigin, ownerUserId: context.ownerUserId, authGeneration: generation };
    },
    /** @param {any} value */
    async list(value) {
      const signal = input(value, ['after']);
      if (!Number.isSafeInteger(value.after) || value.after < 0 || value.after >= 1e15) throw new Error('Invalid Rhythm inbox cursor');
      const context = assertContext(undefined, 'read');
      const identity = await readJson(context, signal, '/hermes-notify/identity', {}, 'read');
      if (!exact(identity, ['version', 'ownerUserId']) || identity.version !== 1 || identity.ownerUserId !== context.ownerUserId) throw new Error('Rhythm inbox owner mismatch');
      const result = await readJson(context, signal, `/hermes-notify/events?after=${value.after}`, {}, 'read');
      if (!exact(result, ['version', 'events']) || result.version !== 1 || !Array.isArray(result.events) || result.events.length > 100) throw new Error('Invalid Rhythm inbox page');
      for (const event of result.events) {
        if (!exact(event, ['version', 'eventId', 'cursor', 'sessionId', 'hermesSessionId', 'workflowId', 'kind', 'text', 'referenceId', 'state'])
          || event.version !== 1 || ![event.eventId, event.sessionId, event.hermesSessionId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
          || (event.referenceId !== null && (typeof event.referenceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(event.referenceId)))) throw new Error('Invalid Rhythm inbox event');
      }
      current(context, signal, 'read');
      for (const event of result.events) listed.set(event.eventId, Object.freeze({ ...event }));
      return result;
    },
    /** @param {any} value */
    async visible(value) {
      const signal = input(value, ['eventId']);
      if (!listed.has(value.eventId)) throw new Error('Unknown Rhythm inbox event');
      const context = assertContext();
      const result = await readJson(context, signal, '/hermes-notify/ack', { method: 'POST', body: { eventId: value.eventId, state: 'visible' } });
      if (!exact(result, ['version', 'state']) || result.version !== 1 || result.state !== 'visible') throw new Error('Rhythm presentation not confirmed');
      return { version: 1, state: 'visible' };
    },
    /** @param {any} value */
    async requestApproval(value) {
      const signal = input(value, ['eventId', 'decision']);
      const event = listed.get(value.eventId);
      if (!['approve', 'reject'].includes(value.decision) || !event || event.kind !== 'approval-request' || !event.referenceId
        || deciding.has(value.eventId) || attempted.has(value.eventId)) throw new Error('Rhythm decision request unavailable');
      const context = assertContext();
      deciding.add(value.eventId);
      try {
        const cap = await capability(context, signal);
        if (await options.verifySession(event.sessionId) !== event.sessionId) throw new Error('Rhythm session ownership unavailable');
        current(context, signal);
        const before = await canonical(context, signal, event, value.decision, cap);
        const confirmation = await options.confirm(context.window, { type: 'question', title: 'Rhythm approval',
          message: before.action, detail: `${before.preview}\n\n${before.consequence}`,
          buttons: [value.decision === 'approve' ? 'Approve' : 'Reject', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
        current(context, signal);
        if (confirmation.response !== 0) return { status: 'pending' };
        const after = await canonical(context, signal, event, value.decision, cap);
        for (const key of ['id', 'sessionId', 'decisionNonce', 'payloadDigest', 'action', 'preview', 'consequence', 'expiresAt', 'securityAction', 'taintId', 'taintedTurnId', 'boundAgent']) {
          if (after[key] !== before[key]) throw new Error('Rhythm approval changed during confirmation');
        }
        if (await options.verifySession(event.sessionId) !== event.sessionId) throw new Error('Rhythm session ownership changed');
        current(context, signal);
        const status = value.decision === 'approve' ? 'approved' : 'rejected';
        const signed = await context.signer.signDecision({ approvalId: before.id, status, decisionNonce: before.decisionNonce, payloadDigest: before.payloadDigest });
        current(context, signal);
        if (!signed || typeof signed.signature !== 'string' || !signed.signature || signed.capability !== cap) throw new Error('Rhythm signature unavailable');
        // A failed response can follow a committed decision. Never replay it
        // automatically, or treat uncertainty as a successful guest decision.
        attempted.add(value.eventId);
        await readJson(context, signal, `/agent-approvals/${encodeURIComponent(before.id)}`, { method: 'PATCH', capability: cap, body: { status, signature: signed.signature } });
        const rows = await readJson(context, signal, '/agent-approvals?status=all', { capability: cap });
        const matches = Array.isArray(rows) ? rows.filter(row => row.id === before.id) : [];
        const completed = matches.length === 1 ? matches[0] : null;
        if (!completed || completed.sessionId !== before.sessionId || completed.status !== status
          || completed.actor !== `user:${context.ownerUserId}` || completed.decisionNonce !== null) throw new Error('Rhythm decision status unknown');
        return { status };
      } finally { deciding.delete(value.eventId); }
    },
  };
}
