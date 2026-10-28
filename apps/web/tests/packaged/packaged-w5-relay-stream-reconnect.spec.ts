// Wave-5 device stream reconnect against the packaged mobile gateway (127.0.0.1:4002), the listener every relay rpc
// frame and relayed SSE stream is dispatched to. A paired device's live stream drops mid-turn; the turn finishes while
// no stream is open; the device reconnects (sending Last-Event-ID like an EventSource would) and refetches the
// transcript. What a reconnecting client must end up with: every message exactly once, the missed completion
// recovered from the authoritative transcript, and no event id from the dropped stream delivered again.
// Not asserted (PRODUCT GAP, see report): event-level replay of the missed frames from Last-Event-ID. The gateway
// keeps its dedupe set per request (mobile_sse_proxy.ts `seen`, created per stream) and the hub subscription is
// live-only, so the transcript refetch is the only recovery path that exists.
import { randomUUID } from 'node:crypto';
import { OwnedRecords, expect, localRows, test, type ObservedApi } from './feature-test';
import { completedAssistants, engineMessages, requireDisposableFixture, textOf } from './helpers/w2-sessions-fixture';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';
import {
  GATEWAY, SyntheticDevice, bindDesktopAuthority, createOwnedProject, deleteOwnedProject, removeOwnedDirectory,
  type OwnedProject, type SseFrame,
} from './helpers/w3-relay-device';

type Session = { id: string; cwd: string; projectId: string | null; sdkSessionId: string | null; ownerUserId: number | null };
type DeviceMessage = { info: { id: string; role: string; time?: { completed?: number } }; parts?: Array<{ type?: string; text?: string }> };

const title = '[AI GAP:relay-remote-desktop-attach] a device stream dropped mid-turn reconnects with Last-Event-ID, recovers the missed completion from the transcript once, and never re-delivers an event id from the dropped stream @tier:no-model';

/** One device stream with caller headers (Last-Event-ID); same framing as SyntheticDevice.stream. */
async function openStream(device: SyntheticDevice, sessionId: string, projectId: string, extra: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(`${GATEWAY}/mobile-gateway/sessions/${encodeURIComponent(sessionId)}/events`, {
    headers: { ...device.headers(projectId, extra), accept: 'text/event-stream' }, signal: controller.signal });
  expect(response.status, 'device session stream').toBe(200);
  const frames: SseFrame[] = [];
  let closedByUs = false;
  const ended = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let split = buffer.indexOf('\n\n');
        while (split >= 0) {
          const raw = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const id = raw.match(/^id: (.*)$/m)?.[1];
          const data = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
          if (data) frames.push({ id, data, payload: JSON.parse(data) as unknown });
          split = buffer.indexOf('\n\n');
        }
      }
    } catch (error) { if (!closedByUs) throw error; }
    return closedByUs ? 'closed-by-client' : 'ended-by-server';
  })();
  void ended.catch(() => {});
  return { frames, ended, close: () => { closedByUs = true; controller.abort(); } };
}

const ids = (frames: SseFrame[]) => frames.map(frame => frame.id).filter((id): id is string => Boolean(id));

