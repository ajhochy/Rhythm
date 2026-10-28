// Wave-6 relay device grants against the packaged mobile gateway (127.0.0.1:4002). A secondary desktop's grant is minted
// by the relay forwarding POST /mobile-gateway/bootstrap/connect over the uplink to exactly this listener
// (relay_gateway_routes.ts → uplink.sendRpc), so calling it here with the signed-in owner's bearer exercises the Mac half
// of grant issuance, rotation and revocation; the paired-device code path is the other credential, and its pairing code
// is the only credential in the chain that expires.
// Not covered (reported): the Electron custody's encrypted-at-rest copy of the grant. The qualification build replaces
// safeStorage with an unavailable stub and forces RHYTHM_REMOTE_ATTACH=false for the synthetic actor (main.mjs:167-178),
// so no grant is ever stored there in a packaged fixture run; device grants themselves carry no expiry (PRODUCT GAP).
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { OwnedRecords, expect, localRows, test, type ObservedApi } from './feature-test';
import { openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import {
  bindDesktopAuthority, createOwnedProject, deleteOwnedProject, gatewayJson, removeOwnedDirectory, type OwnedProject, type PairingOffer,
} from './helpers/w3-relay-device';

const title = '[AI GAP:relay-remote-desktop-attach] a relay-issued device grant is minted only for the signed-in owner on this Mac, stored only as a verifier, rotates on re-issue, is refused everywhere once revoked or superseded, and an expired pairing code grants nothing @tier:no-model';

type Grant = { deviceId: string; hostId: string; userId: number; deviceToken: string };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const REVOKED = { error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked device token' } };

test(title, async ({ page }) => {
  // Regression caught: the bootstrap grant route minting for a missing/Device/foreign credential or another Mac's
  // environment id; the raw device token persisted (or listed) instead of its verifier; a re-issue that keeps the previous
  // token valid (two live grants for one desktop) or a revoked token resurrected by the re-issue that un-revokes the row;
  // a revoked grant still reading owned projects; or an expired pairing code redeemed, consumed, or turned into a device.
  test.setTimeout(180_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w6-relay-grants');
  const deviceName = `[smoke] w6 relay grant ${randomUUID().slice(0, 8)}`;
  const expiredName = `${deviceName} expired`;
  const bearer = `Bearer ${readFileSync(manifest.syntheticActor!.tokenPath, 'utf8')}`;
  let desktop: ObservedApi | undefined;
  let project: OwnedProject | undefined;
  let deviceId: string | undefined;
  let pairingCodeId: string | undefined;
  let primary: unknown;
  const connect = (headers: Record<string, string>, body: unknown) => gatewayJson('/mobile-gateway/bootstrap/connect', { method: 'POST', headers, body });
  const projectsWith = (token: string) => gatewayJson('/mobile-gateway/projects', { headers: { authorization: `Device ${token}` } });
  const deviceRows = () => localRows('SELECT id,name,user_id,token_verifier,revoked_at FROM mobile_devices WHERE name LIKE ?', `${deviceName}%`);
  try {
    desktop = await bindDesktopAuthority(page, sessions);
    project = await createOwnedProject(desktop, `${sessions.prefix} grants`);
    const { hostId } = (await gatewayJson('/mobile-gateway/health')).body as { hostId: string };
    expect(hostId).toEqual(expect.any(String));

    // Only the signed-in owner's bearer, for this Mac's own environment, mints a grant.
    // (An unknown bearer is deliberately not sent: the verifier falls back to the production cloud /auth/me.)
    for (const [headers, status, label] of [[{}, 401, 'no credential'], [{ authorization: 'Device not-a-grant' }, 401, 'a device credential']] as const) {
      const refused = await connect(headers, { environmentId: hostId, deviceName });
      expect(refused.status, `bootstrap with ${label}`).toBe(status);
      expect((refused.body as typeof REVOKED).error.code).toBe('UNAUTHORIZED');
    }
    expect(await connect({ authorization: bearer }, { environmentId: randomUUID(), deviceName }), 'another Mac\'s environment')
      .toMatchObject({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'Mobile environment not found' } } });
    expect((await connect({ authorization: bearer }, { environmentId: hostId })).status, 'a grant needs a device name').toBe(400);
    expect(deviceRows(), 'no refused request created a device').toEqual([]);

    const issue = async () => {
      const issued = await connect({ authorization: bearer }, { environmentId: hostId, deviceName });
      expect(issued.status, `bootstrap grant: ${issued.text}`).toBe(201);
      const grant = issued.body as Grant;
      expect(Object.keys(grant).sort()).toEqual(['deviceId', 'deviceToken', 'hostId', 'userId']);
      expect(grant).toMatchObject({ hostId, userId: manifest.ownerUserId, deviceId: expect.stringMatching(/^[a-f0-9]{64}$/), deviceToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
      deviceId = grant.deviceId;
      const rows = deviceRows();
      expect(rows, 'one device per desktop name, holding only the verifier').toEqual([{ id: grant.deviceId, name: deviceName, user_id: manifest.ownerUserId,
        token_verifier: sha256(grant.deviceToken), revoked_at: null }]);
      expect(JSON.stringify(rows)).not.toContain(grant.deviceToken);
      return grant;
    };

    const first = await issue();
    const listed = await desktop.json<Array<Record<string, unknown>>>('/mobile-gateway/devices');
    expect(listed.filter(row => row.id === first.deviceId)).toEqual([expect.objectContaining({ name: deviceName, userId: manifest.ownerUserId, revokedAt: null })]);
    expect(JSON.stringify(listed)).not.toContain(first.deviceToken);
    expect(JSON.stringify(listed)).not.toMatch(/verifier/i);
    const readable = await projectsWith(first.deviceToken);
    expect(readable.status, 'a live grant reads the owner\'s projects').toBe(200);
    expect((readable.body as { projects: Array<{ id: string }> }).projects.map(row => row.id)).toContain(project.id);

    // Re-issue without revocation: the same device, a new token, and the previous grant is dead.
    const second = await issue();
    expect(second.deviceId, 'a re-issue is the same device').toBe(first.deviceId);
    expect(second.deviceToken).not.toBe(first.deviceToken);
    expect(await projectsWith(first.deviceToken), 'a superseded grant').toMatchObject({ status: 401, body: REVOKED });
    expect((await projectsWith(second.deviceToken)).status).toBe(200);

    // Revocation from the desktop: the grant is refused on every device route.
    const revoked = await desktop.fetch(`/mobile-gateway/devices/${encodeURIComponent(second.deviceId)}`, { method: 'DELETE' });
    expect(revoked.status, 'desktop revocation').toBe(204);
    expect(localRows('SELECT revoked_at FROM mobile_devices WHERE id=?', second.deviceId)).toEqual([{ revoked_at: expect.any(String) }]);
    for (const route of ['/mobile-gateway/projects', '/mobile-gateway/events', '/mobile-gateway/profile-catalog'])
      expect(await gatewayJson(route, { headers: { authorization: `Device ${second.deviceToken}` } }), `${route} with a revoked grant`).toMatchObject({ status: 401, body: REVOKED });

    // The owner re-connects: a fresh grant un-revokes the device, but no earlier token comes back to life.
    const third = await issue();
    expect(third.deviceId).toBe(first.deviceId);
    for (const stale of [first.deviceToken, second.deviceToken])
      expect(await projectsWith(stale), 'a revoked or superseded token stays dead after re-issue').toMatchObject({ status: 401, body: REVOKED });
    expect((await projectsWith(third.deviceToken)).status).toBe(200);

    // Expiry: the pairing code is the chain's only expiring credential; an expired one grants nothing and is not consumed.
    const offerResponse = await desktop.fetch('/mobile-gateway/pairing-codes', { method: 'POST' });
    expect(offerResponse.status).toBe(201);
    const offer = await offerResponse.json() as PairingOffer;
    pairingCodeId = offer.id;
    const db = openFixtureDb(manifest.dbPath);
    try {
      expect(db.prepare("UPDATE mobile_pairing_codes SET expires_at=? WHERE id=? AND user_id=? AND consumed_at IS NULL")
        .run(new Date(Date.now() - 1_000).toISOString(), offer.id, manifest.ownerUserId).changes, 'expire only the code this test minted').toBe(1);
    } finally { db.close(); }
    expect(await gatewayJson('/mobile-gateway/pair', { method: 'POST', body: { pairingCode: offer.pairingCode, hostId, deviceName: expiredName } }))
      .toMatchObject({ status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'Pairing code has expired' } } });
    expect(localRows('SELECT consumed_at FROM mobile_pairing_codes WHERE id=?', offer.id)).toEqual([{ consumed_at: null }]);
    expect(localRows('SELECT id FROM mobile_devices WHERE name=?', expiredName), 'an expired code creates no device').toEqual([]);
  } catch (error) { primary = error; }
  finally {
    const errors: unknown[] = [];
    try {
      if (deviceId && desktop && localRows('SELECT revoked_at FROM mobile_devices WHERE id=? AND name=?', deviceId, deviceName)[0]?.revoked_at === null)
        expect((await desktop.fetch(`/mobile-gateway/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' })).status).toBe(204);
      const db = openFixtureDb(manifest.dbPath);
      try {
        db.transaction(() => {
          if (deviceId) {
            const owned = db.prepare('SELECT id,name,user_id FROM mobile_devices WHERE id=?').all(deviceId);
            if (owned.length) {
              expect(owned, 'refusing to delete a device this test did not mint').toEqual([{ id: deviceId, name: deviceName, user_id: manifest.ownerUserId }]);
              db.prepare('DELETE FROM mobile_devices WHERE id=? AND name=? AND user_id=?').run(deviceId, deviceName, manifest.ownerUserId);
            }
          }
          if (pairingCodeId) db.prepare('DELETE FROM mobile_pairing_codes WHERE id=? AND user_id=?').run(pairingCodeId, manifest.ownerUserId);
        })();
      } finally { db.close(); }
      expect(localRows('SELECT id FROM mobile_devices WHERE name LIKE ?', `${deviceName}%`)).toEqual([]);
    } catch (error) { errors.push(error); }
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(error); }
    if (project) try { if (desktop) await deleteOwnedProject(desktop, project); await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); }
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned relay grant cleanup failed');
  }
});
