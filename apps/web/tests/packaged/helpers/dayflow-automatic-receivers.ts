// Owns one controlled corruption in a validated synthetic fixture only.
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Frame, Page, Request } from '@playwright/test';
import { API, expect, expectedRevision } from '../feature-test';
import { companionFixture, type CompanionManifest } from './w2-companions-fixture';
import type { DayflowToolTransport } from './w3-companions-dayflow-transport';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
type Identity = { dev: number; ino: number; uid: number };
export type DayflowDatabaseCustody = { fixture: CompanionManifest; root: Identity; database: Identity };
export type DayflowReceiver = { id: string; name: string; sdkSessionId: string; ownerUserId: number;
  projectId: string | null; cwd: string; profileId: string };
type Session = { id: string; name: string; sdk_session_id: string; owner_user_id: number; project_id: string | null;
  cwd: string; profile_id: string; parent_session_id: string | null; is_system: number; category: string;
  archived_at: string | null; dayflow_context_nonreuse_code: string | null; dayflow_context_nonreuse_at: string | null };
export type DayflowExposure = { dispatchId: string; sessionId: string; sdkSessionId: string; ownerUserId: number;
  projectId: string; sdkTurnId: string; sdkUserMessageId: string; revision: number;
  manifestJson: string; manifestSha256: string };
export type DayflowObservationJoin = { canonicalId: string; canonicalContentHash: string; canonicalSourceKey: string;
  sourceId: string; ownerUserId: number; projectId: string };
const sessionSql = `SELECT id,name,sdk_session_id,owner_user_id,project_id,cwd,profile_id,parent_session_id,
  is_system,category,archived_at,dayflow_context_nonreuse_code,dayflow_context_nonreuse_at FROM agent_sessions WHERE id=?`;

/** Same new-document correlation as the separately reviewed case-234 draft; auth comparison emits only a boolean. */
export async function ensureDayflowReceiverMcp(page: Page, token: string): Promise<void> {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  const requests = new Set<Request>();
  let commits = 0;
  const document = (frame: Frame) => { if (frame === page.mainFrame()) { commits += 1; requests.clear(); } };
  const request = (value: Request) => {
    if (commits !== 1 || value.method() !== 'POST') return;
    try { if (value.frame() !== page.mainFrame()) return; } catch { return; }
    const url = new URL(value.url());
    if (url.origin === API && url.pathname === '/opencode/mcp/rhythm/ensure') requests.add(value);
  };
  page.on('framenavigated', document); page.on('request', request);
  try {
    const captured = page.waitForResponse(value => commits === 1 && requests.has(value.request()), { timeout: 20_000 })
      .then(async response => ({ response, body: await response.json() }));
    void captured.catch(() => {});
    await page.reload();
    const { response, body } = await captured;
    expect(commits).toBe(1); expect(response.status()).toBe(200);
    expect(response.request().headers().authorization === `Bearer ${token}`).toBe(true);
    expect(body?.registered === true).toBe(true);
  } finally { page.off('framenavigated', document); page.off('request', request); }
}

/** Pin the already-created fixture DB before any receiver turns; never accepts a caller-selected DB. */
export function captureDayflowDatabaseCustody(): DayflowDatabaseCustody {
  const fixture = companionFixture('automatic Dayflow receiver fault input');
  expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
  expect(process.env.RHYTHM_FEATURE_MODEL).not.toBe('1');
  expect(process.env.RHYTHM_QUALIFICATION_WINDOW_PHASE).toBe('dayflow-automatic');
  const manifest = JSON.parse(readFileSync(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!, 'utf8'));
  expect(manifest.dayflowAutomaticImport).toEqual({ schemaVersion: 2,
    scenario: 'two-tick-three-receivers-v2', sourceRevision: expectedRevision });
  expect(fixture.dbPath).toBe(path.join(fixture.fixtureRoot, 'rhythm.db'));
  const root = lstatSync(fixture.fixtureRoot), database = lstatSync(fixture.dbPath);
  expect(realpathSync(fixture.fixtureRoot)).toBe(fixture.fixtureRoot);
  expect(root.isDirectory() && !root.isSymbolicLink() && root.uid === process.getuid?.()
    && (root.mode & 0o777) === 0o700).toBe(true);
  expect(realpathSync(fixture.dbPath)).toBe(fixture.dbPath);
  expect(database.isFile() && !database.isSymbolicLink() && database.nlink === 1
    && database.uid === process.getuid?.() && (database.mode & 0o077) === 0).toBe(true);
  return { fixture, root, database };
}

