import Database from 'better-sqlite3';
import express from 'express';
import WebSocket from 'ws';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';

// Only engine/model transport is inert. Auth, project/session access, routes,
// repositories and actual WebSocket dispatch are production implementations.
vi.mock('../services/opencode_engine', () => ({ opencodeClient: {
  get isReady() { return true; }, statusMessage: 'owned fixture',
  ensureReady: vi.fn(async () => true), createSession: vi.fn(), createWorktree: vi.fn(),
  deleteSession: vi.fn(async () => true), removeWorktree: vi.fn(async () => true),
  promptAsync: vi.fn(async () => undefined),
  listAuthedProviders: vi.fn(async () => ['openai']), updateSessionPermissionMode: vi.fn(async () => true),
  updateSessionAllowlist: vi.fn(async () => true), updateSessionSkillAllowlist: vi.fn(async () => true),
  abortSession: vi.fn(async () => true),
  getSession: vi.fn(async () => null), listChildren: vi.fn(async () => []), forkSession: vi.fn(async () => null),
  listMessages: vi.fn(async () => []), listSkills: vi.fn(async () => []),
  reloadSkills: vi.fn(async () => undefined), reloadConfig: vi.fn(async () => undefined),
}, opencodeSessionMap: new Map<string, string>() }));


// HTTP/SQLite authority contracts. SDK creation is controlled and no model runs.
// Signed UI, real engine and native-client identity propagation are separate gates.
describe('new workspace project privacy', () => {
  let db: Database.Database;
  let root: string;
  let baseUrl: string;
  let close: (() => Promise<void>) | undefined;
  let a: { id: number; token: string };
  let b: { id: number; token: string };
  let projects: import('../repositories/projects_repository').ProjectsRepository;
  let server: import('node:http').Server;
  const sockets: WebSocket[] = [];
  const pendingRequests = new Set<Promise<Response>>();
  const requestControllers = new Set<AbortController>();
  const pendingReleases: Array<() => void> = [];
  let createSdk: unknown;
  let checkout: unknown;
  let createWorktree: unknown;

  const headers = (actor?: { token: string }) => ({
    'Content-Type': 'application/json',
    ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
  });
  const request = (url: string, actor: typeof a | undefined, method = 'GET', body?: unknown) => {
    const controller = new AbortController();
    requestControllers.add(controller);
    const result = fetch(`${baseUrl}${url}`, {
      method, headers: headers(actor), signal: controller.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    pendingRequests.add(result);
    const settled = () => { pendingRequests.delete(result); requestControllers.delete(controller); };
    // Observe rejection immediately without changing the promise/assertion returned to the test.
    void result.then(settled, settled);
    return result;
  };
  const create = async (name = 'Private A', cwd = root) => {
    const response = await request('/projects', a, 'POST', { name, cwd, ownerUserId: b.id });
    expect(response.status).toBe(201);
    return await response.json() as { id: string; ownerUserId: number; cwd: string };
  };
  const share = (id: string, actor = a) => request(`/projects/${id}/members`, actor, 'POST', { userId: b.id });

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.resetModules();
    vi.stubEnv('AGENT_LOCAL', 'true');
    const { runMigrations } = await import('../database/migrations');
    const { setDb } = await import('../database/db');
    const { UsersRepository } = await import('../repositories/users_repository');
    const { SessionsRepository } = await import('../repositories/sessions_repository');
    const { ProjectsRepository } = await import('../repositories/projects_repository');
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);
    root = mkdtempSync(path.join(os.tmpdir(), 'workspace-privacy-'));
    const users = new UsersRepository();
    const sessions = new SessionsRepository();
    const owner = users.create({ name: 'Owner A', email: 'privacy-a@example.invalid' });
    const other = users.create({ name: 'Other B', email: 'privacy-b@example.invalid' });
    a = { id: owner.id, token: (await sessions.createAsync(owner.id)).token };
    b = { id: other.id, token: (await sessions.createAsync(other.id)).token };
    projects = new ProjectsRepository();
    const { opencodeClient, opencodeSessionMap } = await import('../services/opencode_engine');
    opencodeSessionMap.clear();
    Object.assign(opencodeClient, {
      ensureReady: vi.fn(async () => true), createSession: vi.fn(), createWorktree: vi.fn(),
      deleteSession: vi.fn(async () => true), removeWorktree: vi.fn(async () => true),
      promptAsync: vi.fn(async () => false), abortSession: vi.fn(async () => true),
      getSession: vi.fn(async () => null), listChildren: vi.fn(async () => []), forkSession: vi.fn(async () => null),
      listMessages: vi.fn(async () => []), listSkills: vi.fn(async () => []),
      reloadSkills: vi.fn(async () => undefined), reloadConfig: vi.fn(async () => undefined),
      listAuthedProviders: vi.fn(async () => ['openai']), updateSessionPermissionMode: vi.fn(async () => true),
      updateSessionAllowlist: vi.fn(async () => true), updateSessionSkillAllowlist: vi.fn(async () => true),
    });
    // The gateway has an initial history guard distinct from the late SDK seam.
    // Use its actual implementation against this real empty migrated fixture ledger.
    const { OpencodeClientService } = await import('../services/opencode_client_service');
    const historyClient = new OpencodeClientService();
    Object.assign(opencodeClient, { assertDayflowSdkHistoryMayBeReused: historyClient.assertDayflowSdkHistoryMayBeReused.bind(historyClient) });
    const { streamBridge } = await import('../services/opencode_stream_bridge');
    const vcs = await import('../services/vcs_probe');
    vi.spyOn(opencodeClient, 'isReady', 'get').mockReturnValue(true);
    createSdk = vi.spyOn(opencodeClient, 'createSession').mockImplementation(async () => ({ id: `controlled-${crypto.randomUUID()}` }));
    createWorktree = vi.spyOn(opencodeClient, 'createWorktree').mockRejectedValue(new Error('Unexpected worktree dispatch'));
    checkout = vi.spyOn(vcs, 'gitCheckout').mockReturnValue({ ok: true, stderr: '' });
    vi.spyOn(streamBridge, 'streamSession').mockResolvedValue(undefined);
    const { createApp } = await import('../app');
    const { requireAuth } = await import('../middleware/auth_middleware');
    const { requireMobileProject, listMobileProjects } = await import('../services/mobile_project_scope');
    const { errorHandler } = await import('../middleware/error_handler');
    const app = express();
    // Exercise the production mobile scope using a verified user identity on this
    // fixture-only route. Physical Device pairing is a separate existing contract.
    app.get('/privacy-mobile/projects', requireAuth, (req, res) => {
      res.json(listMobileProjects(projects, req.auth!.user.id));
    });
    app.get('/privacy-mobile/project', requireAuth, requireMobileProject(projects), (req, res) => {
      res.json({ id: req.mobileProject!.id });
    });
    app.use(createApp());
    app.use(errorHandler);
    ({ baseUrl, close, server } = await startTestServer(app));
  });

  afterEach(async () => {
    // Release every owned suspension even when an earlier assertion failed.
    for (const release of pendingReleases.splice(0)) release();
    const cleanupDeadline = setTimeout(() => { for (const controller of requestControllers) controller.abort(); }, 1500);
    try { await Promise.allSettled([...pendingRequests]); }
    finally { clearTimeout(cleanupDeadline); for (const controller of requestControllers) controller.abort(); requestControllers.clear(); }
    for (const socket of sockets.splice(0)) socket.terminate();
    await close?.();
    const { setDb } = await import('../database/db');
    setDb(null);
    db?.close();
    if (root) rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('privacy-c1: derives the creator and hides new private rows from another user and anonymous local reads', async () => {
    const project = await create();
    expect(project.ownerUserId).toBe(a.id);
    expect(db.prepare('SELECT owner_user_id FROM projects WHERE id=?').get(project.id)).toEqual({ owner_user_id: a.id });
    expect(db.prepare('SELECT count(*) AS count FROM workspace_project_members WHERE project_id=?').get(project.id)).toEqual({ count: 0 });
    expect(await (await request('/projects', b)).json()).toEqual([]);
    expect(await (await request('/projects', undefined)).json()).toEqual([]);
    expect((await request(`/projects/${project.id}`, b)).status).toBe(404);
    expect((await request(`/projects/${project.id}`, undefined)).status).toBe(404);
  });

  it('privacy-c2: requires explicit authentication for new creation even when one local account is signed in', async () => {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(b.id);
    expect((await request('/projects', undefined, 'POST', { name: 'No bearer', cwd: root })).status).toBe(401);
    expect(projects.list()).toEqual([]);
  });

  it('privacy-c3: denies every foreign direct CRUD and VCS route before effects', async () => {
    const project = await create();
    for (const [method, suffix, body] of [
      ['PATCH', '', { name: 'stolen' }], ['DELETE', '', undefined],
      ['POST', '/refresh-vcs', undefined], ['GET', '/branches', undefined],
      ['POST', '/checkout', { branch: 'stolen' }],
    ] as const) {
      expect((await request(`/projects/${project.id}${suffix}`, b, method, body)).status).toBe(404);
    }
    expect(checkout).not.toHaveBeenCalled();
    expect(projects.findById(project.id)?.name).toBe('Private A');
  });

  it('privacy-c4: only the owner grants and revokes read/use without granting project management', async () => {
    const project = await create();
    expect((await share(project.id, b)).status).toBe(404);
    expect((await share(project.id)).status).toBe(201);
    expect((await share(project.id)).status).toBe(201);
    expect(db.prepare('SELECT count(*) AS count FROM workspace_project_members WHERE project_id=?').get(project.id)).toEqual({ count: 1 });
    expect((await request(`/projects/${project.id}`, b)).status).toBe(200);
    expect((await request(`/projects/${project.id}/branches`, b)).status).toBe(200);
    expect((await request(`/projects/${project.id}`, b, 'PATCH', { name: 'member edit' })).status).toBe(404);
    expect((await share(project.id, b)).status).toBe(404);
    expect((await request(`/projects/${project.id}/checkout`, b, 'POST', { branch: 'other' })).status).toBe(404);
    expect((await request('/agent-sessions', b, 'POST', { projectId: project.id, cwd: root, branch: 'other' })).status).toBe(404);
    expect(checkout).not.toHaveBeenCalled();
    expect((await request(`/projects/${project.id}/members/${b.id}`, a, 'DELETE')).status).toBe(204);
    expect((await request(`/projects/${project.id}`, b)).status).toBe(404);
    expect((await request(`/projects/${project.id}`, a)).status).toBe(200);
  });

  it('privacy-c5: rejects explicit, omitted, null and symlink folder binding before checkout or worktree dispatch', async () => {
    const project = await create();
    const alias = path.join(root, 'alias');
    symlinkSync(root, alias, 'dir');
    for (const selection of [{ projectId: project.id }, {}, { projectId: null }]) {
      const response = await request('/agent-sessions', b, 'POST', {
        cwd: alias, name: 'Foreign bind', branch: 'stolen', isolateWorktree: true, ...selection,
      });
      expect(response.status).toBe(404);
    }
    expect(createSdk).not.toHaveBeenCalled();
    expect(checkout).not.toHaveBeenCalled();
    expect(createWorktree).not.toHaveBeenCalled();
    expect(db.prepare('SELECT count(*) AS count FROM agent_sessions WHERE project_id=?').get(project.id)).toEqual({ count: 0 });
  });

  it('privacy-c6: sharing permits an independently owned session and revocation fences it without exposing the creator session', async () => {
    const project = await create();
    const ownerResponse = await request('/agent-sessions', a, 'POST', { projectId: project.id, cwd: root, name: 'A secret session' });
    expect(ownerResponse.status).toBe(201);
    const ownerSession = await ownerResponse.json() as { id: string };
    expect((await share(project.id)).status).toBe(201);
    const memberResponse = await request('/agent-sessions', b, 'POST', { projectId: project.id, cwd: root, name: 'B own session' });
    expect(memberResponse.status).toBe(201);
    const member = await memberResponse.json() as { id: string; ownerUserId: number };
    expect(member.ownerUserId).toBe(b.id);
    expect((await request(`/agent-sessions/${ownerSession.id}?transcriptLimit=0`, b)).status).toBe(404);
    for (const suffix of ['', '&limit=20']) {
      const listing = await (await request(`/agent-sessions?projectId=${project.id}${suffix}`, b)).json() as { sessions: Array<{ id: string }> };
      expect(listing.sessions.map(row => row.id)).toEqual([member.id]);
    }
    await request(`/projects/${project.id}/members/${b.id}`, a, 'DELETE');
    expect((await request(`/agent-sessions/${member.id}?transcriptLimit=0`, b)).status).toBe(404);
    expect((await request('/agent-sessions', b, 'POST', { projectId: project.id, cwd: root })).status).toBe(404);
    expect(db.prepare('SELECT owner_user_id FROM agent_sessions WHERE id=?').get(ownerSession.id)).toEqual({ owner_user_id: a.id });
  });

  it('privacy-c7: mobile discovery and direct resolution follow current membership', async () => {
    const project = await create();
    expect(await (await request('/privacy-mobile/projects', b)).json()).toEqual([]);
    const resolve = () => fetch(`${baseUrl}/privacy-mobile/project`, { headers: { ...headers(b), 'X-Rhythm-Project-ID': project.id } });
    expect((await resolve()).status).toBe(404);
    await share(project.id);
    expect(await (await request('/privacy-mobile/projects', b)).json()).toEqual([{ id: project.id, name: 'Private A', icon: null }]);
    expect((await resolve()).status).toBe(200);
    await request(`/projects/${project.id}/members/${b.id}`, a, 'DELETE');
    expect((await resolve()).status).toBe(404);
  });

  it('privacy-c8: duplicate folder errors and concurrent creates reveal no foreign metadata', async () => {
    const project = await create();
    const duplicate = await request('/projects', b, 'POST', { name: 'B', cwd: root });
    expect(duplicate.status).toBe(404);
    expect(await duplicate.text()).not.toContain('Private A');
    const other = path.join(root, 'other');
    mkdirSync(other);
    const results = await Promise.all([a, a].map(actor => request('/projects', actor, 'POST', { name: 'Race', cwd: other })));
    expect(results.map(row => row.status).sort()).toEqual([201, 400]);
    expect(db.prepare('SELECT count(*) AS count FROM projects WHERE cwd=?').get(other)).toEqual({ count: 1 });
    expect(projects.findById(project.id)?.ownerUserId).toBe(a.id);
  });

  it('privacy-c9: additive migration preserves legacy rows and their historical access', async () => {
    const legacy = projects.insert({ name: 'Legacy', cwd: root, icon: null, vcs: { vcsRoot: null, vcsBranch: null, vcsDirty: false, vcsCheckedAt: null } });
    const before = db.prepare('SELECT * FROM projects WHERE id=?').get(legacy.id);
    const { runMigrations } = await import('../database/migrations');
    runMigrations(db);
    expect(db.prepare('SELECT * FROM projects WHERE id=?').get(legacy.id)).toEqual(before);
    expect((await request(`/projects/${legacy.id}`, b)).status).toBe(200);
    expect((await request(`/projects/${legacy.id}`, undefined)).status).toBe(200);
    expect((await share(legacy.id)).status).toBe(409);
    expect(db.prepare('SELECT owner_user_id FROM projects WHERE id=?').get(legacy.id)).toEqual({ owner_user_id: null });
  });

  it('privacy-c10: fresh Coordinator workspaces carry creator privacy while old provenance is untouched', async () => {
    const created = projects.createCoordinatorOwned({ ownerUserId: a.id, setupKey: 'fresh', cwd: root, profileId: 'coding-agent', name: 'Fresh C2', workspaceGeneration: 1 });
    expect(created.project.ownerUserId).toBe(a.id);
    expect((await request(`/projects/${created.project.id}`, b)).status).toBe(404);
    const { canUseWorkspaceProject } = await import('../security/workspace_project_access');
    expect(canUseWorkspaceProject(created.project, b.id, projects)).toBe(false);
    await share(created.project.id);
    expect(canUseWorkspaceProject(created.project, b.id, projects)).toBe(true);
    await request(`/projects/${created.project.id}/members/${b.id}`, a, 'DELETE');
    expect(canUseWorkspaceProject(created.project, b.id, projects)).toBe(false);
  });
  it('privacy-c11: shared project membership never exposes another user through WebSocket initial lists, events or prompts', async () => {
    const project = await create();
    const response = await request('/agent-sessions', a, 'POST', { projectId: project.id, cwd: root, name: 'Private socket history' });
    expect(response.status).toBe(201);
    const session = await response.json() as { id: string };
    await share(project.id);
    const { attachWsGateway, broadcast } = await import('../services/ws_gateway');
    const wss = attachWsGateway(server);
    const observed = new Map<number, Array<Record<string, unknown>>>();
    try {
      for (const actor of [a, b]) {
        const frames: Array<Record<string, unknown>> = [];
        observed.set(actor.id, frames);
        const socket = new WebSocket(baseUrl.replace('http:', 'ws:') + '/ws/agents', { headers: { Authorization: `Bearer ${actor.token}` } });
        sockets.push(socket);
        socket.on('message', raw => frames.push(JSON.parse(String(raw))));
        await once(socket, 'open');
        await vi.waitFor(() => expect(frames.some(frame => frame.type === 'sessions.list')).toBe(true));
      }
      expect(JSON.stringify(observed.get(a.id))).toContain('Private socket history');
      expect(JSON.stringify(observed.get(b.id))).not.toContain('Private socket history');
      broadcast({ v: 1, type: 'output', id: session.id, data: 'PRIVATE_SOCKET_SENTINEL' });
      broadcast({ v: 1, type: 'privacy.control', marker: 'ordered-control' });
      await vi.waitFor(() => {
        for (const actor of [a, b]) expect(observed.get(actor.id)?.some(frame => frame.marker === 'ordered-control')).toBe(true);
      });
      expect(JSON.stringify(observed.get(a.id))).toContain('PRIVATE_SOCKET_SENTINEL');
      expect(JSON.stringify(observed.get(b.id))).not.toContain('PRIVATE_SOCKET_SENTINEL');
      sockets[1].send(JSON.stringify({ type: 'session.input', id: session.id, data: 'Attempt another user prompt' }));
      await vi.waitFor(() => expect(observed.get(b.id)?.some(frame => frame.type === 'error' && frame.id === session.id)).toBe(true));
      expect(db.prepare('SELECT count(*) AS count FROM agent_session_messages WHERE session_id=?').get(session.id)).toEqual({ count: 0 });
    } finally {
      for (const socket of sockets.splice(0)) socket.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
    }
  });

  it('privacy-c12: browser-style first-frame authentication derives identity from the verified bearer and refreshes only that private catalog', async () => {
    const project = await create();
    const response = await request('/agent-sessions', a, 'POST', { projectId: project.id, cwd: root, name: 'Browser private session' });
    expect(response.status).toBe(201);
    const { attachWsGateway } = await import('../services/ws_gateway');
    const wss = attachWsGateway(server);
    const frames: Array<Record<string, unknown>> = [];
    const socket = new WebSocket(baseUrl.replace('http:', 'ws:') + '/ws/agents');
    sockets.push(socket);
    socket.on('message', raw => frames.push(JSON.parse(String(raw))));
    try {
      await once(socket, 'open');
      await vi.waitFor(() => expect(frames.some(frame => frame.type === 'sessions.list')).toBe(true));
      expect(JSON.stringify(frames)).not.toContain('Browser private session');
      socket.send(JSON.stringify({ type: 'session.authenticate', bearer: b.token, userId: a.id }));
      await vi.waitFor(() => expect(frames.filter(frame => frame.type === 'session.authenticated')).toHaveLength(1));
      expect(JSON.stringify(frames)).not.toContain('Browser private session');
      socket.send(JSON.stringify({ type: 'session.authenticate', bearer: a.token }));
      await vi.waitFor(() => expect(frames.filter(frame => frame.type === 'session.authenticated')).toHaveLength(2));
      await vi.waitFor(() => expect(JSON.stringify(frames)).toContain('Browser private session'));
      const privateCatalog = frames.findIndex(frame => frame.type === 'sessions.list' && JSON.stringify(frame).includes('Browser private session'));
      const lastAck = frames.map(frame => frame.type).lastIndexOf('session.authenticated');
      expect(privateCatalog).toBeGreaterThan(lastAck);
    } finally {
      for (const active of sockets.splice(0)) active.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
    }
  });


  it('privacy-c13: owner sharing uses actual person labels and never exposes auth/provider fields', async () => {
    const project = await create();
    expect((await request(`/projects/${project.id}/share-options`, b)).status).toBe(404);
    const options = await (await request(`/projects/${project.id}/share-options`, a)).json();
    expect(options).toEqual([{ userId: b.id, name: 'Other B', email: 'privacy-b@example.invalid' }]);
    await share(project.id);
    expect(await (await request(`/projects/${project.id}/members`, a)).json()).toEqual(options);
    expect(JSON.stringify(options)).not.toMatch(/googleSub|sessionToken|provider|credential/);
  });

  it('privacy-c14: revoke notifies only the actual removed member, and idle private events stop immediately', async () => {
    const project = await create(); await share(project.id);
    const session = await (await request('/agent-sessions', b, 'POST', { projectId: project.id, cwd: root, name: 'Member private session' })).json() as { id: string };
    const { attachWsGateway, broadcast } = await import('../services/ws_gateway'); const wss = attachWsGateway(server);
    const observed = new Map<number, Array<Record<string, unknown>>>();
    try {
      for (const actor of [a,b]) {
        const frames: Array<Record<string, unknown>>=[]; observed.set(actor.id,frames);
        const socket=new WebSocket(baseUrl.replace('http:','ws:')+'/ws/agents',{headers:{Authorization:`Bearer ${actor.token}`}});sockets.push(socket);
        socket.on('message',raw=>frames.push(JSON.parse(String(raw))));await once(socket,'open');
        await vi.waitFor(()=>expect(frames.some(f=>f.type==='sessions.list')).toBe(true));
      }
      await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');
      broadcast({v:1,type:'output',id:session.id,data:'AFTER_REVOKE_PRIVATE'});broadcast({v:1,type:'privacy.control',marker:'revoke-complete'});
      await vi.waitFor(()=>{for(const actor of [a,b])expect(observed.get(actor.id)?.some(f=>f.marker==='revoke-complete')).toBe(true);});
      expect(observed.get(b.id)?.filter(f=>f.type==='project.access.revoked')).toEqual([{v:1,type:'project.access.revoked',projectId:project.id}]);
      expect(observed.get(a.id)?.filter(f=>f.type==='project.access.revoked')).toEqual([]);
      expect(JSON.stringify(observed.get(b.id))).not.toContain('AFTER_REVOKE_PRIVATE');
      await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');broadcast({v:1,type:'privacy.control',marker:'repeat-complete'});
      await vi.waitFor(()=>expect(observed.get(b.id)?.some(f=>f.marker==='repeat-complete')).toBe(true));
      expect(observed.get(b.id)?.filter(f=>f.type==='project.access.revoked')).toHaveLength(1);
    } finally {for(const socket of sockets.splice(0))socket.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));}
  });

  it('privacy-c15: membership lost during SDK create keeps no live mapping or credential routing', async () => {
    const project=await create();await share(project.id);
    const {opencodeClient,opencodeSessionMap}=await import('../services/opencode_engine');
    let release!:(v:{id:string})=>void;const pending=new Promise<{id:string}>(r=>{release=r;});pendingReleases.push(()=>release({id:'owned-revoked-sdk'}));
    vi.mocked(opencodeClient.createSession).mockReturnValueOnce(pending as never);
    const creating=request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root,name:'Revoked while creating'});
    await vi.waitFor(()=>expect(opencodeClient.createSession).toHaveBeenCalledTimes(1));
    await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');release({id:'owned-revoked-sdk'});
    expect((await creating).status).toBe(404);
    expect(opencodeClient.deleteSession).toHaveBeenCalledWith('owned-revoked-sdk',root);
    const rows=db.prepare('SELECT id,status,sdk_session_id FROM agent_sessions WHERE project_id=?').all(project.id) as Array<{id:string;status:string;sdk_session_id:string|null}>;
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({status:'closed',sdk_session_id:null});expect(opencodeSessionMap.has(rows[0].id)).toBe(false);
  });

  it('privacy-c16: membership lost during owned worktree create retains a closed private cleanup anchor without force removal', async () => {
    const project=await create();await share(project.id);const {opencodeClient}=await import('../services/opencode_engine');
    const worktree=path.join(root,'owned-worktree');mkdirSync(worktree);
    let release!:(v:{name:string;directory:string;branch:string})=>void;const pending=new Promise<{name:string;directory:string;branch:string}>(r=>{release=r;});pendingReleases.push(()=>release({name:'owned-worktree',directory:worktree,branch:'owned-branch'}));
    vi.mocked(opencodeClient.createWorktree).mockReturnValueOnce(pending as never);
    const creating=request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root,isolateWorktree:true});
    await vi.waitFor(()=>expect(opencodeClient.createWorktree).toHaveBeenCalledTimes(1));
    await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');release({name:'owned-worktree',directory:worktree,branch:'owned-branch'});
    expect((await creating).status).toBe(404);expect(opencodeClient.createSession).not.toHaveBeenCalled();
    expect(opencodeClient.removeWorktree).not.toHaveBeenCalled();
    expect(db.prepare('SELECT owner_user_id,status,worktree_path,sdk_session_id FROM agent_sessions WHERE project_id=?').all(project.id)).toEqual([{owner_user_id:b.id,status:'closed',worktree_path:worktree,sdk_session_id:null}]);
    expect((await request('/agent-sessions',b,'POST',{cwd:worktree,projectId:null})).status).toBe(404);
  });

  it('privacy-c17: null project binding on an existing private cwd cannot bypass session HTTP or socket reads', async () => {
    await create();const {AgentSessionsRepository}=await import('../repositories/agent_sessions_repository');
    const session=new AgentSessionsRepository().insert({agentKind:'claude-code',taskId:null,name:'Null binding private',cwd:root,ownerUserId:b.id,projectId:null});
    for(const suffix of ['?transcriptLimit=0','/files/content?path=SKILL.md','/vcs/status'])expect((await request(`/agent-sessions/${session.id}${suffix}`,b)).status).toBe(404);
    const listing=await(await request('/agent-sessions',b)).json();expect(JSON.stringify(listing)).not.toContain(session.id);
  });

  it('privacy-c18: legacy ancestor cwd cannot read or checkout an inaccessible private descendant', async () => {
    const child=path.join(root,'private-child');mkdirSync(child);await create('Private child',child);
    const legacy=projects.insert({name:'Legacy parent',cwd:root,icon:null,vcs:{vcsRoot:null,vcsBranch:null,vcsDirty:false,vcsCheckedAt:null}});
    expect((await request(`/projects/${legacy.id}`,b)).status).toBe(200); // legacy catalog remains intact
    expect((await request(`/projects/${legacy.id}/checkout`,b,'POST',{branch:'other'})).status).toBe(404);
    expect((await request('/agent-sessions',b,'POST',{cwd:root,projectId:null})).status).toBe(404);expect(checkout).not.toHaveBeenCalled();expect(createSdk).not.toHaveBeenCalled();
    const {AgentSessionsRepository}=await import('../repositories/agent_sessions_repository');
    const session=new AgentSessionsRepository().insert({agentKind:'claude-code',taskId:null,name:'Ancestor cannot browse child',cwd:root,ownerUserId:b.id,projectId:legacy.id});
    expect((await request(`/agent-sessions/${session.id}/files/content?path=private-child/secret.md`,b)).status).toBe(404);
  });

  it('privacy-c19: a long-lived verified mobile scope loses path use immediately after revoke', async () => {
    const project=await create();await share(project.id);const {resolveMobileProject,resolveMobileProjectPath}=await import('../services/mobile_project_scope');
    const scope=resolveMobileProject(project.id,projects,b.id);expect(resolveMobileProjectPath(scope,'.')).toBe(root);
    await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');expect(()=>resolveMobileProjectPath(scope,'.')).toThrow();
  });

  it('privacy-c20: private project deletion retains the session authorization anchor and does not orphan private rows', async () => {
    const project=await create();const response=await request('/agent-sessions',a,'POST',{projectId:project.id,cwd:root});expect(response.status).toBe(201);
    expect((await request(`/projects/${project.id}`,a,'DELETE')).status).toBe(409);expect(projects.findById(project.id)).not.toBeNull();
  });


  it('privacy-c21: a member cannot select another owner child SDK history through their own parent', async () => {
    const project=await create();await share(project.id);
    const parentA=await(await request('/agent-sessions',a,'POST',{projectId:project.id,cwd:root,name:'A parent'})).json() as {id:string;sdkSessionId:string};
    const parentB=await(await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root,name:'B parent'})).json() as {id:string;sdkSessionId:string};
    const {opencodeClient}=await import('../services/opencode_engine');
    vi.mocked(opencodeClient.getSession).mockResolvedValue({id:'foreign-child',parentID:parentA.sdkSessionId,directory:root} as never);
    expect((await request(`/agent-sessions/${parentB.id}/children/foreign-child/messages`,b)).status).toBe(404);
    expect(opencodeClient.listMessages).not.toHaveBeenCalled();
    expect((await request('/agent-sessions/foreign-child/children',b)).status).toBe(404);
    expect(opencodeClient.listChildren).not.toHaveBeenCalled();
  });

  it('privacy-c22: the actual owned child chain remains readable and private fork retains its owner', async () => {
    const project=await create();const parent=await(await request('/agent-sessions',a,'POST',{projectId:project.id,cwd:root})).json() as {id:string;sdkSessionId:string};
    const {opencodeClient}=await import('../services/opencode_engine');
    vi.mocked(opencodeClient.getSession).mockResolvedValue({id:'own-child',parentID:parent.sdkSessionId,directory:root} as never);
    expect((await request(`/agent-sessions/${parent.id}/children/own-child/messages`,a)).status).toBe(200);
    expect(opencodeClient.listMessages).toHaveBeenCalledWith('own-child',root);
    vi.mocked(opencodeClient.forkSession).mockResolvedValue({id:'own-fork'} as never);
    const response=await request(`/agent-sessions/${parent.id}/fork`,a,'POST',{messageId:'explicit-fork-point'});
    expect(response.status).toBe(201);expect(await response.json()).toMatchObject({ownerUserId:a.id,projectId:project.id});
  });


  it('privacy-c23: a delayed actual child history read cannot return private bytes after membership revoke', async () => {
    const project=await create();await share(project.id);
    const parent=await(await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root})).json() as {id:string;sdkSessionId:string};
    const {opencodeClient}=await import('../services/opencode_engine');
    vi.mocked(opencodeClient.getSession).mockResolvedValue({id:'own-pending-child',parentID:parent.sdkSessionId,directory:root} as never);
    let release!:(v:unknown[])=>void;const pending=new Promise<unknown[]>(r=>{release=r;});pendingReleases.push(()=>release([]));vi.mocked(opencodeClient.listMessages).mockReturnValueOnce(pending as never);
    const reading=request(`/agent-sessions/${parent.id}/children/own-pending-child/messages`,b);
    await vi.waitFor(()=>expect(opencodeClient.listMessages).toHaveBeenCalledTimes(1));
    await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');
    release([{info:{id:'private_message',role:'assistant',time:{created:1}},parts:[{id:'private_part',type:'text',text:'DELAYED_PRIVATE_BYTES'}]}]);
    const response=await reading;expect(response.status).toBe(404);expect(await response.text()).not.toContain('DELAYED_PRIVATE_BYTES');
  });


  it('privacy-c24: actual private worktree roots outside the base folder retain privacy for null/cwd-only entry', async () => {
    const base=path.join(root,'base');const worktree=path.join(root,'separate-worktree');mkdirSync(base);mkdirSync(worktree);
    const project=await create('Private base',base);const {opencodeClient}=await import('../services/opencode_engine');
    vi.mocked(opencodeClient.createWorktree).mockResolvedValueOnce({name:'private-owned',directory:worktree,branch:'private-owned'} as never);
    const response=await request('/agent-sessions',a,'POST',{cwd:base,projectId:project.id,isolateWorktree:true});expect(response.status).toBe(201);
    const session=await response.json() as {id:string};
    expect((await request('/agent-sessions',b,'POST',{cwd:worktree,projectId:null})).status).toBe(404);
    expect((await request(`/agent-sessions/${session.id}/hard`,a,'DELETE')).status).toBe(409);
    const own=await request('/agent-sessions',a,'POST',{cwd:worktree,projectId:null});expect(own.status).toBe(201);expect(await own.json()).toMatchObject({projectId:project.id,ownerUserId:a.id});
    expect((await request('/projects',b,'POST',{name:'Cannot claim worktree',cwd:worktree})).status).toBe(404);
  });


  it('privacy-c25: a paused resume cannot reattach a private session after membership revoke', async () => {
    const project=await create();await share(project.id);const session=await(await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root})).json() as {id:string;sdkSessionId:string};
    db.prepare("UPDATE agent_sessions SET status='resumable',session_token='synthetic-resume' WHERE id=?").run(session.id);
    const {opencodeClient,opencodeSessionMap}=await import('../services/opencode_engine');opencodeSessionMap.delete(session.id);
    let release!:(v:unknown)=>void;const pending=new Promise<unknown>(r=>{release=r;});pendingReleases.push(()=>release({id:session.sdkSessionId,directory:root}));vi.mocked(opencodeClient.getSession).mockReturnValueOnce(pending as never);
    const resuming=request(`/agent-sessions/${session.id}/resume`,b,'POST',{});await vi.waitFor(()=>expect(opencodeClient.getSession).toHaveBeenCalledTimes(1));
    await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');release({id:session.sdkSessionId,directory:root});
    expect((await resuming).status).toBe(404);expect(opencodeSessionMap.has(session.id)).toBe(false);
    expect(db.prepare('SELECT status FROM agent_sessions WHERE id=?').get(session.id)).toEqual({status:'resumable'});
  });


  it('privacy-c26: idle authenticated session SSE closes immediately when its actual member is revoked', async () => {
    const project=await create();expect((await share(project.id)).status).toBe(201);
    const session=await(await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root})).json() as {id:string};
    const controller=new AbortController();const response=await fetch(`${baseUrl}/agent-sessions/${session.id}/events`,{headers:headers(b),signal:controller.signal});
    expect(response.status).toBe(200);const reader=response.body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('connected');
      const ended=reader.read();void ended.catch(()=>{});expect((await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE')).status).toBe(204);
      expect(await ended).toMatchObject({done:true});
    } finally {controller.abort();await reader.cancel().catch(()=>{});}
  });


  it('privacy-c27: holds an attached private folder move and keeps the old root closed', async () => {
    const project = await create();
    const created = await request('/agent-sessions', a, 'POST', { projectId: project.id, cwd: root });
    expect(created.status).toBe(201);
    const destination = path.join(root, 'moved'); mkdirSync(destination);
    expect((await request(`/projects/${project.id}`, a, 'PATCH', { cwd: destination })).status).toBe(409);
    expect(projects.findById(project.id)?.cwd).toBe(project.cwd);
    vi.mocked((await import('../services/opencode_engine')).opencodeClient.createSession).mockClear();
    for (const binding of [{}, { projectId: null }]) {
      expect((await request('/agent-sessions', b, 'POST', { cwd: root, ...binding })).status).toBe(404);
    }
    expect(createSdk).not.toHaveBeenCalled();
  });

  it.each([false, true])('privacy-c28: provider-validation await fences later PATCH effects (revoke=%s)', async revoke => {
    const project = await create(); await share(project.id);
    const made = await request('/agent-sessions', b, 'POST', { projectId: project.id, cwd: root });
    expect(made.status).toBe(201);
    const session = await made.json() as { id: string };
    const { opencodeClient } = await import('../services/opencode_engine');
    let release!: (providers: string[]) => void, entered!: () => void;
    const pending = new Promise<string[]>(resolve => { release = resolve; });pendingReleases.push(()=>release(['openai']));
    const started = new Promise<void>(resolve => { entered = resolve; });
    Object.assign(opencodeClient, {
      listAuthedProviders: vi.fn(() => { entered(); return pending; }),
      updateSessionCatalogMetadata: vi.fn(async () => true),
      updateSessionPermissionMode: vi.fn(async () => true),
    });
    const before = db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(session.id);
    const patch = request(`/agent-sessions/${session.id}`, b, 'PATCH', { name: 'Allowed new name', providerId: 'openai', permissionMode: 'default' });
    await started;
    if (revoke) await request(`/projects/${project.id}/members/${b.id}`, a, 'DELETE');
    release(['openai']);
    expect((await patch).status).toBe(revoke ? 404 : 200);
    if (revoke) {
      expect(opencodeClient.updateSessionCatalogMetadata).not.toHaveBeenCalled();
      expect(opencodeClient.updateSessionPermissionMode).not.toHaveBeenCalled();
      expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(session.id)).toEqual(before);
    } else {
      expect(opencodeClient.updateSessionCatalogMetadata).toHaveBeenCalledOnce();
      expect(opencodeClient.updateSessionPermissionMode).toHaveBeenCalledOnce();
      expect((db.prepare('SELECT name FROM agent_sessions WHERE id=?').get(session.id) as {name:string}).name).toBe('Allowed new name');
    }
  });

  it('privacy-c29: revocation during SDK metadata wait prevents later permission and durable PATCH writes', async () => {
    const project = await create(); await share(project.id);
    const made = await request('/agent-sessions', b, 'POST', { projectId: project.id, cwd: root });
    expect(made.status).toBe(201); const session = await made.json() as {id:string};
    const { opencodeClient } = await import('../services/opencode_engine');
    let release!: (ok:boolean)=>void, entered!:()=>void;
    const pending = new Promise<boolean>(resolve=>{release=resolve;});pendingReleases.push(()=>release(false));
    const started = new Promise<void>(resolve=>{entered=resolve;});
    Object.assign(opencodeClient, { updateSessionCatalogMetadata:vi.fn(()=>{entered();return pending;}), updateSessionPermissionMode:vi.fn(async()=>true) });
    const before=db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(session.id);
    const patch=request(`/agent-sessions/${session.id}`,b,'PATCH',{name:'SDK accepted before revoke',permissionMode:'default'});
    await started; await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE'); release(true);
    expect((await patch).status).toBe(404);
    expect(opencodeClient.updateSessionCatalogMetadata).toHaveBeenCalledOnce(); // already-completed SDK effect is not claimed rolled back
    expect(opencodeClient.updateSessionPermissionMode).not.toHaveBeenCalled();
    expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(session.id)).toEqual(before);
  });

  it('privacy-c30: actual SDK child upsert and unresolved data frames never broadcast private properties to foreign sockets', async () => {
    const project=await create(); await share(project.id);
    const made=await request('/agent-sessions',a,'POST',{projectId:project.id,cwd:root});
    expect(made.status).toBe(201); const parent=await made.json() as {id:string;sdkSessionId:string};
    const { attachWsGateway,broadcast }=await import('../services/ws_gateway');
    const { OpencodeStreamBridge }=await import('../services/opencode_stream_bridge');
    const { AgentSessionsRepository }=await import('../repositories/agent_sessions_repository');
    const wss=attachWsGateway(server), frames:Array<Array<Record<string,unknown>>> = [];
    try {
      for(const actor of [a,b,undefined]) {
        const received:Array<Record<string,unknown>>=[]; frames.push(received);
        const socket=new WebSocket(baseUrl.replace('http:','ws:')+'/ws/agents',actor?{headers:{Authorization:`Bearer ${actor.token}`}}:{});
        sockets.push(socket); socket.on('message',raw=>received.push(JSON.parse(String(raw))));
        await once(socket,'open'); await vi.waitFor(()=>expect(received.some(frame=>frame.type==='sessions.list')).toBe(true));
      }
      const bridge=new OpencodeStreamBridge();
      const relay=(event:unknown)=>(bridge as unknown as {_relayEvent(event:unknown):void})._relayEvent(event);
      relay({type:'session.created',properties:{sessionID:'private-child-sdk',info:{id:'private-child-sdk',parentID:parent.sdkSessionId,title:'PRIVATE_CHILD_SENTINEL',directory:root}}});
      const child=new AgentSessionsRepository().findBySdkSessionId('private-child-sdk');
      expect(child?.ownerUserId).toBe(a.id); expect(child?.projectId).toBe(project.id);
      relay({type:'session.created',properties:{sessionID:'unknown-root-sdk',info:{id:'unknown-root-sdk',title:'UNMAPPED_PRIVATE_SENTINEL',directory:root}}});
      relay({type:'file.edited',properties:{file:'UNMAPPED_FILE_SENTINEL'}});
      relay({type:'worktree.ready',properties:{name:'UNMAPPED_WORKTREE_SENTINEL'}});
      relay({type:'vcs.branch.updated',properties:{branch:'UNMAPPED_BRANCH_SENTINEL'}});
      broadcast({v:1,type:'privacy.control',marker:'bridge-finished'});
      await vi.waitFor(()=>frames.forEach(rows=>expect(rows.some(row=>row.marker==='bridge-finished')).toBe(true)));
      expect(JSON.stringify(frames[0])).toContain('PRIVATE_CHILD_SENTINEL');
      for(const rows of frames.slice(1)) expect(JSON.stringify(rows)).not.toContain('PRIVATE_CHILD_SENTINEL');
      for(const rows of frames) expect(JSON.stringify(rows)).not.toMatch(/UNMAPPED_(PRIVATE|FILE|WORKTREE|BRANCH)_SENTINEL/);
    } finally { for(const socket of sockets.splice(0))socket.terminate(); await new Promise<void>(resolve=>wss.close(()=>resolve())); }
  });

  it.each(['prompt','promptAsync','dispatchCommand'] as const)('privacy-c31: actual %s final exposure repeats current membership after the last history await', async method => {
    const project=await create(); await share(project.id);
    const made=await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root});
    const row=await made.json() as {id:string;sdkSessionId:string};
    const { OpencodeClientService }=await import('../services/opencode_client_service');
    const { AgentSessionsRepository }=await import('../repositories/agent_sessions_repository');
    const { canReadWorkspaceSession }=await import('../security/workspace_project_access');
    const service=new OpencodeClientService();
    const sdk=vi.fn(async()=>({data:{info:{id:'inert-message'},parts:[]}}));
    Object.assign(service,{client:{session:{prompt:sdk,promptAsync:sdk,command:sdk}},status:'ready'});
    let release!:()=>void,entered!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;});pendingReleases.push(()=>release()); const started=new Promise<void>(resolve=>{entered=resolve;});
    // Only suspend the unrelated history await. The actual project/session predicate and SDK wrapper remain real.
    const realHistoryCheck=service.assertDayflowSdkHistoryMayBeReused.bind(service);
    vi.spyOn(service,'assertDayflowSdkHistoryMayBeReused').mockImplementation(async(...args)=>{await realHistoryCheck(...args);entered();await pending;});
    const finalExposure=()=>{if(!canReadWorkspaceSession(new AgentSessionsRepository().findById(row.id)!,b.id))throw new Error('Retired private project');};
    const committed=vi.fn(async()=>undefined);
    const call=()=> method==='prompt'
      ? service.prompt(row.sdkSessionId,'private prompt',undefined,root,undefined,committed,undefined,undefined,finalExposure)
      : method==='promptAsync'
        ? service.promptAsync(row.sdkSessionId,'private prompt',undefined,root,undefined,undefined,committed,undefined,undefined,undefined,undefined,undefined,finalExposure)
        : service.dispatchCommand(row.sdkSessionId,'help','',{directory:root},finalExposure);
    const attempt=call(); await started; await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE'); release();
    await attempt.catch(()=>undefined); expect(sdk).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledTimes(method==='dispatchCommand'?0:1);
    await share(project.id); await call(); expect(sdk).toHaveBeenCalledOnce();
    expect(committed).toHaveBeenCalledTimes(method==='dispatchCommand'?0:2);
  });

  it('privacy-c32: actual HTTP prompt-to-gateway composition forwards the final guard through the real async client',async()=>{
    const project=await create();await share(project.id);
    const made=await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root});expect(made.status).toBe(201);
    const session=await made.json() as {id:string};
    db.prepare("UPDATE agent_sessions SET provider_id='openai',model_id='synthetic-fixture',model_mode='fixed' WHERE id=?").run(session.id);
    const {OpencodeClientService}=await import('../services/opencode_client_service');
    const {opencodeClient}=await import('../services/opencode_engine');
    const service=new OpencodeClientService(), sdk=vi.fn(async()=>({data:{}}));
    Object.assign(service,{client:{session:{promptAsync:sdk}},status:'ready'});
    let release!:()=>void,entered!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});pendingReleases.push(()=>release());
    const realHistoryCheck=service.assertDayflowSdkHistoryMayBeReused.bind(service);
    vi.spyOn(service,'assertDayflowSdkHistoryMayBeReused').mockImplementation(async(...args)=>{await realHistoryCheck(...args);entered();await pending;});
    vi.mocked(opencodeClient.promptAsync).mockImplementation(service.promptAsync.bind(service));
    const attempt=request(`/agent-sessions/${session.id}/prompt`,b,'POST',{prompt:'Private authorized prompt'});
    await Promise.race([started, attempt.then(()=>{throw new Error('HTTP request settled before the intended late history suspension');})]);
    await request(`/projects/${project.id}/members/${b.id}`,a,'DELETE');release();
    expect((await attempt).status).toBeGreaterThanOrEqual(400);expect(sdk).not.toHaveBeenCalled();
  });


  it.each(['session.input','session.command'] as const)('privacy-c33: %s forwards the socket-generation fence across the actual SDK history await',async type=>{
    const project=await create();await share(project.id);
    const made=await request('/agent-sessions',b,'POST',{projectId:project.id,cwd:root});expect(made.status).toBe(201);
    const session=await made.json() as {id:string};
    db.prepare("UPDATE agent_sessions SET provider_id='openai',model_id='synthetic-fixture',model_mode='fixed' WHERE id=?").run(session.id);
    const {OpencodeClientService}=await import('../services/opencode_client_service');
    const {opencodeClient}=await import('../services/opencode_engine');
    const {attachWsGateway}=await import('../services/ws_gateway');
    const service=new OpencodeClientService(),sdk=vi.fn(async()=>({data:{info:{id:'synthetic-message'},parts:[]}}));
    Object.assign(service,{client:{session:{promptAsync:sdk,command:sdk}},status:'ready'});
    let release!:()=>void,entered!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});pendingReleases.push(()=>release());
    const realHistoryCheck=service.assertDayflowSdkHistoryMayBeReused.bind(service);
    vi.spyOn(service,'assertDayflowSdkHistoryMayBeReused').mockImplementation(async(...args)=>{await realHistoryCheck(...args);entered();await pending;});
    let dispatchFinished!:()=>void, rejectEarly!:(error:Error)=>void, reachedHistory=false;
    const finished=new Promise<void>(resolve=>{dispatchFinished=resolve;});
    const earlyError=new Promise<never>((_resolve,reject)=>{rejectEarly=reject;});
    // The returned SDK wrapper attempt supplies a real completion barrier for both old and corrected source.
    vi.mocked(opencodeClient.promptAsync).mockImplementation(async(...args)=>{try{return await service.promptAsync(...args);}finally{dispatchFinished();}});
    Object.assign(opencodeClient,{dispatchCommand:vi.fn(async(...args:Parameters<typeof service.dispatchCommand>)=>{try{return await service.dispatchCommand(...args);}finally{dispatchFinished();}})});
    const wss=attachWsGateway(server),frames:Array<Record<string,unknown>>=[];
    const socket=new WebSocket(baseUrl.replace('http:','ws:')+'/ws/agents',{headers:{Authorization:`Bearer ${b.token}`}});
    sockets.push(socket);socket.on('message',raw=>{
      const frame=JSON.parse(String(raw)) as Record<string,unknown>;frames.push(frame);
      if(frame.type==='error'&&!reachedHistory)rejectEarly(new Error('Gateway refused before the intended late history suspension'));
    });
    void earlyError.catch(()=>{});
    try {
      await once(socket,'open');await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='sessions.list')).toBe(true));
      socket.send(JSON.stringify({type,id:session.id,data:'Private input',command:'help',arguments:''}));
      await Promise.race([started,earlyError,finished.then(()=>{throw new Error('SDK attempt finished before late history suspension');})]);
      reachedHistory=true;
      socket.send(JSON.stringify({type:'session.authenticate',bearer:a.token}));
      await vi.waitFor(()=>expect(frames.filter(frame=>frame.type==='session.authenticated')).toHaveLength(2));
      release();await finished;
      expect(sdk).not.toHaveBeenCalled();
      await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='error'&&frame.id===session.id)).toBe(true));
    } finally {release();if(reachedHistory)await finished;socket.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));}
  });

});
