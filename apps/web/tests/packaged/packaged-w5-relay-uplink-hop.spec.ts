// Wave-5 relay hop: the packaged Mac's real relay uplink (relay_uplink_client.ts) dialing a loopback relay stub,
// with phone prompts arriving as relay rpc frames and the transcript leaving as outbox repl rows.
// Requires a dedicated packaged window: the fixture must declare `relayLoopback` (RHYTHM_QUALIFICATION_RELAY_LOOPBACK_PORT,
// patch w5-patches/D-relay-loopback.patch) because the qualification build otherwise strips RHYTHM_RELAY_URLS
// (agent-server.mjs buildEnvironment) and main.mjs gives the synthetic actor no relay configuration. With the uplink on,
// every mirrored message queues an outbox row, so this spec must not share a window with
// packaged-w3-relay-gateway.spec.ts (its "relay_outbox stays empty without an uplink" assertion).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test as unverified } from '@playwright/test';
import { API, OwnedRecords, expect, expectOwnedEngineRestart, localRows, test, waitForApiEngineReadiness, type ObservedApi } from './feature-test';
import { API_PORT, ENGINE_PORT, listeningPid } from './packaged-app';
import { completedAssistants, engineMessages, requireDisposableFixture, textOf } from './helpers/w2-sessions-fixture';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';
import {
  SyntheticDevice, bindDesktopAuthority, createOwnedProject, deleteOwnedProject, gatewayJson, removeOwnedDirectory, type OwnedProject,
} from './helpers/w3-relay-device';
import { RelayStub, type ReplRow, type UplinkFrame } from './helpers/w5-relay-stub';

type Session = { id: string; cwd: string; projectId: string | null; sdkSessionId: string | null; ownerUserId: number | null };
const title = '[AI GAP:mobile-ai-relay-send-transcript] [AI GAP:mobile-audio-outbox-and-transcript-transport] the packaged uplink delivers a relayed prompt once across a dropped and a heartbeat-timed-out relay, keeps one outbox row per live record, and resyncs the transcript in order without duplicates @tier:no-model';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const relayLoopback = manifestPath
  ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { relayLoopback?: { url: string; bearer: string } }).relayLoopback
  : undefined;