/** Private directory plus a pinned O_NOFOLLOW descriptor fence every SQLite open. */
function withDayflowDatabase<T>(custody: DayflowDatabaseCustody, write: boolean, run: (db: DatabaseSync) => T): T {
  const current = captureDayflowDatabaseCustody();
  expect(current.fixture).toEqual(custody.fixture);
  for (const key of ['dev', 'ino', 'uid'] as const) {
    expect(current.root[key]).toBe(custody.root[key]);
    expect(current.database[key]).toBe(custody.database[key]);
  }
  const file = custody.fixture.dbPath;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let db: DatabaseSync | undefined;
  const stillOwned = () => {
    const held = fstatSync(fd), now = lstatSync(file), root = lstatSync(custody.fixture.fixtureRoot);
    expect(realpathSync(file)).toBe(file);
    expect(now.isFile() && !now.isSymbolicLink() && now.nlink === 1 && held.nlink === 1
      && (now.mode & 0o077) === 0 && (held.mode & 0o077) === 0).toBe(true);
    expect(root.isDirectory() && !root.isSymbolicLink() && (root.mode & 0o777) === 0o700).toBe(true);
    for (const key of ['dev', 'ino', 'uid'] as const) {
      expect(held[key]).toBe(custody.database[key]); expect(now[key]).toBe(custody.database[key]);
      expect(root[key]).toBe(custody.root[key]);
    }
  };
  try {
    stillOwned();
    db = new DatabaseSync(file, { readOnly: !write });
    const attached = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
    expect(attached).toHaveLength(1); expect(attached[0]).toMatchObject({ name: 'main', file });
    stillOwned();
    const result = run(db);
    stillOwned();
    return result;
  } finally { try { db?.close(); } finally { closeSync(fd); } }
}

function ownedSession(db: DatabaseSync, receiver: DayflowReceiver, clean: boolean): Session {
  const rows = db.prepare(sessionSql).all(receiver.id) as Session[];
  expect(rows).toHaveLength(1);
  const row = rows[0];
  expect(row).toMatchObject({ id: receiver.id, name: receiver.name, sdk_session_id: receiver.sdkSessionId,
    owner_user_id: receiver.ownerUserId, project_id: receiver.projectId, cwd: receiver.cwd,
    profile_id: receiver.profileId, parent_session_id: null, is_system: 0, category: 'chat', archived_at: null });
  expect(db.prepare('SELECT id FROM agent_sessions WHERE sdk_session_id=?').all(receiver.sdkSessionId)).toEqual([{ id: receiver.id }]);
  if (receiver.projectId === null) {
    expect(db.prepare('SELECT id FROM projects WHERE cwd=?').all(receiver.cwd)).toEqual([]);
  } else {
    expect(db.prepare('SELECT id,name,cwd,archived_at FROM projects WHERE id=?').all(receiver.projectId))
      .toEqual([{ id: receiver.projectId, name: receiver.name.slice(0, -2), cwd: receiver.cwd, archived_at: null }]);
  }
  if (clean) expect(row).toMatchObject({ dayflow_context_nonreuse_code: null, dayflow_context_nonreuse_at: null });
  return row;
}

export function captureDayflowReceiver(custody: DayflowDatabaseCustody, expected: Omit<DayflowReceiver, 'sdkSessionId'>): DayflowReceiver {
  expect(expected.name).toMatch(/^\[smoke\] dayflow-automatic [a-f0-9]{8} (B|U|A)$/);
  expect(expected.ownerUserId).toBe(custody.fixture.ownerUserId);
  expect(expected.id).toMatch(opaque);
  expect(expected.cwd.startsWith(custody.fixture.fixtureRoot + '/')).toBe(true);
  expect(realpathSync(expected.cwd)).toBe(expected.cwd);
  return withDayflowDatabase(custody, false, db => {
    const row = db.prepare(sessionSql).get(expected.id) as Session;
    expect(typeof row?.sdk_session_id).toBe('string'); expect(row.sdk_session_id).toMatch(opaque);
    const receiver = { ...expected, sdkSessionId: row.sdk_session_id };
    ownedSession(db, receiver, true);
    return receiver;
  });
}

/** The retained manifest is read from actual routed exposure, never synthesized by this test. */
export function readOwnedDayflowExposure(custody: DayflowDatabaseCustody, receiver: DayflowReceiver,
  observation: DayflowObservationJoin): DayflowExposure {
  return withDayflowDatabase(custody, false, db => {
    ownedSession(db, receiver, true);
    expect(receiver.projectId).toBe(observation.projectId);
    const rows = db.prepare(`SELECT * FROM agent_turn_dispatches WHERE session_id=? AND sdk_session_id=?
      AND dayflow_context_schema_version IS NOT NULL`).all(receiver.id, receiver.sdkSessionId) as Record<string, any>[];
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ session_id: receiver.id, sdk_session_id: receiver.sdkSessionId,
      outcome: 'accepted', route_authed: 1, dayflow_context_schema_version: 1,
      dayflow_context_owner_user_id: observation.ownerUserId, dayflow_context_project_id: observation.projectId,
      dayflow_context_sdk_session_id: receiver.sdkSessionId });
    for (const key of ['id', 'sdk_user_message_id', 'dayflow_context_sdk_turn_id']) expect(row[key]).toMatch(opaque);
    expect(Number.isSafeInteger(row.dayflow_context_manifest_revision) && row.dayflow_context_manifest_revision >= 0).toBe(true);
    const manifest = JSON.parse(row.dayflow_context_manifest_json);
    expect(manifest.schemaVersion).toBe(1);
    expect(Array.isArray(manifest.candidates)).toBe(true);
    const candidates = [...manifest.candidates, ...(manifest.userExposure?.candidates ?? [])];
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate).toMatchObject({ canonicalContentHash: observation.canonicalContentHash,
        canonicalSourceKey: observation.canonicalSourceKey, reference: { canonicalId: observation.canonicalId,
          ownerUserId: observation.ownerUserId, projectId: observation.projectId, sourceId: observation.sourceId } });
    }
    if (manifest.userExposure) expect(manifest.userExposure.userMessageId).toBe(row.sdk_user_message_id);
    return { dispatchId: row.id, sessionId: receiver.id, sdkSessionId: receiver.sdkSessionId,
      ownerUserId: observation.ownerUserId, projectId: observation.projectId,
      sdkTurnId: row.dayflow_context_sdk_turn_id, sdkUserMessageId: row.sdk_user_message_id,
      revision: row.dayflow_context_manifest_revision, manifestJson: row.dayflow_context_manifest_json,
      manifestSha256: sha(row.dayflow_context_manifest_json) };
  });
}

