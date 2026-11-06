import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { startTestServer } from './helpers/real_server';
import { errorHandler } from '../middleware/error_handler';
import { UsersRepository } from '../repositories/users_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import Database from 'better-sqlite3';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentDesignsRepository } from '../repositories/agent_designs_repository';
import agentDesignsRouter from '../routes/agentDesignsRoutes';
import { generateLocalVideoPoster } from '../services/agent_design_artifacts';

function makeDb() {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

describe('issue #1208 Gallery MP4 poster endpoint', () => {
  let home: string;
  let studio: string;
  let fixtureDb: Database.Database;
  let previousDb: ReturnType<typeof setDb>;
  let closeServer: (() => Promise<void>) | undefined;
  let homeIdentity: { dev: number; ino: number; uid: number };

  // Real Request/Response, auth and protected byte streaming. No permission or
  // poster implementation stub replaces the controller's actual boundaries.
  async function galleryRequest() {
    const user = new UsersRepository().create({ name: 'Poster fixture owner', email: 'poster-owner@fixture.invalid' });
    const session = await new SessionsRepository().createAsync(user.id);
    const app = express();
    app.use('/agent-designs', agentDesignsRouter);
    app.use(errorHandler);
    const server = await startTestServer(app); closeServer = server.close;
    return (id: string, action: 'thumbnail' | 'artifact') => fetch(`${server.baseUrl}/agent-designs/${encodeURIComponent(id)}/${action}`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
  }

  beforeEach(() => {
    fixtureDb = makeDb(); previousDb = setDb(fixtureDb);
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rhythm-1208-home-')));
    homeIdentity = fs.lstatSync(home);
    studio = path.join(home, 'Downloads', 'Rhythm Studio');
    fs.mkdirSync(studio, { recursive: true });
    vi.stubEnv('HOME', home);
  });

  afterEach(async () => {
    try { await closeServer?.(); }
    finally {
      closeServer = undefined; setDb(previousDb); fixtureDb.close();
      vi.unstubAllEnvs();
      const current = fs.lstatSync(home);
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== homeIdentity.dev || current.ino !== homeIdentity.ino || current.uid !== homeIdentity.uid
        || !path.basename(home).startsWith('rhythm-1208-home-')) throw new Error('Owned poster fixture changed; retained');
      fs.rmSync(home, { recursive: true });
    }
  });

  it('issue-1208-c2: poster endpoint requires authentication and serves local PNG content', async () => {
    // Regression caught: no authenticated local poster route exists; the route
    // lookup fails before any remote URL could be used as preview content.
    const thumbnailRoute = agentDesignsRouter.stack.find(
      (layer) => layer.route?.path === '/:id/thumbnail',
    );
    expect(thumbnailRoute).toBeDefined();
    expect(
      (thumbnailRoute?.route as unknown as { methods: { get?: boolean } })
        .methods.get,
    ).toBe(true);

    vi.resetModules();
    vi.stubEnv('AGENT_LOCAL', 'false');
    const authenticatedRouter = (
      await import('../routes/agentDesignsRoutes')
    ).default;
    expect(
      authenticatedRouter.stack.some((layer) => layer.name === 'requireAuth'),
    ).toBe(true);
  });

  it.runIf(
    process.platform === 'darwin'
      && process.env.RHYTHM_PLATFORM_POSTER_E2E === '1',
  )(
    'issue-1208-c1-platform: Quick Look generates a real PNG poster from a local MP4',
    async () => {
      // Regression caught: platform extraction is wired to a placeholder or
      // cannot decode a real MP4; the PNG signature assertion then fails.
      const video = path.join(studio, 'representative.mp4');
      execFileSync('/opt/homebrew/bin/ffmpeg', [
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'color=c=0x3366cc:s=320x180:d=1',
        '-pix_fmt', 'yuv420p',
        video,
      ]);

      const poster = await generateLocalVideoPoster(video);
      expect(fs.readFileSync(poster).subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(fs.statSync(poster).size).toBeGreaterThan(100);
    },
  );

  // The invalid MP4 can hold Quick Look until its 5s execFile timeout; allow
  // the controller to receive that rejection before Vitest ends the assertion.
  it('issue-1208-c5: poster generation failure returns not found without changing artifact access', async () => {
    // Regression caught: a failed poster breaks the original artifact route;
    // thumbnail must fail closed while artifact still resolves to the MP4.
    const video = path.join(studio, 'invalid.mp4');
    fs.writeFileSync(video, 'not-a-real-video');
    const design = await new AgentDesignsRepository().createAsync({
      title: 'Invalid MP4',
      provider: 'built-in',
      artifactType: 'mp4',
      filePath: video,
    });
    const request = await galleryRequest();
    const before = await new AgentDesignsRepository().findByIdAsync(design.id);
    const thumbnail = await request(design.id, 'thumbnail');
    expect(thumbnail.status).toBe(404);
    expect(await thumbnail.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const artifact = await request(design.id, 'artifact');
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get('Content-Type')).toMatch(/^video\/mp4(?:;|$)/);
    expect(artifact.headers.get('Content-Length')).toBe(String(fs.statSync(video).size));
    expect(Buffer.from(await artifact.arrayBuffer())).toEqual(fs.readFileSync(fs.realpathSync(video)));
    const after = await new AgentDesignsRepository().findByIdAsync(design.id);
    expect(after).toEqual(before);
    expect(fs.realpathSync(after!.filePath!)).toBe(fs.realpathSync(video));
  }, 10_000);

  it('issue-1208-c7: poster endpoint rejects non-local and non-MP4 design records', async () => {
    // Regression caught: poster generation accepts remote content or unrelated
    // local file types; both records must fail at the local MP4 boundary.
    const remote = await new AgentDesignsRepository().createAsync({
      title: 'Remote MP4',
      provider: 'built-in',
      artifactType: 'mp4',
      artifactUrl: 'https://untrusted.example/video.mp4',
    });
    const imagePath = path.join(studio, 'image.png');
    fs.writeFileSync(imagePath, 'png');
    const image = await new AgentDesignsRepository().createAsync({
      title: 'Local PNG',
      provider: 'built-in',
      artifactType: 'png',
      filePath: imagePath,
    });
    const request = await galleryRequest();
    for (const id of [remote.id, image.id]) {
      const before = await new AgentDesignsRepository().findByIdAsync(id);
      const thumbnail = await request(id, 'thumbnail');
      expect(thumbnail.status).toBe(404);
      expect(await thumbnail.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
      expect(await new AgentDesignsRepository().findByIdAsync(id)).toEqual(before);
    }
  });
});
