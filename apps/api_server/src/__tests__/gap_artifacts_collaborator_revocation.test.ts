import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { createApp } from '../app';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import { startTestServer } from './helpers/real_server';

const storageRoot = path.join(tmpdir(), `gap-artifacts-${randomUUID()}`);
const defaultStorageRoot = env.liveArtifactStorageDir;
env.liveArtifactStorageDir = storageRoot;

type ErrorPayload = { error: { code: string; message: string } };

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

describe('coverage gap: live-artifact collaborator revocation', () => {
  let db: Database.Database;
  let users: UsersRepository;
  let sessions: SessionsRepository;
  let baseUrl: string;
  let close: () => Promise<void>;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);
    users = new UsersRepository();
    sessions = new SessionsRepository();
    ({ baseUrl, close } = await startTestServer(createApp()));
  });

  afterEach(async () => {
    await close();
    db.close();
    await rm(storageRoot, { recursive: true, force: true });
  });

  afterAll(async () => {
    env.liveArtifactStorageDir = defaultStorageRoot;
    await rm(storageRoot, { recursive: true, force: true });
  });

  async function headers(userId: number): Promise<Record<string, string>> {
    const session = await sessions.createAsync(userId);
    return {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json',
    };
  }

  function workspace(ownerId: number, memberId: number): number {
    const workspaceId = Number(
      db.prepare('INSERT INTO workspaces (name, join_code, created_by) VALUES (?, ?, ?)')
        .run(`[smoke] artifact workspace ${randomUUID()}`, randomUUID(), ownerId).lastInsertRowid,
    );
    for (const userId of [ownerId, memberId]) {
      db.prepare('INSERT INTO workspace_members (workspace_id, user_id) VALUES (?, ?)')
        .run(workspaceId, userId);
    }
    return workspaceId;
  }

  it('removes a still-workspace-member viewer from detail, render, and capability routes after owner revocation', async () => {
    // Bug caught: a removed collaborator can retain a live-artifact tab or capability route after owner revocation.
    const suffix = randomUUID();
    const owner = users.create({ name: '[smoke] artifact owner', email: `gap-artifact-owner-${suffix}@example.test` });
    const viewer = users.create({ name: '[smoke] artifact viewer', email: `gap-artifact-viewer-${suffix}@example.test` });
    const ownerHeaders = await headers(owner.id);
    const viewerHeaders = await headers(viewer.id);
    const workspaceId = workspace(owner.id, viewer.id);

    const created = await fetch(`${baseUrl}/live-artifacts`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        type: 'html',
        title: `[smoke] revocation artifact ${suffix}`,
        workspaceId,
        visibility: 'shared',
        collaborators: [viewer.id],
        declaredCapabilities: ['pco.services.read'],
        bundle: { html: `<main>${suffix}</main>`, css: '', js: '' },
        state: { nonce: suffix },
      }),
    });
    expect(created.status).toBe(201);
    const artifact = await json<{ id: string }>(created);

    const beforeDetail = await fetch(`${baseUrl}/live-artifacts/${artifact.id}`, { headers: viewerHeaders });
    expect(beforeDetail.status).toBe(200);
    expect(await json<{ id: string; state: { nonce: string } }>(beforeDetail)).toEqual(
      expect.objectContaining({ id: artifact.id, state: { nonce: suffix } }),
    );
    const beforeRender = await fetch(`${baseUrl}/live-artifacts/${artifact.id}/render`, { headers: viewerHeaders });
    expect(beforeRender.status).toBe(200);
    expect(await beforeRender.text()).toContain(`<main>${suffix}</main>`);

    // No PCO test double: this real route reaching its disconnected-account response proves the viewer passed capability authorization.
    const beforeCapability = await fetch(`${baseUrl}/live-artifacts/${artifact.id}/capabilities/pco.services.read`, {
      method: 'POST',
      headers: viewerHeaders,
      body: JSON.stringify({ operation: 'list_service_types' }),
    });
    expect(beforeCapability.status).toBe(400);
    expect(await json<ErrorPayload>(beforeCapability)).toEqual({
      error: { code: 'pco_not_connected', message: 'Planning Center is not connected' },
    });

    const revoked = await fetch(`${baseUrl}/live-artifacts/${artifact.id}/collaborators/${viewer.id}`, {
      method: 'DELETE',
      headers: ownerHeaders,
    });
    expect(revoked.status).toBe(204);
    expect(await revoked.text()).toBe('');
    expect(db.prepare('SELECT COUNT(*) AS count FROM live_artifact_collaborators WHERE artifact_id = ? AND user_id = ?')
      .get(artifact.id, viewer.id)).toEqual({ count: 0 });

    const viewerList = await fetch(`${baseUrl}/live-artifacts`, { headers: viewerHeaders });
    expect(viewerList.status).toBe(200);
    expect(await json<{ id: string }[]>(viewerList)).not.toContainEqual(expect.objectContaining({ id: artifact.id }));
    for (const suffixPath of ['', '/render', '/capabilities/pco.services.read']) {
      const response = await fetch(`${baseUrl}/live-artifacts/${artifact.id}${suffixPath}`, {
        method: suffixPath === '/capabilities/pco.services.read' ? 'POST' : 'GET',
        headers: viewerHeaders,
        body: suffixPath === '/capabilities/pco.services.read'
          ? JSON.stringify({ operation: 'list_service_types' })
          : undefined,
      });
      expect(response.status).toBe(404);
      expect(await json<ErrorPayload>(response)).toEqual({
        error: { code: 'NOT_FOUND', message: 'Live artifact not found' },
      });
    }

    const ownerDetail = await fetch(`${baseUrl}/live-artifacts/${artifact.id}`, { headers: ownerHeaders });
    expect(ownerDetail.status).toBe(200);
    expect(await json<{ state: { nonce: string } }>(ownerDetail)).toEqual(
      expect.objectContaining({ state: { nonce: suffix } }),
    );
  });
});