/** The sole fault mutation: one exact already-exposed row; no marker clearing or proof fabrication. */
export function corruptOwnedDayflowManifest(custody: DayflowDatabaseCustody, receiver: DayflowReceiver,
  original: DayflowExposure): { malformedSha256: string; changedRows: number } {
  expect(receiver.name.endsWith(' A')).toBe(true);
  expect(receiver.projectId).not.toBeNull();
  expect(original.sessionId).toBe(receiver.id); expect(original.sdkSessionId).toBe(receiver.sdkSessionId);
  expect(original.ownerUserId).toBe(custody.fixture.ownerUserId); expect(original.projectId).toBe(receiver.projectId);
  expect(sha(original.manifestJson)).toBe(original.manifestSha256);
  const malformed = '{"schemaVersion":1,"candidates":';
  return withDayflowDatabase(custody, true, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      ownedSession(db, receiver, true);
      const row = db.prepare('SELECT * FROM agent_turn_dispatches WHERE id=?').get(original.dispatchId) as Record<string, unknown>;
      expect(row).toMatchObject({ session_id: receiver.id, sdk_session_id: receiver.sdkSessionId,
        outcome: 'accepted', route_authed: 1, dayflow_context_schema_version: 1,
        dayflow_context_owner_user_id: receiver.ownerUserId, dayflow_context_project_id: receiver.projectId,
        dayflow_context_sdk_session_id: receiver.sdkSessionId, sdk_user_message_id: original.sdkUserMessageId,
        dayflow_context_sdk_turn_id: original.sdkTurnId, dayflow_context_manifest_revision: original.revision,
        dayflow_context_manifest_json: original.manifestJson });
      expect(sha(String(row.dayflow_context_manifest_json))).toBe(original.manifestSha256);
      const result = db.prepare(`UPDATE agent_turn_dispatches SET dayflow_context_manifest_json=?
        WHERE id=? AND session_id=? AND sdk_session_id=? AND outcome='accepted' AND route_authed=1
        AND dayflow_context_schema_version=1 AND dayflow_context_owner_user_id=? AND dayflow_context_project_id=?
        AND dayflow_context_sdk_session_id=? AND sdk_user_message_id=? AND dayflow_context_sdk_turn_id=?
        AND dayflow_context_manifest_revision=? AND dayflow_context_manifest_json=?`).run(malformed,
        original.dispatchId, receiver.id, receiver.sdkSessionId, receiver.ownerUserId, receiver.projectId,
        receiver.sdkSessionId, original.sdkUserMessageId, original.sdkTurnId, original.revision, original.manifestJson);
      expect(result.changes).toBe(1);
      db.exec('COMMIT');
      return { malformedSha256: sha(malformed), changedRows: Number(result.changes) };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (rollback) { throw new AggregateError([error, rollback], 'Owned Dayflow fault transaction uncertain'); }
      throw error;
    }
  });
}

/** Preserve sessions/profile/provider configuration; close only this exact test-created Server object. */
export function retainDayflowTransport(transport: DayflowToolTransport) {
  // Existing ScriptedSessionTransport uses a TS-private property, not a #private slot.
  // Its shared cleanup deletes profiles and is intentionally unsuitable for retained-history evidence.
  const server = (transport as unknown as { server?: Server }).server;
  let posts = 0;
  const count = (request: IncomingMessage) => { if (request.method === 'POST' && request.url === '/v1/chat/completions') posts += 1; };
  server?.on('request', count);
  return { requests: () => posts, close: async () => {
    if (!server) throw new Error('Owned scripted transport server custody unavailable');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Owned scripted transport close unconfirmed')), 10_000);
      server.close(error => { clearTimeout(timer); if (error) reject(error); else resolve(); });
      server.closeAllConnections();
    });
    server.off('request', count);
  } };
}