if (!relayLoopback) {
  unverified(title, () => {
    throw new Error('UNVERIFIED: needs a packaged window whose fixture declares relayLoopback (RHYTHM_QUALIFICATION_RELAY_LOOPBACK_PORT with '
      + 'w5-patches/D-relay-loopback.patch applied and the app rebuilt); the default qualification build disables the relay uplink');
  });
} else {
  test(title, async ({ page }) => {
    // Regression caught: the uplink not presenting its bearer or announcing a different host than the phone gateway;
    // a device snapshot leaking the raw device token to the relay; an accepted relayed prompt lost or run twice when
    // the relay drops before the phone sees the ack and the phone retransmits; the outbox keeping several rows for one
    // streamed message (unbounded growth); a half-open relay never detected (no heartbeat idle terminate/redial, the
    // Mac stays "connected" while phones fall into a hole); resync after redial missing, duplicating or reordering the
    // transcript rows produced while the relay was unreachable; or an ack not pruning what it acknowledged.
    test.setTimeout(900_000);
    const manifest = requireDisposableFixture();
    const match = /^ws:\/\/127\.0\.0\.1:(\d+)\/relay\/uplink$/.exec(relayLoopback.url);
    expect(match, 'the fixture relay must be a loopback stub').not.toBeNull();
    const stub = new RelayStub(Number(match![1]), relayLoopback.bearer);
    const sessions = new OwnedRecords(page, 'sessions', 'w5-relay-hop');
    let desktop: ObservedApi | undefined;
    let transport: ScriptedSessionTransport | undefined;
    let device: SyntheticDevice | undefined;
    let project: OwnedProject | undefined;
    let session: Session | undefined;
    const nonce = randomUUID().slice(0, 8);
    let primary: unknown;
    try {
      await stub.start();
      // The dial loop backs off to 60 s while nothing listens; allow one full backoff.
      const { connection: first, hello } = await stub.connection(0, 120_000);
      const gatewayHealth = (await gatewayJson('/mobile-gateway/health')).body as { hostId: string };
      expect(hello.machineId, 'the uplink announces the same host the phone gateway serves').toBe(gatewayHealth.hostId);
      expect(hello.health).toMatchObject({ status: 'ready', hostId: gatewayHealth.hostId });
      expect(stub.refused, 'every dial presented the fixture bearer').toEqual([]);
      // Fresh relay: take the backlog and acknowledge it; the Mac prunes exactly what was acked.
      let applied = (await first.resync(0)).throughSeq;
      first.send({ ch: 'ctrl', t: 'ack', seq: applied });
      await expect.poll(() => localRows('SELECT seq FROM relay_outbox WHERE seq<=?', applied).length, { timeout: 15_000 }).toBe(0);

      desktop = await bindDesktopAuthority(page, sessions);
      transport = new ScriptedSessionTransport(desktop);
      await transport.start(sessions.prefix);
      project = await createOwnedProject(desktop, `${sessions.prefix} project`);
      const created = await desktop.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: `${sessions.prefix} hop`, cwd: project.dir, projectId: project.id, profileId: transport.profileId,
          modelMode: 'fixed', isolateWorktree: false }) });
      expect(created.status).toBe(201);
      session = await created.json() as Session;
      expect(session).toMatchObject({ ownerUserId: manifest.ownerUserId, sdkSessionId: expect.stringMatching(/^ses_/) });
      const sdk = session.sdkSessionId!;
      device = new SyntheticDevice(desktop);
      const before = first.frames.length;
      await device.pair();
      const deviceHeaders = device.headers(project.id);
      const token = deviceHeaders.authorization.replace(/^Device /, '');
      const snapshot = await first.waitFor<UplinkFrame & { devices: Array<{ id: string }> }>(
        frame => frame.ch === 'repl' && frame.t === 'devices' && (frame.devices as Array<{ id: string }>).some(row => row.id === device!.deviceId),
        30_000, 'a device snapshot carrying the newly paired device', before);
      expect(JSON.stringify(snapshot), 'the raw device token never crosses the uplink').not.toContain(token);

      const model = { providerID: transport.providerId, modelID: transport.modelId };
      const promptPath = `/mobile-gateway/opencode/session/${sdk}/prompt_async`;
      const clientId = `w5hop${nonce}`;
      device.clientMessageIds.add(clientId);
      const text = `${sessions.prefix} relay hop ${nonce}`;
      const reply = `W5-HOP-${nonce}`;
      const body = { messageID: clientId, agent: transport.profileId, model, parts: [{ type: 'text', text }] };

      // Regression caught: an oversized attachment reaches the engine/provider or reserves a successful
      // client message before rejection, or leaves the same relay connection unable to accept the next small turn.
      // mobile_gateway_surface.ts caps prompt JSON at 15 MiB (not the PTY limit). The attachment's valid base64
      // alone fills that budget; its data URL and JSON envelope put this request over the real prompt parser cap.
      const oversizeId = `w5large${nonce}`;
      device.clientMessageIds.add(oversizeId);
      const beforeOversize = (await engineMessages(sdk, project.dir)).map(message => message.info.id);
      const oversizeStarted = Date.now();
      const oversized = await first.rpc('POST', promptPath, deviceHeaders, {
        ...body, messageID: oversizeId,
        parts: [...body.parts, { type: 'file', mime: 'text/plain', filename: `${oversizeId}.txt`,
          url: `data:text/plain;base64,${'eHh4'.repeat((15 * 1024 * 1024) / 4)}` }],
      });
      expect(oversized!.status, 'an oversized attachment is refused through the real hop').toBe(413);
      expect(Date.now() - oversizeStarted, 'refusal is bounded by the uplink RPC budget plus local delivery headroom').toBeLessThan(45_000);
      expect(Buffer.byteLength(oversized!.text, 'utf8'), 'refusal never echoes the attachment').toBeLessThan(8 * 1024);
      expect(oversized!.text).not.toContain(oversizeId);
      expect((await engineMessages(sdk, project.dir)).map(message => message.info.id), 'no engine turn for the rejected payload').toEqual(beforeOversize);
      expect(localRows('SELECT client_message_id FROM mobile_prompt_idempotency WHERE owner_user_id=? AND session_id=? AND client_message_id=?',
        manifest.ownerUserId, sdk, oversizeId), 'refusal reserves no client message').toEqual([]);
      expect(transport.turnLog, 'no rejected attachment reaches the scripted provider').toEqual([]);
      expect(transport.unexpected).toEqual([]);

      // Accepted at the Mac, then the relay vanishes before the phone could see the acknowledgement.
      const turn = transport.turn(text, `${reply} `, 'done', { hold: true });
      await first.rpc('POST', promptPath, deviceHeaders, body, { awaitResponse: false });
      await Promise.race([turn.started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`the relayed prompt never ran: ${transport!.diagnostics()}`)), 90_000))]);
      first.terminate();
      const { connection: second } = await stub.connection(1, 30_000);
      const replay = await second.resync(applied);
      expect(new Set(replay.rows.map(row => `${row.tbl}:${row.pk}`)).size, 'resync sends each record once').toBe(replay.rows.length);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const retry = await second.rpc('POST', promptPath, deviceHeaders, body);
        expect(retry!.status, `retransmit ${attempt + 1} through the relay: ${retry!.text}`).toBe(204);
      }

      // Half-open relay: nothing read, no pongs. The Mac must notice by heartbeat and redial on its own.
      second.stalled = true;
      const stalledAt = Date.now();
      turn.release();
      await expect.poll(async () => completedAssistants(await engineMessages(sdk, project!.dir)).some(message => textOf(message).trim() === `${reply} done`),
        { timeout: 90_000, message: `the relayed turn must complete: ${transport.diagnostics()}` }).toBe(true);
      // One pending outbox row per live record, even though the reply was streamed through several mirror updates.
      await expect.poll(() => localRows('SELECT id FROM agent_session_messages WHERE session_id=?', session!.id).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
      expect(localRows('SELECT tbl,pk,COUNT(*) AS n FROM relay_outbox GROUP BY tbl,pk HAVING COUNT(*)>1'), 'outbox coalesces per record').toEqual([]);
      const messageIds = localRows('SELECT id FROM agent_session_messages WHERE session_id=? ORDER BY id', session.id).map(row => String(row.id));
      expect(localRows(`SELECT pk FROM relay_outbox WHERE tbl='agent_session_messages' AND pk IN (${messageIds.map(() => '?').join(',')})`, ...messageIds)
        .map(row => String(row.pk)).sort(), 'every unacked live message has exactly one pending row').toEqual([...messageIds].sort());
      await Promise.race([second.closed, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the Mac never dropped the silent relay')), 150_000))]);
      const detectedMs = second.closedAt! - stalledAt;
      expect(detectedMs, 'idle timeout, not an immediate drop').toBeGreaterThan(30_000);
      expect(detectedMs, 'detected within idle timeout + one heartbeat interval').toBeLessThan(120_000);

      // Redial and resync: everything the silent relay missed arrives once, in transcript order, matching the mirror.
      const { connection: third } = await stub.connection(2, 30_000);
      const resynced = await third.resync(applied);
      const seqs = resynced.rows.map(row => row.seq);
      expect(seqs, 'replay is in outbox order').toEqual([...seqs].sort((a, b) => a - b));
      const messageRows = resynced.rows.filter((row): row is UplinkFrame & ReplRow => row.tbl === 'agent_session_messages' && row.op === 'upsert'
        && row.row?.session_id === session!.id);
      expect(messageRows.map(row => row.pk).sort(), 'each transcript record exactly once').toEqual([...messageIds].sort());
      const live = localRows('SELECT id,role,raw_text FROM agent_session_messages WHERE session_id=? ORDER BY id', session.id);
      const replica = [...messageRows].sort((a, b) => Number(a.row!.id) - Number(b.row!.id))
        .map(row => ({ id: row.row!.id, role: row.row!.role, raw_text: row.row!.raw_text }));
      expect(replica, 'the relay replica equals the desktop transcript, in order').toEqual(live);
      expect(replica.filter(row => row.role === 'input').map(row => String(row.raw_text))).toEqual([expect.stringContaining(text)]);
      expect(replica.filter(row => row.role === 'output').map(row => String(row.raw_text).trim())).toEqual([`${reply} done`]);
      expect(resynced.rows.filter(row => row.tbl === 'agent_sessions' && row.pk === session!.id), 'the session row too').toHaveLength(1);

      // Exactly once at the engine and the provider despite the drop, two retransmits and the redial.
      const users = (await engineMessages(sdk, project.dir)).filter(message => message.info.role === 'user');
      expect(users.filter(message => textOf(message).includes(text))).toHaveLength(1);
      expect(transport.turnLog.filter(entry => entry.includes(text))).toHaveLength(1);
      expect(localRows('SELECT client_message_id FROM mobile_prompt_idempotency WHERE session_id=?', sdk)).toEqual([{ client_message_id: clientId }]);

      // Regression caught: pending replication or the client->engine idempotency mapping lives only in
      // the uplink process, or restart silently re-pairs a device and accepts its retried turn a second time.
      // Use the existing signed-host Settings control: it restarts only its owned API/engine, retains the
      // renderer and its audit log, and refuses external runtimes. No test signals a PID or changes a port.
      const beforeRestartConnections = stub.connections.length;
      const apiPid = listeningPid(API_PORT);
      const enginePid = listeningPid(ENGINE_PORT);
      expect(apiPid).toMatch(/^\d+$/);
      expect(enginePid).toMatch(/^\d+$/);
      const durableMapping = localRows('SELECT owner_user_id,project_id,session_id,client_message_id,engine_message_id FROM mobile_prompt_idempotency WHERE owner_user_id=? AND session_id=?',
        manifest.ownerUserId, sdk);
      expect(durableMapping).toHaveLength(1);
      expect(localRows(`SELECT pk FROM relay_outbox WHERE tbl='agent_session_messages' AND pk IN (${messageIds.map(() => '?').join(',')})`, ...messageIds)
        .map(row => String(row.pk)).sort(), 'the acknowledged cursor has not advanced before restart').toEqual([...messageIds].sort());
      expectOwnedEngineRestart();
      await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=runtime');
      await page.getByRole('button', { name: 'Restart local runtime', exact: true }).click();
      await expect(page.getByText('Local runtime restarted.', { exact: true })).toBeVisible({ timeout: 180_000 });
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
      expect(listeningPid(API_PORT), 'the uplink-owning API process was replaced').not.toBe(apiPid);
      expect(listeningPid(API_PORT)).toMatch(/^\d+$/);
      expect(listeningPid(ENGINE_PORT), 'the owned engine process was replaced').not.toBe(enginePid);
      expect(listeningPid(ENGINE_PORT)).toMatch(/^\d+$/);
      await expect.poll(() => third.closedAt, { timeout: 15_000, message: 'the prior uplink connection closed' }).not.toBeUndefined();
      const { connection: fourth, hello: restartedHello } = await stub.connection(beforeRestartConnections, 120_000);
      expect(restartedHello.machineId).toBe(hello.machineId);
      expect(restartedHello.health).toMatchObject({ status: 'ready', hostId: gatewayHealth.hostId });
      expect(stub.refused).toEqual([]);
      const restoredDevices = await fourth.waitFor<UplinkFrame & { devices: Array<Record<string, unknown>> }>(
        frame => frame.ch === 'repl' && frame.t === 'devices'
          && (frame.devices as Array<Record<string, unknown>>).some(row => row.id === device!.deviceId),
        30_000, 'the same paired device after process restart');
      expect(restoredDevices.devices.find(row => row.id === device!.deviceId)).toMatchObject({ user_id: manifest.ownerUserId, revoked_at: null });
      expect(JSON.stringify(restoredDevices), 'restart replicates only device verifiers').not.toContain(token);
      expect(localRows('SELECT id,role,raw_text FROM agent_session_messages WHERE session_id=? ORDER BY id', session.id),
        'durable desktop transcript survives the restart unchanged').toEqual(live);
      expect(localRows('SELECT owner_user_id,project_id,session_id,client_message_id,engine_message_id FROM mobile_prompt_idempotency WHERE owner_user_id=? AND session_id=?',
        manifest.ownerUserId, sdk), 'the accepted mapping survives process replacement').toEqual(durableMapping);
      expect(localRows(`SELECT pk FROM relay_outbox WHERE tbl='agent_session_messages' AND pk IN (${messageIds.map(() => '?').join(',')})`, ...messageIds)
        .map(row => String(row.pk)).sort(), 'every unacked message is still durably pending').toEqual([...messageIds].sort());
      const restartedReplay = await fourth.resync(applied);
      expect(restartedReplay.rows.map(row => row.seq), 'restart replay retains outbox order')
        .toEqual(restartedReplay.rows.map(row => row.seq).sort((a, b) => a - b));
      const restartedMessages = restartedReplay.rows.filter((row): row is UplinkFrame & ReplRow => row.tbl === 'agent_session_messages'
        && row.op === 'upsert' && row.row?.session_id === session!.id);
      expect(restartedMessages.map(row => row.pk).sort(), 'one replay row for each durable message after restart').toEqual([...messageIds].sort());
      expect([...restartedMessages].sort((a, b) => Number(a.row!.id) - Number(b.row!.id))
        .map(row => ({ id: row.row!.id, role: row.row!.role, raw_text: row.row!.raw_text })), 'restarted replica equals the same transcript').toEqual(live);
      expect((await fourth.rpc('POST', promptPath, deviceHeaders, body))!.status, 'the same device retries the accepted message after restart').toBe(204);
      expect((await engineMessages(sdk, project.dir)).filter(message => message.info.role === 'user' && textOf(message).includes(text))).toHaveLength(1);
      expect(transport.turnLog.filter(entry => entry.includes(text))).toHaveLength(1);
      expect(localRows('SELECT owner_user_id,project_id,session_id,client_message_id,engine_message_id FROM mobile_prompt_idempotency WHERE owner_user_id=? AND session_id=?',
        manifest.ownerUserId, sdk), 'retry creates no second accepted mapping').toEqual(durableMapping);

      applied = restartedReplay.throughSeq;
      fourth.send({ ch: 'ctrl', t: 'ack', seq: applied });
      await expect.poll(() => localRows(`SELECT pk FROM relay_outbox WHERE pk IN (${messageIds.map(() => '?').join(',')}) OR pk=?`, ...messageIds, session!.id).length,
        { timeout: 15_000, message: 'the ack prunes everything it acknowledged' }).toBe(0);
      expect(transport.unexpected).toEqual([]);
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
        } catch (error) { errors.push(error); }
      }
      if (desktop && project) { try { await deleteOwnedProject(desktop, project); } catch (error) { errors.push(error); } }
      if (transport) { try { await transport.cleanup(); } catch (error) { errors.push(error); } }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (project && errors.length === 0) { try { await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); } }
      try { await stub.stop(); } catch (error) { errors.push(error); }
      if (primary !== undefined) throw primary;
      if (errors.length) throw new AggregateError(errors, 'owned relay hop cleanup failed');
    }
  });
}
