import { GATEWAY } from '../packaged-app';
// A synthetic paired device for the packaged fixture mobile gateway — the exact surface the
// relay uplink dispatches its rpc frames to (relay_uplink_client.ts dispatchBaseUrl). The gateway,
// pairing service, engine and mirror are the real packaged ones; only the phone is synthetic.
// ponytail: plain fetch/http clients in-worker; no listener is started on any port.
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { API, ObservedApi, assertResponse, expect, localRows, responseFor, type OwnedRecords } from '../feature-test';
import { openFixtureDb, requireDisposableFixture } from './w2-sessions-fixture';

export { GATEWAY } from '../packaged-app';
const GATEWAY_URL = new URL(GATEWAY);

/**
 * Bind the desktop's own authority from real UI traffic: the Agents page's approvals request carries the
 * cloud bearer and the native human-approval capability that every desktop-only mobile-access route requires.
 */
export async function bindDesktopAuthority(page: Page, sessions: OwnedRecords): Promise<ObservedApi> {
  const approvals = responseFor(page, 'GET', '/agent-approvals');
  await sessions.open();
  const response = await approvals;
  await assertResponse(response, 'GET', '/agent-approvals', 200);
  expect(new URL(response.url()).origin).toBe(API);
  const headers = response.request().headers();
  expect(headers.authorization, 'the desktop must present its bearer').toMatch(/^Bearer \S+$/);
  expect(headers['x-rhythm-human-approval'], 'the desktop must present its native human capability').toEqual(expect.any(String));
  return ObservedApi.from(response);
}

export type OwnedProject = { id: string; name: string; dir: string };

/** A registered project over a fresh private directory: the only scope a device may name. */
export async function createOwnedProject(api: ObservedApi, name: string): Promise<OwnedProject> {
  expect(name).toMatch(/^\[smoke\] /);
  const dir = await mkdtemp(path.join('/private/tmp', `${name.replace(/[^a-z0-9]/gi, '-').slice(0, 48)}-`));
  const created = await api.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, cwd: dir }) });
  expect(created.status, 'owned project registration').toBe(201);
  const row = await created.json() as { id: string; name: string; cwd: string };
  expect(row).toMatchObject({ name, cwd: dir });
  return { id: row.id, name, dir };
}

