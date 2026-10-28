import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { API, ENGINE, ObservedApi, expect, expectedRevision, localRows } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

// Shared, wave-2 owned-fixture helpers. Every write helper here re-reads ownership before it deletes.
const requireApi = createRequire(new URL('../../../../api_server/package.json', import.meta.url));
type Db = {
  pragma(value: string): unknown;
  prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined; run(...args: unknown[]): { changes: number } };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
export type Manifest = { fixtureRoot: string; dbPath: string; ownerUserId: number; publicUserSeed: { email: string };
  syntheticActor?: { tokenPath: string; modelLoan?: { provider?: string; issuedAt: number; stopAt: number; expires: number } } };

export function privateActor() {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'UNVERIFIED: exact disposable synthetic actor manifest required').toBeTruthy();
  const manifest = readQualificationFixture(manifestPath!, expectedRevision).manifest as Manifest;
  expect(manifest.syntheticActor, 'owned writes require the private signed-in actor').toBeDefined();
  const token = readFileSync(manifest.syntheticActor!.tokenPath, 'utf8');
  return { manifest, token, api: new ObservedApi(API, { authorization: `Bearer ${token}` }) };
}

export function writableDb(manifest: Manifest): Db {
  const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: boolean }) => Db;
  const db = new Database(manifest.dbPath, { fileMustExist: true });
  db.pragma('foreign_keys = ON');
  return db;
}

export type EngineMessage = { info: { id: string; role: string; parentID?: string; providerID?: string; modelID?: string; time?: { completed?: number } };
  parts: Array<{ id?: string; type: string; text?: string; filename?: string; mime?: string; url?: string; synthetic?: boolean; tool?: string;
    state?: { status?: string; input?: unknown; output?: unknown } }> };

export async function engineMessages(sdkSessionId: unknown, directory: string): Promise<EngineMessage[]> {
  expect(typeof sdkSessionId, 'owned session must have a real engine identity').toBe('string');
  const response = await fetch(`${ENGINE}/session/${encodeURIComponent(String(sdkSessionId))}/message?directory=${encodeURIComponent(directory)}&limit=100`,
    { signal: AbortSignal.timeout(20_000) });
  expect(response.status, 'real engine transcript').toBe(200);
  return await response.json() as EngineMessage[];
}

export function assertOwnedPath(path: string, root: string, kind: 'file' | 'directory') {
  expect(path.startsWith(`${root}/`), `refusing a path outside ${root}`).toBe(true);
  const stat = lstatSync(path);
  expect((kind === 'file' ? stat.isFile() : stat.isDirectory()) && !stat.isSymbolicLink() && stat.uid === process.getuid?.()
    && realpathSync(path) === path, `refusing a foreign ${kind}`).toBe(true);
}

