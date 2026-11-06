import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { env } from '../config/env';
import { MediaArtifactsController } from '../controllers/media_artifacts_controller';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { errorHandler } from '../middleware/error_handler';
import { mediaArtifactsRouter } from '../routes/media_artifacts_routes';
import { SessionsRepository } from '../repositories/sessions_repository';
import { startTestServer } from './helpers/real_server';
import {
  MediaArtifactStore,
  type MediaArtifact,
  parseByteRange,
  registerGeneratedMediaPart,
  withHostedArtifactMetadata,
} from '../services/media_artifact_store';

describe('media artifact store', () => {
  let db: Database.Database;
  let root: string;
  let store: MediaArtifactStore;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    root = mkdtempSync(join(tmpdir(), 'rhythm-media-artifacts-'));
    store = new MediaArtifactStore({ db, root });
  });

  it('deduplicates bytes while retaining independent metadata references', async () => {
    const source = join(root, '..', `generated-${crypto.randomUUID()}.png`);
    writeFileSync(source, Buffer.from('same-image'));

    const first = await store.registerGeneratedMediaFile({
      filePath: source, project: 'project-a', session: 'session-a', mime: 'image/png',
    });
    const second = await store.registerGeneratedMediaFile({
      filePath: source, project: 'project-a', session: 'session-b', mime: 'image/png',
    });

    expect(second.storageKey).toBe(first.storageKey);
    expect(second.id).not.toBe(first.id);
    expect(readFileSync(store.resolveStoragePath(first.storageKey))).toEqual(Buffer.from('same-image'));
    expect(db.prepare('SELECT count(*) AS count FROM media_artifacts').get()).toEqual({ count: 2 });
  });

  it('rejects traversal and non-checksum storage keys', () => {
    expect(() => store.resolveStoragePath('../secret')).toThrow(/traversal|outside|storage key/i);
    expect(() => store.resolveStoragePath('/tmp/secret')).toThrow(/traversal|outside|storage key/i);
    const outside = mkdtempSync(join(tmpdir(), 'rhythm-media-outside-'));
    symlinkSync(outside, join(root, 'bb'));
    expect(() => store.resolveStoragePath(`bb/${'a'.repeat(64)}`)).toThrow(/outside/i);
  });

  it('sweeps expired unpinned metadata and keeps shared bytes until the last reference is gone', async () => {
    const source = join(root, '..', `old-${crypto.randomUUID()}.mp4`);
    writeFileSync(source, Buffer.from('video'));
    const old = '2026-06-01T00:00:00.000Z';
    const first = await store.registerGeneratedMediaFile({
      filePath: source, project: 'project-a', session: 'session-a', mime: 'video/mp4', createdAt: old,
    });
    const pinned = await store.registerGeneratedMediaFile({
      filePath: source, project: 'project-a', session: 'session-b', mime: 'video/mp4', createdAt: old, pinned: true,
    });

    expect(await store.sweepExpiredArtifacts(new Date('2026-08-01T00:00:00.000Z'), 30)).toEqual({ removedMetadata: 1, removedBytes: 0 });
    expect(readFileSync(store.resolveStoragePath(first.storageKey))).toEqual(Buffer.from('video'));
    await store.setPinned(pinned.id, 'project-a', false);
    expect(await store.sweepExpiredArtifacts(new Date('2026-08-01T00:00:00.000Z'), 30)).toEqual({ removedMetadata: 1, removedBytes: 1 });
  });

  it('registers only completed generated image parts using session project context', async () => {
    const source = join(root, '..', `tool-${crypto.randomUUID()}.png`);
    writeFileSync(source, Buffer.from('tool-image'));
    const registered = await registerGeneratedMediaPart({
      type: 'tool', tool: 'image_generation',
      state: { status: 'completed', metadata: { path: source } },
    }, { id: 'session-a', projectId: 'project-a' }, store);
    expect(registered?.project).toBe('project-a');
    expect((await registerGeneratedMediaPart({
      type: 'tool', tool: 'image_generation',
      state: { status: 'completed', metadata: { path: source } },
    }, { id: 'session-a', projectId: 'project-a' }, store))?.id).toBe(registered?.id);
    expect(db.prepare('SELECT count(*) AS count FROM media_artifacts').get()).toEqual({ count: 1 });
    expect(await registerGeneratedMediaPart({
      type: 'tool', tool: 'image_generation',
      state: { status: 'running', metadata: { path: source } },
    }, { id: 'session-a', projectId: 'project-a' }, store)).toBeNull();
  });

  it('adds a mobile-resolvable route while retaining local path metadata', async () => {
    const untouched = await registerGeneratedMediaPart(
      { type: 'tool', tool: 'read', state: { status: 'completed' } },
      { id: 'session-a', projectId: 'project-a' },
    );
    expect(untouched).toBeNull();
    const hosted = withHostedArtifactMetadata(
      { state: { status: 'completed', metadata: { path: '/local/image.png' } } },
      { id: 'artifact-a', project: 'project-a', session: 'session-a', mime: 'image/png', size: 1,
        checksum: 'a'.repeat(64), createdAt: '2026-08-01T00:00:00.000Z', storageKey: `aa/${'a'.repeat(64)}`, pinned: false },
    );
    expect(hosted).toMatchObject({ state: { metadata: {
      path: '/local/image.png', artifactId: 'artifact-a', artifactUrl: '/artifacts/artifact-a',
    } } });
  });

  it('enforces session owner and project binding when local ownership exists', async () => {
    db.prepare(`INSERT INTO users (id, name, email) VALUES (1, 'Owner', 'owner@example.test')`).run();
    db.prepare(`INSERT INTO projects (id, name, cwd, created_at) VALUES ('project-a', 'A', '/tmp/a', '2026-08-01T00:00:00.000Z')`).run();
    db.prepare(`
      INSERT INTO agent_sessions
        (id, agent_kind, status, cwd, name, project_id, owner_user_id, created_at, updated_at)
      VALUES ('owned-session', 'build', 'idle', '/tmp', 'owned', 'project-a', 1,
              '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z')
    `).run();
    const artifact = {
      id: 'artifact-owned', project: 'project-a', session: 'owned-session', mime: 'image/png', size: 1,
      checksum: 'a'.repeat(64), createdAt: '2026-08-01T00:00:00.000Z', storageKey: `aa/${'a'.repeat(64)}`, pinned: false,
    };
    expect(await store.canUserAccessArtifact(artifact, 1)).toBe(true);
    expect(await store.canUserAccessArtifact(artifact, 2)).toBe(false);
    expect(await store.canUserAccessArtifact({ ...artifact, project: 'project-b' }, 1)).toBe(false);
  });
});

