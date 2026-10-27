import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createApp } from '../app';
import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { startTestServer } from './helpers/real_server';
import { UsersRepository } from '../repositories/users_repository';
import { SessionsRepository } from '../repositories/sessions_repository';

vi.mock('../services/opencode_engine', () => ({
  opencodeClient: {
    isReady: true,
    statusMessage: 'Opencode SDK ready',
    ensureReady: vi.fn().mockResolvedValue(true),
    listAuthedProviders: vi.fn().mockResolvedValue(['openai']),
    subscribeToEvents: vi.fn().mockResolvedValue(null),
    deleteSession: vi.fn().mockResolvedValue(true),
    removeWorktree: vi.fn().mockResolvedValue(true),
  },
  opencodeSessionMap: new Map<string, string>(),
}));
vi.mock('../services/opencode_stream_bridge', () => ({
  streamBridge: { streamSession: vi.fn(), stopStream: vi.fn(), clearErrorStatus: vi.fn(), dispose: vi.fn() },
}));

describe('agent session hard delete and legacy list owner scope', () => {
  let db: Database.Database;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let headers: Record<string, string>;
  let ownerId: number;
  let foreignId: number;

  const insert = (id: string, owner: number | null, parent: string | null, extra: { worktreePath?: string } = {}) => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO agent_sessions (id,agent_kind,status,cwd,name,owner_user_id,parent_session_id,category,is_system,worktree_path,last_activity_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,'chat',0,?,?,?,?)`).run(id, 'coding-agent', 'idle', '/tmp/w', id, owner, parent, extra.worktreePath ?? null, now, now, now);
  };
  const ids = () => (db.prepare('SELECT id FROM agent_sessions ORDER BY id').all() as Array<{ id: string }>).map(row => row.id);

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);
    const users = new UsersRepository();
    ownerId = users.create({ name: 'Owner', email: 'owner@example.invalid' }).id;
    foreignId = users.create({ name: 'Foreign', email: 'foreign@example.invalid' }).id;
    const token = (await new SessionsRepository().createAsync(ownerId)).token;
    headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    ({ baseUrl, close: closeServer } = await startTestServer(createApp()));
  });

  afterEach(async () => {
    await closeServer();
    vi.clearAllMocks();
  });

  it('removes the whole owned local tree, its child worktrees and memory rows, but never another owner\'s row', async () => {
    insert('parent', ownerId, null);
    insert('child', ownerId, 'parent', { worktreePath: '/tmp/w-child' });
    insert('grandchild', ownerId, 'child');
    insert('foreign-child', foreignId, 'parent');
    insert('unrelated', ownerId, null);
    for (const id of ['parent', 'child', 'grandchild', 'unrelated']) {
      db.prepare('INSERT INTO agent_memory_turn_receipts (session_id, created_at) VALUES (?, ?)').run(id, new Date().toISOString());
      db.prepare('INSERT INTO agent_session_memory_provenance (session_id) VALUES (?)').run(id);
    }

    const res = await fetch(`${baseUrl}/agent-sessions/parent/hard`, { method: 'DELETE', headers, body: JSON.stringify({ removeWorktree: true }) });
    expect(res.status).toBe(204);

    // Without the fix, child and grandchild survived as orphans (parent_session_id SET NULL).
    expect(ids()).toEqual(['foreign-child', 'unrelated']);
    const { opencodeClient } = await import('../services/opencode_engine');
    expect(opencodeClient.removeWorktree).toHaveBeenCalledWith('/tmp/w-child', '/tmp/w-child');
    const leftover = (table: string) => (db.prepare(`SELECT session_id FROM ${table} ORDER BY session_id`).all() as Array<{ session_id: string }>).map(row => row.session_id);
    expect(leftover('agent_memory_turn_receipts')).toEqual(['unrelated']);
    expect(leftover('agent_session_memory_provenance')).toEqual(['unrelated']);
  });

  it('keeps every local row when a child worktree cannot be removed, so the delete can be retried', async () => {
    insert('parent', ownerId, null);
    insert('child', ownerId, 'parent', { worktreePath: '/tmp/w-child' });
    const { opencodeClient } = await import('../services/opencode_engine');
    vi.mocked(opencodeClient.removeWorktree).mockResolvedValueOnce(false);
    const res = await fetch(`${baseUrl}/agent-sessions/parent/hard`, { method: 'DELETE', headers, body: JSON.stringify({ removeWorktree: true }) });
    expect(res.status).toBe(502);
    expect(ids()).toEqual(['child', 'parent']);
  });

  it('scopes the legacy unpaged list (chats, project, schedule, resumable) to the caller and ownerless rows', async () => {
    insert('own', ownerId, null);
    insert('ownerless', null, null);
    insert('foreign', foreignId, null);
    insert('foreign-child-of-own', foreignId, 'own');
    db.prepare("INSERT INTO agent_scheduled_tasks (id,name,prompt,schedule_type,agent_kind,created_at,updated_at) VALUES ('task','t','p','once','coding-agent',?,?)")
      .run(new Date().toISOString(), new Date().toISOString());
    db.prepare("UPDATE agent_sessions SET scheduled_task_id='task' WHERE id IN ('own','foreign')").run();
    db.prepare("UPDATE agent_sessions SET status='resumable', session_token='tok' WHERE id IN ('own','foreign')").run();

    const read = async (query: string) => {
      const res = await fetch(`${baseUrl}/agent-sessions${query}`, { headers });
      expect(res.status).toBe(200);
      return await res.json() as { sessions: Array<{ id: string; children?: Array<{ id: string }> }>; resumable: Array<{ id: string }> };
    };
    const chats = await read('?scope=chats');
    expect(chats.sessions.map(row => row.id).sort()).toEqual(['own', 'ownerless']);
    expect(chats.sessions.find(row => row.id === 'own')?.children ?? []).toEqual([]);
    expect(chats.resumable.map(row => row.id)).toEqual(['own']);
    expect((await read('?projectId=null')).sessions.map(row => row.id).sort()).toEqual(['own', 'ownerless']);
    expect((await read('?scheduledTaskId=task')).sessions.map(row => row.id)).toEqual(['own']);
  });
});
