import { test as unverified } from '@playwright/test';
import { API, OwnedRecords, expect, expectOwnedEngineRestart, localRows, test, waitForApiEngineReadiness,
  type ObservedApi } from './feature-test';
import { API_PORT, ENGINE_PORT, listeningPid } from './packaged-app';
import { requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { SyntheticDevice, bindDesktopAuthority, deleteOwnedProject, type OwnedProject } from './helpers/w3-relay-device';
import { startRealRelayOfflineFixture, type RealRelayFixture, type RelayDeviceSeed } from './helpers/w5-real-relay';

const title = '[AI GAP:mobile-ai-relay-send-transcript] the real relay returns authenticated mac_offline HTTP while its packaged Mac restarts, then recovers without re-pairing @tier:no-model';

if (process.env.RHYTHM_PACKAGED_NON_QUALIFYING !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: requires the fixed sandbox relay diagnostic with a synthetic relayLoopback fixture'); });
} else {
  test(title, async ({ page, packaged }, info) => {
    // Regression caught: a disconnected Mac leaves callers hanging or emits a fabricated success,
    // the relay bypasses Device auth while offline, or the same paired device cannot recover.
    test.setTimeout(480_000);
    const manifest = requireDisposableFixture();
    expect(manifest.relayLoopback, 'requires the fixed relay diagnostic fixture').toBeDefined();
    const records = new OwnedRecords(page, 'sessions', 'w5-real-relay-offline');
    let desktop: ObservedApi | undefined, device: SyntheticDevice | undefined, project: OwnedProject | undefined;
    let relay: RealRelayFixture | undefined, attemptedRelay = false, primary: unknown;
    const evidence: Record<string, unknown> = { schemaVersion: 1, sourceRevision: manifest.sourceRevision,
      classification: 'diagnostic-no-model', actualRouter: true, actualMacUplink: true };
    try {
      desktop = await bindDesktopAuthority(page, records);
      device = new SyntheticDevice(desktop);
      await device.pair();
      const rows = localRows('SELECT id,host_id,user_id,name,token_verifier,revoked_at,created_at FROM mobile_devices WHERE id=?', device.deviceId!);
      expect(rows.length).toBe(1);
      const row = rows[0];
      // Check ownership without serializing the verifier row into assertion failure output.
      expect(row.id === device.deviceId && row.host_id === device.hostId && row.user_id === manifest.ownerUserId
        && row.name === device.name && row.revoked_at === null, 'only this paired synthetic device may seed the relay').toBe(true);
      expect(typeof row.token_verifier === 'string' && /^[a-f0-9]{64}$/.test(row.token_verifier)).toBe(true);
      const seed: RelayDeviceSeed = { id: String(row.id), hostId: String(row.host_id), userId: Number(row.user_id),
        name: String(row.name), tokenVerifier: String(row.token_verifier), revokedAt: null, createdAt: String(row.created_at) };
      attemptedRelay = true;
      relay = await startRealRelayOfflineFixture(packaged.appPath, seed);
      const name = `${records.prefix} catalog`;
      const registered = await desktop.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, cwd: relay.projectDirectory }) });
      expect(registered.status).toBe(201);
      const created = await registered.json() as { id: string; name: string; cwd: string };
      expect(created).toMatchObject({ name, cwd: relay.projectDirectory });
      project = { id: created.id, name, dir: relay.projectDirectory };
      const get = async (headers: Record<string, string>) => {
        const response = await fetch(`${relay!.baseUrl}/mobile-gateway/chat-catalog`, {
          headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
        return { status: response.status, body: await response.json() as Record<string, unknown> | unknown[] };
      };
      await expect.poll(async () => {
        const status = await relay!.status(); return status.macOnline && status.originMatches;
      }, { timeout: 120_000 }).toBe(true);
      expect(await get(device.headers(project.id)), 'healthy same-device request traverses the real Mac gateway').toEqual({ status: 200, body: [] });
      const before = await relay.status();
      expect(before.generation).toBeGreaterThan(0);
      const apiPid = listeningPid(API_PORT), enginePid = listeningPid(ENGINE_PORT);
      expect(apiPid).toMatch(/^\d+$/); expect(enginePid).toMatch(/^\d+$/);
      const held = await relay.holdNewUplinks(true);
      expect(held.macOnline && held.originMatches, 'holding future upgrades must leave the current Mac socket untouched').toBe(true);
      expectOwnedEngineRestart();
      await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=runtime');
      await page.getByRole('button', { name: 'Restart local runtime', exact: true }).click();
      await expect.poll(async () => {
        const status = await relay!.status();
        return !status.macOnline && status.closedUplinks > before.closedUplinks;
      }, { timeout: 60_000 }).toBe(true);
      const offline = await relay.status();
      expect(offline.lastUplinkAt).toEqual(expect.any(String));
      expect(Number.isFinite(Date.parse(offline.lastUplinkAt!))).toBe(true);
      const start = Date.now();
      const unavailable = await get(device.headers(project.id));
      expect(unavailable.status).toBe(503);
      expect(Object.keys(unavailable.body).sort()).toEqual(['error', 'lastUplinkAt', 'message']);
      expect(unavailable.body).toEqual({ error: 'mac_offline', lastUplinkAt: offline.lastUplinkAt,
        message: `The Mac stopped answering the relay; last contact ${offline.lastUplinkAt}. Check that the Rhythm desktop app is running — it may need to be restarted.` });
      expect(Date.now() - start, 'HTTP refusal arrives within the bounded caller deadline').toBeLessThan(10_000);
      const unauthenticated = await get({ 'x-rhythm-project-id': project.id });
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.body).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      const wrongDevice = await get({ authorization: 'Device invalid-synthetic-device', 'x-rhythm-project-id': project.id });
      expect(wrongDevice.status).toBe(401);
      expect(wrongDevice.body).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      evidence.offline = { status: unavailable.status, error: 'mac_offline', lastUplinkAt: offline.lastUplinkAt,
        missingDeviceStatus: unauthenticated.status, invalidDeviceStatus: wrongDevice.status };
      await expect(page.getByText('Local runtime restarted.', { exact: true })).toBeVisible({ timeout: 180_000 });
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
      expect(listeningPid(API_PORT)).toMatch(/^\d+$/); expect(listeningPid(API_PORT)).not.toBe(apiPid);
      expect(listeningPid(ENGINE_PORT)).toMatch(/^\d+$/); expect(listeningPid(ENGINE_PORT)).not.toBe(enginePid);
      expect((await relay.status()).macOnline).toBe(false);
      await relay.holdNewUplinks(false);
      await expect.poll(async () => {
        const status = await relay!.status();
        return status.macOnline && status.originMatches && status.generation > before.generation;
      }, { timeout: 120_000 }).toBe(true);
      expect(await get(device.headers(project.id)), 'same paired device recovers without a new pairing grant').toEqual({ status: 200, body: [] });
      evidence.recovered = { status: 200, sameDevice: true, newAuthenticatedUplink: true };
    } catch (error) { primary = error; }
    finally {
      const errors: unknown[] = [];
      let relayClosed = !attemptedRelay;
      if (relay) { try { await relay.close(); relayClosed = true; } catch (error) { errors.push(error); } }
      // A failed/uncertain child stop retains every row/directory, including the paired verifier.
      // All fixture files, including the project directory, are retained under its private root.
      if (relayClosed) {
        if (device) { try { await device.cleanup(); } catch (error) { errors.push(error); } }
        if (desktop && project) { try { await deleteOwnedProject(desktop, project); } catch (error) { errors.push(error); } }
        try { await records.cleanup(); } catch (error) { errors.push(error); }
      }
      try { await info.attach('real-relay-offline-boundary', { contentType: 'application/json',
        body: JSON.stringify({ ...evidence, relayClosed, cleanupErrors: errors.length,
          fixturePolicy: 'retain-entire-fixture-on-all-outcomes' }) }); } catch (error) { errors.push(error); }
      if (primary !== undefined || errors.length) {
        const failures = [primary, ...errors].filter(value => value !== undefined);
        const queue: unknown[] = [...failures], seen = new Set<unknown>();
        let permissionDenied = false;
        while (queue.length && seen.size < 16) {
          const error = queue.shift();
          if (!error || typeof error !== 'object' || seen.has(error)) continue;
          seen.add(error);
          const item = error as { permissionDenied?: boolean; code?: string; cause?: unknown; errors?: unknown[] };
          permissionDenied ||= item.permissionDenied === true || item.code === 'EACCES' || item.code === 'EPERM';
          if (item.cause) queue.push(item.cause);
          if (Array.isArray(item.errors)) queue.push(...item.errors.slice(0, 16));
        }
        throw new AggregateError(failures, permissionDenied
          ? 'Real relay permission denial; STOP (EACCES/EPERM); fixture retained'
          : 'Real relay boundary/cleanup failed; fixture retained');
      }
    }
  });
}
