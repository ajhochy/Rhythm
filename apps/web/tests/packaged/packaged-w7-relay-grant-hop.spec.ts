// Wave-7 relay grant hop: a remote-desktop grant issued through the real relay hop rather than a direct gateway call.
// The relay's POST /relay/mobile-environments/:id/connect (relay_gateway_routes.ts) forwards exactly one rpc frame over the
// Mac's uplink — POST /mobile-gateway/bootstrap/connect, `authorization: Bearer <owner session>`, body {environmentId, deviceName}
// — and only accepts a 201 whose hostId/userId match the enrollment; device routes are tunneled the same way with the phone's
// `Device` header (tunnelRequest → forwardedHeaders). The loopback stub (helpers/w5-relay-stub.ts) plays that relay half, so
// the packaged Mac's real relay_uplink_client.ts decodes the frame, dispatches it to its own gateway and answers over the hop.
// Grant semantics on the direct listener (refusals, rotation, re-issue, pairing-code expiry) are packaged-w6-relay-grants.spec.ts.
// Requires a dedicated packaged window whose fixture declares `relayLoopback` (see packaged-w5-relay-uplink-hop.spec.ts); runs
// serially with that spec (both bind the fixture's stub port).
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test as unverified } from '@playwright/test';
import { OwnedRecords, expect, localRows, test, type ObservedApi } from './feature-test';
import { openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import {
  bindDesktopAuthority, createOwnedProject, deleteOwnedProject, gatewayJson, removeOwnedDirectory, type OwnedProject,
} from './helpers/w3-relay-device';
import { RelayStub, type UplinkFrame } from './helpers/w5-relay-stub';

const title = '[AI GAP:relay-remote-desktop-attach] a remote-desktop grant issued through the relay hop (bootstrap/connect forwarded over the Mac uplink) is minted for the signed-in owner, stored and replicated only as a verifier, reads owned projects through the hop, and is refused through the hop once revoked @tier:no-model';

type Grant = { deviceId: string; hostId: string; userId: number; deviceToken: string };
type DevicesFrame = UplinkFrame & { devices: Array<Record<string, unknown>> };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const REVOKED = { error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked device token' } };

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
    // Regression caught: the uplink mangling the forwarded bootstrap (bearer/content-type headers or the base64 body lost →
    // 401/400 instead of 201), or a 201 grant body not surviving the response frame; a grant minted for another user or
    // announcing a host other than the one the uplink enrolled (the relay would reject it as "Invalid bootstrap grant");
    // the raw device token persisted locally or shipped up the uplink in the device snapshot instead of its verifier (or
    // the snapshot not pushed at all, so the relay cannot authenticate the new desktop); the Mac trusting the hop instead of
    // re-authenticating the tunneled Device header; and revocation not refusing the grant on tunneled device routes or not
    // replicating revoked_at, so the relay keeps admitting it.
    test.setTimeout(240_000);
    const manifest = requireDisposableFixture();
    const match = /^ws:\/\/127\.0\.0\.1:(\d+)\/relay\/uplink$/.exec(relayLoopback.url);
    expect(match, 'the fixture relay must be a loopback stub').not.toBeNull();
    const stub = new RelayStub(Number(match![1]), relayLoopback.bearer);
    const sessions = new OwnedRecords(page, 'sessions', 'w7-relay-grant-hop');
    const deviceName = `[smoke] w7 relay grant hop ${randomUUID().slice(0, 8)}`;
    const ownerBearer = `Bearer ${readFileSync(manifest.syntheticActor!.tokenPath, 'utf8')}`;
    let desktop: ObservedApi | undefined;
    let project: OwnedProject | undefined;
    let deviceId: string | undefined;
    let primary: unknown;
    const deviceRows = () => localRows('SELECT id,name,user_id,token_verifier,revoked_at FROM mobile_devices WHERE name=?', deviceName);
    try {
      await stub.start();
      // The dial loop backs off to 60 s while nothing listens; allow one full backoff.
      const { connection: hop, hello } = await stub.connection(0, 120_000);
      const { hostId } = (await gatewayJson('/mobile-gateway/health')).body as { hostId: string };
      expect(hello.machineId, 'the uplink enrolls the host the gateway serves').toBe(hostId);
      expect(stub.refused, 'the uplink presented the fixture bearer').toEqual([]);

      desktop = await bindDesktopAuthority(page, sessions);
      project = await createOwnedProject(desktop, `${sessions.prefix} grant hop`);
      expect(deviceRows(), 'nothing minted before the hop').toEqual([]);

      // Exactly the frame relay_gateway_routes.ts sends for /relay/mobile-environments/:id/connect.
      const beforeGrant = hop.frames.length;
      const issued = await hop.rpc('POST', '/mobile-gateway/bootstrap/connect', { authorization: ownerBearer }, { environmentId: hello.machineId, deviceName });
      expect(issued!.status, `bootstrap/connect over the hop: ${issued!.text}`).toBe(201);
      const grant = issued!.body as Grant;
      expect(Object.keys(grant).sort()).toEqual(['deviceId', 'deviceToken', 'hostId', 'userId']);
      // The relay's own acceptance check: the grant is bound to the enrolled host and the authenticated owner.
      expect(grant).toMatchObject({ hostId: hello.machineId, userId: manifest.ownerUserId,
        deviceId: expect.stringMatching(/^[a-f0-9]{64}$/), deviceToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      deviceId = grant.deviceId;
      const verifier = sha256(grant.deviceToken);
      const stored = deviceRows();
      expect(stored, 'one owner device holding only the verifier').toEqual([{ id: grant.deviceId, name: deviceName, user_id: manifest.ownerUserId,
        token_verifier: verifier, revoked_at: null }]);
      expect(JSON.stringify(stored)).not.toContain(grant.deviceToken);

      // The mint is replicated to the relay as a verifier (what the relay authenticates the desktop against), never the token.
      const minted = await hop.waitFor<DevicesFrame>(frame => frame.ch === 'repl' && frame.t === 'devices'
        && (frame.devices as DevicesFrame['devices']).some(row => row.id === grant.deviceId && row.revoked_at === null),
        30_000, 'a device snapshot carrying the minted grant', beforeGrant);
      expect(minted.devices.find(row => row.id === grant.deviceId)).toMatchObject({ user_id: manifest.ownerUserId, host_id: hostId, token_verifier: verifier });
      expect(JSON.stringify(minted), 'the raw grant never crosses the uplink').not.toContain(grant.deviceToken);

      // The grant works on a device route tunneled through the hop; the Mac re-authenticates the forwarded header itself.
      const projects = await hop.rpc('GET', '/mobile-gateway/projects', { authorization: `Device ${grant.deviceToken}` });
      expect(projects!.status, `projects over the hop: ${projects!.text}`).toBe(200);
      expect((projects!.body as { projects: Array<{ id: string }> }).projects.map(row => row.id)).toContain(project.id);
      const forged = await hop.rpc('GET', '/mobile-gateway/projects', { authorization: `Device ${grant.deviceToken.slice(0, -1)}${grant.deviceToken.endsWith('A') ? 'B' : 'A'}` });
      expect(forged, 'the Mac does not trust the hop for device auth').toMatchObject({ status: 401, body: REVOKED });

      // Revoked from the desktop: refused on every tunneled device route, and the revocation is replicated to the relay.
      const beforeRevoke = hop.frames.length;
      expect((await desktop.fetch(`/mobile-gateway/devices/${encodeURIComponent(grant.deviceId)}`, { method: 'DELETE' })).status, 'desktop revocation').toBe(204);
      await hop.waitFor<DevicesFrame>(frame => frame.ch === 'repl' && frame.t === 'devices'
        && (frame.devices as DevicesFrame['devices']).some(row => row.id === grant.deviceId && typeof row.revoked_at === 'string'),
        30_000, 'a device snapshot carrying the revocation', beforeRevoke);
      for (const route of ['/mobile-gateway/projects', '/mobile-gateway/profile-catalog'])
        expect(await hop.rpc('GET', route, { authorization: `Device ${grant.deviceToken}` }), `${route} over the hop with a revoked grant`)
          .toMatchObject({ status: 401, body: REVOKED });
    } catch (error) { primary = error; }
    finally {
      const errors: unknown[] = [];
      try {
        if (deviceId && desktop && localRows('SELECT revoked_at FROM mobile_devices WHERE id=? AND name=?', deviceId, deviceName)[0]?.revoked_at === null)
          expect((await desktop.fetch(`/mobile-gateway/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' })).status).toBe(204);
        if (deviceId) {
          const db = openFixtureDb(manifest.dbPath);
          try {
            const owned = db.prepare('SELECT id,name,user_id FROM mobile_devices WHERE id=?').all(deviceId);
            if (owned.length) {
              expect(owned, 'refusing to delete a device this test did not mint').toEqual([{ id: deviceId, name: deviceName, user_id: manifest.ownerUserId }]);
              db.prepare('DELETE FROM mobile_devices WHERE id=? AND name=? AND user_id=?').run(deviceId, deviceName, manifest.ownerUserId);
            }
          } finally { db.close(); }
        }
        expect(deviceRows()).toEqual([]);
      } catch (error) { errors.push(error); }
      try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(error); }
      if (project) try { if (desktop) await deleteOwnedProject(desktop, project); await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); }
      try { await stub.stop(); } catch (error) { errors.push(error); }
      if (primary !== undefined) throw primary;
      if (errors.length) throw new AggregateError(errors, 'owned relay grant hop cleanup failed');
    }
  });
}