test(title, async ({ page }) => {
  // Regression caught: a reconnecting device (or relay re-subscribe) receiving an event id it already folded from the
  // dropped stream (duplicate parts/messages on the phone), the transcript refetch missing or duplicating the turn
  // that completed while no stream was open, the refetched assistant left incomplete/stale, or the new stream not
  // carrying the next turn's live events.
  test.setTimeout(420_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w5-relay-reconnect');
  let desktop: ObservedApi | undefined;
  let transport: ScriptedSessionTransport | undefined;
  let device: SyntheticDevice | undefined;
  let project: OwnedProject | undefined;
  let session: Session | undefined;
  const nonce = randomUUID().slice(0, 8);
  let primary: unknown;
  try {
    desktop = await bindDesktopAuthority(page, sessions);
    transport = new ScriptedSessionTransport(desktop);
    await transport.start(sessions.prefix);
    project = await createOwnedProject(desktop, `${sessions.prefix} project`);
    const created = await desktop.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `${sessions.prefix} reconnect`, cwd: project.dir, projectId: project.id, profileId: transport.profileId,
        modelMode: 'fixed', isolateWorktree: false }) });
    expect(created.status).toBe(201);
    session = await created.json() as Session;
    expect(session).toMatchObject({ projectId: project.id, ownerUserId: manifest.ownerUserId, sdkSessionId: expect.stringMatching(/^ses_/) });
    const sdk = session.sdkSessionId!;
    const dir = project.dir;
    device = new SyntheticDevice(desktop);
    await device.pair();
    const model = { providerID: transport.providerId, modelID: transport.modelId };
    const prompt = async (clientId: string, text: string) => {
      device!.clientMessageIds.add(clientId);
      const sent = await device!.fetch(`/mobile-gateway/opencode/session/${sdk}/prompt_async`, { method: 'POST', projectId: project!.id,
        body: { messageID: clientId, agent: transport!.profileId, model, parts: [{ type: 'text', text }] } });
      expect(sent.status, `prompt ${clientId}: ${sent.text}`).toBe(204);
    };

    // Turn 1 streams its first chunk to the open device stream, then the link drops while the turn is still held.
    const first = `${sessions.prefix} reconnect first ${nonce}`;
    const head = `W5-RECONNECT-HEAD-${nonce} `;
    const tail = `W5-RECONNECT-TAIL-${nonce}`;
    const turn1 = transport.turn(first, head, tail, { hold: true });
    const dropped = await openStream(device, sdk, project.id);
    await prompt(`w5r1${nonce}`, first);
    await Promise.race([turn1.started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`turn 1 never started: ${transport!.diagnostics()}`)), 90_000))]);
    await expect.poll(() => dropped.frames.some(frame => frame.data.includes(head.trim())),
      { timeout: 30_000, message: 'the dropped stream must have carried the first chunk' }).toBe(true);
    const droppedIds = ids(dropped.frames);
    const lastSeen = droppedIds.at(-1);
    expect(lastSeen, 'the gateway labels device events with ids').toBeDefined();
    dropped.close();
    expect(await dropped.ended).toBe('closed-by-client');
    expect(dropped.frames.some(frame => frame.data.includes(tail)), 'the tail cannot have reached the dropped stream').toBe(false);

    // The turn completes while no device stream is open.
    turn1.release();
    await expect.poll(async () => completedAssistants(await engineMessages(sdk, dir)).some(message => textOf(message).trim() === head + tail),
      { timeout: 90_000, message: `turn 1 must complete offline: ${transport.diagnostics()}` }).toBe(true);

    // Reconnect exactly as a client resumes: Last-Event-ID, then the authoritative transcript refetch.
    const resumed = await openStream(device, sdk, project.id, { 'last-event-id': lastSeen! });
    const transcript = await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message`, { projectId: project.id });
    expect(transcript.status).toBe(200);
    const engine = await engineMessages(sdk, dir);
    const recovered = transcript.body as DeviceMessage[];
    expect(recovered.map(message => message.info.id), 'refetch matches the engine, once each').toEqual(engine.map(message => message.info.id));
    expect(new Set(recovered.map(message => message.info.id)).size).toBe(recovered.length);
    const assistants = recovered.filter(message => message.info.role === 'assistant');
    expect(assistants, 'exactly one assistant message for turn 1').toHaveLength(1);
    expect(assistants[0].info.time?.completed, 'the missed completion is recovered').toEqual(expect.any(Number));
    expect((assistants[0].parts ?? []).filter(part => part.type === 'text').map(part => part.text).join('').trim()).toBe(head + tail);

    // The resumed stream is live: turn 2's events arrive on it, and nothing from the dropped stream is re-delivered.
    const second = `${sessions.prefix} reconnect second ${nonce}`;
    const secondReply = `W5-RECONNECT-TWO-${nonce}`;
    transport.turn(second, secondReply, '', { hold: false });
    await prompt(`w5r2${nonce}`, second);
    await expect.poll(async () => completedAssistants(await engineMessages(sdk, dir)).some(message => textOf(message).trim() === secondReply),
      { timeout: 90_000, message: `turn 2 must complete: ${transport.diagnostics()}` }).toBe(true);
    await expect.poll(() => resumed.frames.some(frame => frame.data.includes(secondReply)),
      { timeout: 30_000, message: 'the resumed stream must carry the next turn live' }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    resumed.close();
    const resumedIds = ids(resumed.frames);
    expect(resumedIds.filter(id => droppedIds.includes(id)), 'no event id from the dropped stream is delivered again').toEqual([]);
    expect(resumedIds.length - new Set(resumedIds).size, 'no event id twice on the resumed stream').toBe(0);

    // Both turns once, in order, at the engine, the transport and the desktop mirror.
    const final = await engineMessages(sdk, dir);
    expect(completedAssistants(final).map(message => textOf(message).trim())).toEqual([head + tail, secondReply]);
    expect(transport.turnLog.filter(text => text.includes(first))).toHaveLength(1);
    expect(transport.turnLog.filter(text => text.includes(second))).toHaveLength(1);
    expect(transport.unexpected).toEqual([]);
    await expect.poll(async () => (await desktop!.json<{ messages: Array<{ role: string; rawText: string }> }>(`/agent-sessions/${session!.id}`)).messages
      .filter(message => message.role === 'output').map(message => message.rawText.trim()),
    { timeout: 30_000, message: 'the desktop mirror holds each reply once' }).toEqual([head + tail, secondReply]);
  } catch (error) { primary = error; }
  finally {
    const errors: unknown[] = [];
    if (device) { try { await device.cleanup(session?.sdkSessionId ? [session.sdkSessionId] : []); } catch (error) { errors.push(error); } }
    if (desktop && session && project) {
      try {
        if (!page.isClosed()) await page.goto('rhythm://app/index.html#/tools/agent-tools');
        for (const row of localRows('SELECT id,cwd,owner_user_id,sdk_session_id FROM agent_sessions WHERE cwd=?', project.dir)) {
          expect(row, 'cleanup ownership guard').toMatchObject({ id: session.id, cwd: project.dir, owner_user_id: manifest.ownerUserId, sdk_session_id: session.sdkSessionId });
          expect((await desktop.fetch(`/agent-sessions/${session.id}/hard`, { method: 'DELETE' })).status).toBe(204);
        }
        expect(localRows('SELECT id FROM agent_sessions WHERE cwd=?', project.dir)).toEqual([]);
      } catch (error) { errors.push(error); }
    }
    if (desktop && project) { try { await deleteOwnedProject(desktop, project); } catch (error) { errors.push(error); } }
    if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(error); } }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (project && errors.length === 0) { try { await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); } }
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned relay reconnect cleanup failed');
  }
});
