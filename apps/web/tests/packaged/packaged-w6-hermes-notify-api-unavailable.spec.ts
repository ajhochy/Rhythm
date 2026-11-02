import { API_PORT } from './packaged-app';
// Wave-6 HERMES-03 API-unavailable edge: the durable Hermes notification inbox while the packaged Rhythm API goes away
// and comes back through the user's own "Restart local runtime" control. A host (this worker plays it: no bundled Hermes
// reads /hermes-notify, see packaged-w4-companions-hermes.spec.ts) holds the live notification stream and has ACKed one
// event visible and another only accepted when the API becomes unreachable.
// Not covered (PRODUCT GAP, reported): what the embedded Hermes child itself shows while the API is down — no shipped
// host consumes this inbox, so only the server half of the contract is observable.
import { expect, localRows, test, waitForApiEngineReadiness, expectOwnedEngineRestart, API } from './feature-test';
import { listeningPid } from './packaged-app';
import { privateActor, shortNonce, withFixtureDb } from './helpers/w2-schedules-fixture';

type Wire = { version: number; eventId: string; cursor: number; sessionId: string; hermesSessionId: string; workflowId: string;
  kind: string; text: string; referenceId: string | null; state: string };

const title = '[AI GAP:HERMES-03] while the Rhythm API is unavailable the Hermes notification inbox loses nothing: the live stream ends, an event only accepted before the outage is redelivered once with its identity, a visible one never returns, and the reconnected stream resumes from Last-Event-ID with each new event exactly once @tier:no-model';

/** One /hermes-notify/stream subscription; frames accumulate until the server or the network ends it. */
async function openNotifyStream(token: string, lastEventId?: number) {
  const controller = new AbortController();
  const response = await fetch(`${API}/hermes-notify/stream`, { signal: controller.signal,
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', ...(lastEventId === undefined ? {} : { 'last-event-id': String(lastEventId) }) } });
  expect(response.status, 'notification stream').toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const events: Wire[] = [];
  let closedByUs = false;
  const ended = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let split = buffer.indexOf('\n\n'); split >= 0; split = buffer.indexOf('\n\n')) {
          const raw = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const data = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
          if (data) {
            const event = JSON.parse(data) as Wire;
            expect(raw.match(/^id: (.*)$/m)?.[1], 'the SSE id is the durable cursor').toBe(String(event.cursor));
            events.push(event);
          }
        }
      }
    } catch { /* a vanished API resets the connection instead of closing it */ }
    return closedByUs ? 'closed-by-client' : 'ended-by-server';
  })();
  return { events, ended, close: () => { closedByUs = true; controller.abort(); } };
}