export async function deleteOwnedProject(api: ObservedApi, project: OwnedProject) {
  const owned = (await api.json<Array<{ id: string; name: string; cwd: string }>>('/projects?includeArchived=true'))
    .filter(row => row.id === project.id);
  if (owned.length === 0) return;
  expect(owned, 'refusing to delete a project this test did not register').toEqual([expect.objectContaining({ id: project.id, name: project.name, cwd: project.dir })]);
  expect((await api.fetch(`/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' })).status).toBe(204);
}

export async function removeOwnedDirectory(dir: string) {
  expect(dir.startsWith('/private/tmp/[smoke]') || dir.startsWith('/private/tmp/-smoke-'), 'refusing to remove a foreign directory').toBe(true);
  await rm(dir, { recursive: true });
}

export type GatewayError = { error: { code: string; message: string } };

/** One synthetic phone. Every credential stays in this worker's memory. */
export class SyntheticDevice {
  readonly name = `[smoke] w3 relay device ${randomUUID().slice(0, 8)}`;
  pairingCodeId?: string;
  deviceId?: string;
  hostId?: string;
  userId?: number;
  private token?: string;
  readonly clientMessageIds = new Set<string>();

  constructor(private readonly desktop: ObservedApi) {}

  /** Desktop mints a code through its human-gated route; the phone redeems it on the gateway listener. */
  async pair(beforeRedeem?: (offer: PairingOffer) => Promise<void>) {
    const health = await fetch(`${GATEWAY}/mobile-gateway/health`, { signal: AbortSignal.timeout(10_000) });
    expect(health.status).toBe(200);
    const { hostId } = await health.json() as { hostId: string };
    const offerResponse = await this.desktop.fetch('/mobile-gateway/pairing-codes', { method: 'POST' });
    expect(offerResponse.status, 'desktop pairing offer').toBe(201);
    const offer = await offerResponse.json() as PairingOffer;
    this.pairingCodeId = offer.id;
    expect(offer).toMatchObject({ hostId, pairingCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    await beforeRedeem?.(offer);
    const paired = await gatewayJson('/mobile-gateway/pair', { method: 'POST',
      body: { pairingCode: offer.pairingCode, hostId, deviceName: this.name } });
    expect(paired.status, `pair: ${JSON.stringify(paired.body)}`).toBe(201);
    const body = paired.body as { deviceId: string; deviceToken: string; hostId: string; userId: number; features: string[] };
    expect(body).toMatchObject({ hostId, deviceId: expect.any(String), deviceToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    this.deviceId = body.deviceId;
    this.hostId = hostId;
    this.userId = body.userId;
    this.token = body.deviceToken;
    return { offer, paired: body };
  }

  headers(projectId?: string, extra: Record<string, string> = {}): Record<string, string> {
    expect(this.token, 'device must be paired first').toBeDefined();
    return { authorization: `Device ${this.token}`, ...(projectId === undefined ? {} : { 'x-rhythm-project-id': projectId }), ...extra };
  }

  fetch(route: string, { projectId, method = 'GET', body, headers = {} }: { projectId?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    return gatewayJson(route, { method, body, headers: this.headers(projectId, headers) });
  }

  /** Raw prompt_async POST whose acknowledgement this "phone" never reads: the link drops once `accepted` resolves. */
  async promptThenDropLink(sessionId: string, projectId: string, body: Record<string, unknown>, accepted: Promise<void>) {
    const payload = JSON.stringify(body);
    let failure: string | undefined;
    const request = httpRequest({ hostname: GATEWAY_URL.hostname, port: GATEWAY_URL.port, method: 'POST',
      path: `/mobile-gateway/opencode/session/${encodeURIComponent(sessionId)}/prompt_async`,
      headers: { ...this.headers(projectId), 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } });
    const rejected = new Promise<never>((_resolve, reject) => {
      request.once('error', reject);
      request.once('response', response => {
        if (response.statusCode === 204) { response.resume(); return; }
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk as Buffer));
        response.on('end', () => { failure = `${response.statusCode} ${Buffer.concat(chunks).toString('utf8')}`; reject(new Error(`prompt refused: ${failure}`)); });
      });
    });
    void rejected.catch(() => {});
    request.end(payload);
    try {
      await Promise.race([accepted, rejected, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('the prompt never reached the scripted transport')), 60_000))]);
    } finally {
      request.destroy();
    }
  }

  /** Open one session event stream; frames accumulate until it ends. */
  async stream(sessionId: string, projectId: string): Promise<SseStream> {
    const controller = new AbortController();
    const response = await fetch(`${GATEWAY}/mobile-gateway/sessions/${encodeURIComponent(sessionId)}/events`, {
      headers: { ...this.headers(projectId), accept: 'text/event-stream' }, signal: controller.signal });
    expect(response.status, 'device session stream').toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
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
      } catch (error) {
        if (!closedByUs) throw error;
      }
      return closedByUs ? 'closed-by-client' : 'ended-by-server';
    })();
    void ended.catch(() => {});
    return { frames, ended, close: () => { closedByUs = true; controller.abort(); } };
  }

  /** Revoke through the desktop's human-gated route (the Mobile Access "Revoke" contract). */
  async revokeFromDesktop() {
    expect(this.deviceId).toBeDefined();
    const revoked = await this.desktop.fetch(`/mobile-gateway/devices/${encodeURIComponent(this.deviceId!)}`, { method: 'DELETE' });
    expect(revoked.status, 'desktop device revocation').toBe(204);
  }

  /** Exact-row cleanup: the device, its pairing code and its prompt reservations, each checked before deletion. */
  async cleanup(sdkSessionIds: string[] = []) {
    const manifest = requireDisposableFixture();
    if (this.deviceId) {
      const rows = localRows('SELECT id,name,user_id,revoked_at FROM mobile_devices WHERE id=?', this.deviceId);
      if (rows.length && rows[0].revoked_at === null) await this.revokeFromDesktop();
    }
    const db = openFixtureDb(manifest.dbPath);
    try {
      db.transaction(() => {
        for (const sessionId of sdkSessionIds) for (const clientId of this.clientMessageIds) {
          db.prepare('DELETE FROM mobile_prompt_idempotency WHERE owner_user_id=? AND session_id=? AND client_message_id=?')
            .run(manifest.ownerUserId, sessionId, clientId);
        }
        if (this.deviceId) {
          const owned = db.prepare('SELECT id,name,user_id FROM mobile_devices WHERE id=?').all(this.deviceId);
          if (owned.length) {
            expect(owned, 'refusing to delete a device this test did not pair').toEqual([{ id: this.deviceId, name: this.name, user_id: manifest.ownerUserId }]);
            expect(db.prepare('DELETE FROM mobile_devices WHERE id=? AND name=? AND user_id=?').run(this.deviceId, this.name, manifest.ownerUserId).changes).toBe(1);
          }
        }
        if (this.pairingCodeId) {
          db.prepare('DELETE FROM mobile_pairing_codes WHERE id=? AND user_id=?').run(this.pairingCodeId, manifest.ownerUserId);
        }
      })();
    } finally { db.close(); }
    if (this.deviceId) expect(localRows('SELECT id FROM mobile_devices WHERE id=?', this.deviceId)).toEqual([]);
    if (this.pairingCodeId) expect(localRows('SELECT id FROM mobile_pairing_codes WHERE id=?', this.pairingCodeId)).toEqual([]);
    for (const sessionId of sdkSessionIds) {
      expect(localRows('SELECT client_message_id FROM mobile_prompt_idempotency WHERE session_id=?', sessionId)).toEqual([]);
    }
  }
}

export type PairingOffer = { id: string; hostId: string; pairingCode: string; expiresAt: string; relayUrl?: string };
export type SseFrame = { id?: string; data: string; payload: unknown };
export type SseStream = { frames: SseFrame[]; ended: Promise<string>; close(): void };

/** A gateway call that returns status, parsed body and the raw text (for byte-absence checks). */
export async function gatewayJson(route: string, { method = 'GET', body, headers = {} }: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const response = await fetch(`${GATEWAY}${route}`, { method, signal: AbortSignal.timeout(30_000),
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* non-JSON bodies stay text */ }
  return { status: response.status, body: parsed, text, headers: response.headers };
}

/** A valid 1×1 GIF made unique and large enough (>8 KiB base64) for the mirror to host it as an artifact. */
export function gifBytes(nonce: string) {
  const base = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const comment = Buffer.from(`[smoke] ${nonce} `.padEnd(9_216, 'x'), 'ascii');
  const blocks: Buffer[] = [];
  for (let offset = 0; offset < comment.length; offset += 255) {
    const chunk = comment.subarray(offset, offset + 255);
    blocks.push(Buffer.from([chunk.length]), chunk);
  }
  return Buffer.concat([base.subarray(0, -1), Buffer.from([0x21, 0xfe]), ...blocks, Buffer.from([0x00, 0x3b])]);
}