/** Exact cleanup of hosted chat attachments owned by one nonce session (child blob after its last reference). */
export function cleanupSessionMediaArtifacts(manifest: Manifest, sessionId: string, mimes: string[]) {
  type Artifact = { id: string; project: string; session: string; mime: string; size: number; checksum: string; storage_key: string };
  const rows = localRows('SELECT id,project,session,mime,size,checksum,storage_key FROM media_artifacts WHERE session=?', sessionId) as unknown as Artifact[];
  if (!rows.length) return;
  const mediaRoot = join(manifest.fixtureRoot, 'media-artifacts');
  assertOwnedPath(mediaRoot, manifest.fixtureRoot, 'directory');
  const db = writableDb(manifest);
  try {
    for (const artifact of rows) {
      expect(mimes).toContain(artifact.mime);
      expect(artifact).toMatchObject({ session: sessionId, project: `session:${sessionId}`, checksum: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(artifact.storage_key).toMatch(/^[a-f0-9]{2}\/[a-f0-9]{64}$/);
      const file = resolve(mediaRoot, artifact.storage_key);
      expect(relative(mediaRoot, file).startsWith('..')).toBe(false);
      // Checksum-addressed blobs are shared by identical bytes; never remove one another record uses.
      expect(db.prepare('SELECT id FROM media_artifacts WHERE storage_key=?').all(artifact.storage_key)).toEqual([{ id: artifact.id }]);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) {
        assertOwnedPath(file, mediaRoot, 'file');
        expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(artifact.checksum);
      }
      expect(db.prepare('DELETE FROM media_artifacts WHERE id=? AND session=? AND checksum=?').run(artifact.id, sessionId, artifact.checksum).changes).toBe(1);
      if (stat) rmSync(file);
    }
  } finally { db.close(); }
  expect(localRows('SELECT id FROM media_artifacts WHERE session=?', sessionId)).toEqual([]);
}

/** Owner-checked soft delete, then exact hard removal of one live artifact (and its revisions) from the disposable DB. */
export async function hardDeleteOwnedLiveArtifact(api: ObservedApi, manifest: Manifest, id: string, titles: string[]) {
  const rows = localRows('SELECT id,title,owner_user_id,deleted_at FROM live_artifacts WHERE id=?', id);
  if (!rows.length) return;
  expect(rows[0]).toMatchObject({ id, owner_user_id: manifest.ownerUserId });
  expect(titles, 'refusing foreign artifact cleanup').toContain(String(rows[0].title));
  if (!rows[0].deleted_at) expect((await api.fetch(`/live-artifacts/${id}`, { method: 'DELETE' })).status).toBe(204);
  const db = writableDb(manifest);
  try {
    db.transaction(() => {
      const owned = db.prepare('SELECT title,owner_user_id FROM live_artifacts WHERE id=?').get(id);
      if (owned?.owner_user_id !== manifest.ownerUserId || !titles.includes(String(owned?.title))) throw new Error('Refusing changed artifact ownership');
      if (db.prepare('SELECT id FROM users WHERE artifact_tab_ids_json LIKE ?').all(`%${id}%`).length) throw new Error('Refusing hard cleanup while an artifact tab remains');
      if (Number(db.prepare('SELECT count(*) n FROM live_artifact_collaborators WHERE artifact_id=?').get(id)?.n) !== 0) throw new Error('Refusing hard cleanup of shared artifact');
      db.prepare('DELETE FROM live_artifact_bundle_revisions WHERE artifact_id=?').run(id);
      db.prepare('DELETE FROM live_artifact_state_revisions WHERE artifact_id=?').run(id);
      db.prepare('DELETE FROM live_artifact_contents WHERE artifact_id=?').run(id);
      if (db.prepare('DELETE FROM live_artifacts WHERE id=? AND owner_user_id=?').run(id, manifest.ownerUserId).changes !== 1) throw new Error('Exact hard cleanup failed');
    })();
  } finally { db.close(); }
  const legacy = join(manifest.fixtureRoot, 'live-artifacts', id);
  if (lstatSync(legacy, { throwIfNoEntry: false })) { assertOwnedPath(legacy, manifest.fixtureRoot, 'directory'); rmSync(legacy, { recursive: true }); }
  expect(localRows('SELECT id FROM live_artifacts WHERE id=?', id)).toEqual([]);
}

/**
 * Remove only the given artifact ids from the private actor's tab preference. Any other id (a tab this caller
 * did not open) is kept in place, in order: it is never dropped or rewritten, and a list without owned ids is
 * never PATCHed at all. The test's own precondition, not its cleanup, is what reports a foreign leftover tab.
 */
export async function restoreArtifactTabs(api: ObservedApi, owned: Set<string>) {
  const tabs = (await api.json<{ user: { artifactTabIds: string[] } }>('/auth/me')).user.artifactTabIds;
  expect(Array.isArray(tabs), 'tab preference must be a list').toBe(true);
  const kept = tabs.filter(id => !owned.has(id));
  if (kept.length !== tabs.length) {
    const response = await api.fetch('/users/me/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ artifactTabIds: kept }) });
    expect(response.status).toBe(200);
  }
  expect((await api.json<{ user: { artifactTabIds: string[] } }>('/auth/me')).user.artifactTabIds).toEqual(kept);
}

type WsLike = { on(event: string, listener: (...args: unknown[]) => void): void; once(event: string, listener: (...args: unknown[]) => void): void;
  send(data: string): void; terminate(): void };
/** A real loopback client of the same /ws/agents gateway the composer uses, with the actor's bearer. */
export async function agentSocket(token: string) {
  const { WebSocket } = requireApi('ws') as { WebSocket: new (url: string, options: { headers: Record<string, string> }) => WsLike };
  const socket = new WebSocket(`${API.replace(/^http/, 'ws')}/ws/agents`, { headers: { authorization: `Bearer ${token}` } });
  const frames: Array<Record<string, unknown>> = [];
  socket.on('message', (data: unknown) => { try { frames.push(JSON.parse(String(data))); } catch { /* non-JSON frame */ } });
  await new Promise<void>((done, fail) => { socket.once('open', () => done()); socket.once('error', error => fail(error)); });
  return {
    frames,
    send: (frame: Record<string, unknown>) => socket.send(JSON.stringify({ v: 1, ...frame })),
    close: () => socket.terminate(),
  };
}