describe('HTTP byte range parsing', () => {
  it('supports bounded, open-ended, and suffix ranges', () => {
    expect(parseByteRange(undefined, 10)).toBeNull();
    expect(parseByteRange('bytes=1-3', 10)).toEqual({ start: 1, end: 3 });
    expect(parseByteRange('bytes=7-', 10)).toEqual({ start: 7, end: 9 });
    expect(parseByteRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
  });

  it('rejects malformed, multi-part, and unsatisfiable ranges', () => {
    for (const range of ['items=0-1', 'bytes=1-2,4-5', 'bytes=20-30', 'bytes=4-2']) {
      expect(() => parseByteRange(range, 10)).toThrow(/range/i);
    }
  });
});


// CONTRACT: the approved project Gallery is a read of canonical generated media, not a
// second design registration. The intersection keeps the RED patch compilable before the
// candidate adds the methods; failure must come from the missing behavior at runtime.
type ProjectionStore = MediaArtifactStore & {
  listImageProjects(userId: number): Array<{ id: string; name: string }> | Promise<Array<{ id: string; name: string }>>;
  listProjectImages(projectId: string, userId: number): MediaArtifact[] | Promise<MediaArtifact[]>;
};

describe('project image Gallery contract', () => {
  let db: Database.Database;
  let previousDb: Database.Database | null;
  let root: string;
  let store: ProjectionStore;
  let closeServer: (() => Promise<void>) | undefined;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    previousDb = setDb(db);
    root = mkdtempSync(join(tmpdir(), 'rhythm-gallery-projection-'));
    vi.stubEnv('ARTIFACT_STORAGE_ROOT', root);
    store = new MediaArtifactStore({ db, root }) as ProjectionStore;
    db.prepare(`INSERT INTO users (id, name, email) VALUES
      (1, 'Image owner', 'image-owner@example.test'), (2, 'Other owner', 'other-owner@example.test')`).run();
    db.prepare(`INSERT INTO projects (id, name, cwd, created_at) VALUES
      ('project-a', 'Agent project A', '/fixture/a', '2026-11-05T00:00:00.000Z'),
      ('project-b', 'Agent project B', '/fixture/b', '2026-11-05T00:00:00.000Z')`).run();
    const insert = db.prepare(`INSERT INTO agent_sessions
      (id, agent_kind, status, cwd, name, project_id, owner_user_id, created_at, updated_at)
      VALUES (?, 'build', 'idle', '/fixture', ?, ?, ?, '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z')`);
    insert.run('owned-a', 'Owned A', 'project-a', 1);
    insert.run('owned-b', 'Owned B', 'project-b', 1);
    insert.run('foreign-a', 'Foreign A', 'project-a', 2);
    insert.run('ambiguous-a', 'Unowned A', 'project-a', null);
  });

  afterEach(async () => {
    try { await closeServer?.(); }
    finally {
      closeServer = undefined;
      setDb(previousDb);
      db.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  const register = async (name: string, project: string, session: string, mime = 'image/png') => {
    const source = join(root, `${name}.png`);
    writeFileSync(source, Buffer.from(name), { flag: 'wx' });
    return store.registerGeneratedMediaFile({ filePath: source, project, session, mime });
  };

  it('gallery-c1: completed image output appears once in its owning project without a design write', async () => {
    // Regression caught: generated media is registered but absent from the project's Gallery read.
    const source = join(root, 'completion.png');
    writeFileSync(source, Buffer.from('one completed image'), { flag: 'wx' });
    const part = { type: 'tool', tool: 'image_generation', state: { status: 'completed', metadata: { path: source } } };
    const first = await registerGeneratedMediaPart(part, { id: 'owned-a', projectId: 'project-a' }, store);
    expect(first).not.toBeNull();
    expect((await registerGeneratedMediaPart(part, { id: 'owned-a', projectId: 'project-a' }, store))?.id).toBe(first!.id);
    expect(await store.listProjectImages('project-a', 1)).toEqual([first]);
    expect(await store.listImageProjects(1)).toEqual([{ id: 'project-a', name: 'Agent project A' }]);
    expect(db.prepare('SELECT count(*) AS count FROM agent_designs').get()).toEqual({ count: 0 });
    expect(readFileSync(store.resolveStoragePath(first!.storageKey))).toEqual(Buffer.from('one completed image'));
  });

  it('gallery-c2: project reads exclude foreign, ambiguous, orphaned, mismatched and non-image artifacts', async () => {
    // Regression caught: the global Gallery or a permissive artifact-owner fallback leaks private images.
    const ownA = await register('own-a', 'project-a', 'owned-a');
    const ownB = await register('own-b', 'project-b', 'owned-b');
    const foreign = await register('foreign', 'project-a', 'foreign-a');
    await register('ambiguous', 'project-a', 'ambiguous-a');
    await register('orphan', 'project-a', 'missing-session');
    await register('mismatch', 'project-a', 'owned-b');
    await register('video', 'project-a', 'owned-a', 'video/mp4');
    expect((await store.listProjectImages('project-a', 1)).map(row => row.id)).toEqual([ownA.id]);
    expect((await store.listProjectImages('project-b', 1)).map(row => row.id)).toEqual([ownB.id]);
    expect((await store.listProjectImages('project-a', 2)).map(row => row.id)).toEqual([foreign.id]);
    expect(await store.listProjectImages('missing-project', 1)).toEqual([]);
    expect(await store.listImageProjects(99)).toEqual([]);
    expect(await store.listImageProjects(1)).toEqual([
      { id: 'project-a', name: 'Agent project A' }, { id: 'project-b', name: 'Agent project B' },
    ]);
  });

  it('gallery-c3: new discovery and listing require an explicit bearer and expose only safe scoped metadata', async () => {
    // Regression caught: AGENT_LOCAL bypass or a forged project header grants private-image discovery.
    const image = await register('http-image', 'project-a', 'owned-a');
    const ownerToken = new SessionsRepository().create(1).token;
    const foreignToken = new SessionsRepository().create(2).token;
    const app = express();
    app.use('/artifacts', mediaArtifactsRouter);
    app.use(errorHandler);
    const server = await startTestServer(app);
    closeServer = server.close;
    const headers = { Authorization: `Bearer ${ownerToken}`, 'X-Rhythm-Project-ID': 'project-a' };
    for (const suffix of ['/projects', '']) {
      const anonymous = await fetch(`${server.baseUrl}/artifacts${suffix}`, { headers: { 'X-Rhythm-Project-ID': 'project-a' } });
      expect(anonymous.status).toBe(401);
    }
    const projects = await fetch(`${server.baseUrl}/artifacts/projects`, { headers });
    expect(projects.status).toBe(200);
    expect(await projects.json()).toEqual([{ id: 'project-a', name: 'Agent project A' }]);
    const missingScope = await fetch(`${server.baseUrl}/artifacts`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(missingScope.status).toBe(400);
    const listed = await fetch(`${server.baseUrl}/artifacts`, { headers });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([{
      id: image.id, project: image.project, session: image.session, mime: image.mime,
      size: image.size, checksum: image.checksum, createdAt: image.createdAt,
      artifactUrl: `/artifacts/${image.id}`,
    }]);
    const foreignList = await fetch(`${server.baseUrl}/artifacts`, {
      headers: { ...headers, Authorization: `Bearer ${foreignToken}` },
    });
    expect(foreignList.status).toBe(200);
    expect(await foreignList.json()).toEqual([]);
    const bytes = await fetch(`${server.baseUrl}/artifacts/${image.id}`, { headers });
    expect(bytes.status).toBe(200);
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(Buffer.from('http-image'));
  });

  it('gallery-c9: unsupported PostgreSQL workspace galleries fail closed before any project query', async () => {
    // Regression caught: new Gallery queries JOIN the local-only projects table in hosted Postgres.
    const query = vi.fn();
    const unsupported = new MediaArtifactStore({ db, root, pool: { query } as unknown as Pool }) as ProjectionStore;
    await expect(Promise.resolve().then(() => unsupported.listImageProjects(1))).rejects.toThrow(/local SQLite/);
    await expect(Promise.resolve().then(() => unsupported.listProjectImages('project-a', 1))).rejects.toThrow(/local SQLite/);
    expect(query).not.toHaveBeenCalled();
    const descriptor = Object.getOwnPropertyDescriptor(env, 'dbClient')!;
    Object.defineProperty(env, 'dbClient', { ...descriptor, value: 'postgres' });
    try {
      const controller = new MediaArtifactsController() as unknown as Record<'listProjects' | 'list',
        (req: Request, res: Response, next: NextFunction) => Promise<void>>;
      const req = { auth: { user: { id: 1 } } } as unknown as Request;
      const res = { json: vi.fn() } as unknown as Response;
      for (const method of [controller.listProjects, controller.list]) {
        const next = vi.fn();
        await method.call(controller, req, res, next);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503, code: 'PROJECT_GALLERY_UNAVAILABLE' }));
      }
      expect(res.json).not.toHaveBeenCalled();
    } finally { Object.defineProperty(env, 'dbClient', descriptor); }
  });
});