test(title, async ({ page }) => {
  // Bug: the inbox lives in API memory (an outage loses undelivered events or resets cursors so a reconnect replays old
  // ones); an event the host only accepted is dropped across the outage, or one it showed (visible) comes back; the
  // stream keeps a dead subscription open; or Last-Event-ID is ignored after recovery and the host shows an event twice.
  test.setTimeout(330_000);
  const { manifest, api, token } = await privateActor();
  const owner = manifest.ownerUserId;
  if (localRows("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('hermes_notify_origins','hermes_notify_events')").length !== 2)
    throw new Error('UNVERIFIED: the packaged API did not initialize the Hermes notification inbox — requires agent execution enabled on a SQLite local API.');
  const nonce = shortNonce();
  const sessions = ['shown', 'accepted', 'after'].map(role => ({ id: `smoke-hnu-${role}-${nonce}`, name: `[smoke] w6 hermes outage ${role} ${nonce}`,
    hermesSessionId: `smoke-hermes-${role}-${nonce}`, workflowId: `smoke-wf-${role}-${nonce}` }));
  const [shown, accepted, later] = sessions;
  const ours = (events: Wire[]) => events.filter(event => sessions.some(session => session.id === event.sessionId));
  const post = (route: string, body: unknown) => api.fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const bind = async (session: typeof shown) => {
    const response = await post('/hermes-notify/origins', { sessionId: session.id, hermesSessionId: session.hermesSessionId, workflowId: session.workflowId });
    expect(response.status, `bind ${session.id}`).toBe(201);
  };
  const ack = async (eventId: string, state: 'accepted' | 'visible') => {
    const response = await post('/hermes-notify/ack', { eventId, state });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 1, state });
  };
  const inbox = async () => ours((await api.json<{ version: number; events: Wire[] }>('/hermes-notify/events?after=0')).events);
  let seeded = false;
  let stream: Awaited<ReturnType<typeof openNotifyStream>> | undefined;
  try {
    withFixtureDb(manifest, db => db.transaction(() => {
      for (const session of sessions) expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(session.id)).toBeUndefined();
      seeded = true;
      const now = new Date().toISOString();
      const insert = db.prepare(`INSERT INTO agent_sessions
        (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,provider_id,model_id,model_mode,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const session of sessions)
        insert.run(session.id, 'coding-agent', 'coding-agent', 'closed', manifest.fixtureRoot, session.name, owner, 0, 'chat', null, null, 'fixed', now, now, now);
    })());

    // Before the outage: two linked notifications; the host showed one and only accepted the other.
    await bind(shown);
    await bind(accepted);
    const delivered = await inbox();
    expect(delivered.map(event => [event.sessionId, event.kind, event.text, event.state])).toEqual([
      [shown.id, 'progress', 'Rhythm session linked.', 'pending'], [accepted.id, 'progress', 'Rhythm session linked.', 'pending']]);
    const [shownEvent, acceptedEvent] = delivered;
    await ack(shownEvent.eventId, 'visible');
    await ack(acceptedEvent.eventId, 'accepted');
    const lastSeen = acceptedEvent.cursor;
    stream = await openNotifyStream(token, lastSeen);

    // The API becomes unavailable: the user restarts the local runtime from Agent Settings.
    expectOwnedEngineRestart();
    const apiPid = listeningPid(API_PORT);
    expect(apiPid, 'the owned API must be listening before the outage').not.toBe('');
    await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=runtime');
    await page.getByRole('button', { name: 'Restart local runtime', exact: true }).click();
    let unreachable = false;
    await expect.poll(async () => {
      try { await fetch(`${API}/hermes-notify/identity`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2_000) }); }
      catch { unreachable = true; }
      return unreachable;
    }, { timeout: 90_000, intervals: [50], message: 'the inbox must actually become unreachable during the restart' }).toBe(true);
    await expect(Promise.race([stream.ended, new Promise(resolve => setTimeout(() => resolve('still-open'), 30_000))]),
      'the live notification stream must end with the API').resolves.toBe('ended-by-server');
    expect(ours(stream.events), 'nothing at or before Last-Event-ID was streamed').toEqual([]);
    await expect(page.getByText('Local runtime restarted.', { exact: true })).toBeVisible({ timeout: 180_000 });
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    expect(listeningPid(API_PORT), 'the API process must actually have been replaced').not.toBe(apiPid);
    expect(listeningPid(API_PORT)).not.toBe('');

    // Recovery: nothing lost, nothing shown twice.
    expect(await api.json('/hermes-notify/identity')).toEqual({ version: 1, ownerUserId: owner });
    expect(await inbox(), 'the accepted event survives the outage with its identity; the visible one never returns')
      .toEqual([{ ...acceptedEvent, state: 'accepted' }]);
    expect(localRows('SELECT event_id,state FROM hermes_notify_events WHERE session_id IN (?,?) ORDER BY cursor', shown.id, accepted.id))
      .toEqual([{ event_id: shownEvent.eventId, state: 'visible' }, { event_id: acceptedEvent.eventId, state: 'accepted' }]);

    // The host reconnects where it left off; a notification created after recovery arrives exactly once.
    stream = await openNotifyStream(token, lastSeen);
    await bind(later);
    await expect.poll(() => ours(stream!.events).length, { timeout: 30_000, message: 'the post-outage notification must be streamed' }).toBe(1);
    const [laterEvent] = ours(stream.events);
    expect(laterEvent).toMatchObject({ version: 1, sessionId: later.id, hermesSessionId: later.hermesSessionId, workflowId: later.workflowId,
      kind: 'progress', text: 'Rhythm session linked.', referenceId: null, state: 'pending' });
    expect(laterEvent.cursor, 'cursors stay monotonic across the restart').toBeGreaterThan(lastSeen);
    expect([shownEvent.eventId, acceptedEvent.eventId]).not.toContain(laterEvent.eventId);
    await bind(later); // an idempotent rebind after recovery must not stream a second copy
    await ack(acceptedEvent.eventId, 'visible'); // a durable change wakes every subscriber's flush
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(ours(stream.events), 'each new event streamed exactly once').toEqual([laterEvent]);
    await ack(laterEvent.eventId, 'visible');
    expect(await inbox(), 'every event was shown once').toEqual([]);
  } finally {
    stream?.close();
    withFixtureDb(manifest, db => db.transaction(() => {
      if (!seeded) return;
      for (const session of sessions) {
        if (!db.prepare('SELECT id FROM agent_sessions WHERE id=? AND name=?').get(session.id, session.name)
          && db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(session.id)) throw new Error(`refusing to clean a session not created by this test: ${session.id}`);
        // Children first, so cleanup never depends on the API connection's ON DELETE CASCADE.
        db.prepare('DELETE FROM hermes_notify_events WHERE session_id=?').run(session.id);
        db.prepare('DELETE FROM hermes_notify_origins WHERE session_id=? AND owner_user_id=?').run(session.id, owner);
        db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=?').run(session.id, session.name, owner);
      }
    })());
    for (const session of sessions) expect(localRows('SELECT id FROM agent_sessions WHERE id=?', session.id)).toEqual([]);
  }
});
