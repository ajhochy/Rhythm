'use strict';
const assert = require('node:assert/strict');

// Fixture admission only. Accepted requests still enter the signed product
// router's Device, owner, project and operation guards without altered headers.
function createClientRouteAdmission(scope) {
  assert.equal(scope && typeof scope === 'object', true);
  assert.match(scope.sdkSessionId, /^ses_[A-Za-z0-9]+$/);
  assert.match(scope.projectId, /^[A-Za-z0-9_-]{1,128}$/);
  const session = scope.sdkSessionId;
  const base = '/relay/mobile-gateway';
  const reads = new Map([
    ['/relay/health', []], [`${base}/health`, []],
    [`${base}/projects`, []], [`${base}/profile-catalog`, []],
    [`${base}/chat-catalog`, ['archived', 'cursor', 'limit', 'search']],
    [`${base}/agent-activity`, ['source', 'status', 'profileId', 'projectId', 'cursor', 'limit']],
    [`${base}/events`, []], [`${base}/sessions/${session}/events`, []],
    [`${base}/sessions/${session}/state`, ['identity']],
    ...['config', 'provider', 'provider/auth', 'agent', 'permission', 'question',
      'global/health', 'session', 'session/status', 'path', 'project', 'project/current',
      'mcp', 'lsp', 'formatter'].map(route => [`${base}/opencode/${route}`, []]),
    [`${base}/opencode/experimental/session`, ['archived', 'cursor', 'limit', 'search']],
    [`${base}/opencode/session/${session}`, []],
    [`${base}/opencode/session/${session}/message`, ['limit', 'before']],
    [`${base}/opencode/session/${session}/children`, []],
    [`${base}/opencode/session/${session}/todo`, []],
    [`${base}/opencode/session/${session}/diff`, ['messageID']],
  ]);
  return (method, rawUrl) => {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || !rawUrl.startsWith('/')
      || rawUrl.startsWith('//') || /[\\#\r\n\0]/.test(rawUrl)) return false;
    let url;
    try { url = new URL(rawUrl, 'http://127.0.0.1:4100'); } catch { return false; }
    // No encoded path or URL normalization may enlarge the fixed inventory.
    if (rawUrl.split('?')[0] !== url.pathname || url.pathname.includes('%')) return false;
    let allowed;
    if (method === 'GET') allowed = reads.get(url.pathname);
    else if (method === 'POST' && url.pathname === `${base}/opencode/session/${session}/prompt_async`) allowed = [];
    else if (method === 'PATCH' && url.pathname === `${base}/sessions/${session}/state`) allowed = ['identity'];
    if (!allowed) return false;
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length || keys.some(key => !allowed.includes(key))) return false;
    return [...url.searchParams.values()].every(value => value.length <= 256 && !/[\r\n\0]/.test(value));
  };
}

// Only sockets accepted by this exact fixture HTTP server enter the supplied
// set. No PID/port discovery, timer change, manufactured online state or frame.
function createOwnedUplinkFreeze({ uplink, sockets, setHeld, owner, now = Date.now }) {
  assert.equal(Number.isSafeInteger(owner.userId) && owner.userId > 0, true);
  assert.equal(typeof owner.hostId === 'string' && owner.hostId.length > 0, true);
  let paused;
  let frozenAt = null;
  let frozenLastUplinkAt = null;
  let frozenGeneration;
  let requestsWhileFrozen = 0;
  let activeRequests = 0;
  const isLocalRead = rawUrl => ['/relay/health', '/relay/mobile-gateway/health',
    '/relay/mobile-gateway/events'].includes(rawUrl.split('?')[0]);
  return {
    observeRequest(rawUrl, response) {
      // Health and hub SSE are local to the real relay. Every other admitted
      // request is conservatively treated as a possible RPC (including reads).
      if (isLocalRead(rawUrl)) return;
      if (paused) requestsWhileFrozen++;
      activeRequests++;
      let done = false;
      const finish = () => { if (!done) { done = true; activeRequests--; } };
      response.once('finish', finish); response.once('close', finish);
    },
    freeze() {
      assert.equal(paused, undefined);
      assert.equal(frozenAt, null);
      assert.equal(activeRequests, 0);
      assert.equal(uplink.isMacOnline(), true);
      const origin = uplink.currentOrigin();
      assert.equal(!!origin, true);
      assert.equal(origin.userId, owner.userId);
      assert.equal(origin.hostId, owner.hostId);
      assert.equal(sockets.size, 1);
      const socket = [...sockets][0];
      assert.equal(socket.destroyed, false);
      assert.equal(socket.isPaused(), false);
      frozenGeneration = origin.generation;
      frozenLastUplinkAt = uplink.getLastUplinkAt();
      assert.equal(typeof frozenLastUplinkAt, 'string');
      assert.equal(Number.isFinite(Date.parse(frozenLastUplinkAt)), true);
      setHeld(true);
      paused = socket;
      frozenAt = now();
      requestsWhileFrozen = 0;
      socket.pause();
      assert.equal(socket.isPaused(), true);
      return this.status();
    },
    release() {
      if (paused && !paused.destroyed) paused.resume();
      paused = undefined;
      setHeld(false);
      return this.status();
    },
    status() {
      const origin = uplink.currentOrigin();
      return { frozen: !!paused, frozenAt, frozenLastUplinkAt, requestsWhileFrozen,
        activeRequests, elapsedMs: frozenAt === null ? null : now() - frozenAt,
        pausedSocketClosed: !!paused && paused.destroyed,
        // Necessary evidence only, not a claim that the product idle timer fired.
        // A later actual body must also prove the real offline response and recovery.
        idleWindowUncontaminated: !!paused && requestsWhileFrozen === 0
          && frozenLastUplinkAt === uplink.getLastUplinkAt()
          && now() - Date.parse(frozenLastUplinkAt) > 60_000,
        sameGeneration: !!origin && origin.generation === frozenGeneration };
    },
  };
}

module.exports = { createClientRouteAdmission, createOwnedUplinkFreeze };
