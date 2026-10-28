/**
 * Agent approvals are owner-scoped like the paged agent-sessions history.
 *
 * Regression caught: GET /agent-approvals selected by status only, so any
 * signed-in caller saw every user's approval cards, and PATCH let one user
 * decide a card bound to another user's session.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createApp } from '../app';
import { startTestServer } from './helpers/real_server';
import { runMigrations } from '../database/migrations';
import { setDb, getDb } from '../database/db';
import { UsersRepository } from '../repositories/users_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import { AgentApprovalsRepository, type AgentApproval } from '../repositories/agent_approvals_repository';
import {
  installHumanApprovalTestCredentials,
  signHumanApprovalDecision,
  type HumanApprovalTestCredentials,
} from './helpers/human_approval_test_credentials';

function insertSession(id: string, ownerUserId: number | null) {
  getDb()
    .prepare(`INSERT INTO agent_sessions (id, agent_kind, cwd, name, owner_user_id) VALUES (?, 'claude', '/tmp', ?, ?)`)
    .run(id, id, ownerUserId);
}

describe('agent approvals owner scope', () => {
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let creds: HumanApprovalTestCredentials;
  let headersA: Record<string, string>;
  let cards: Record<'own' | 'foreign' | 'ownerless' | 'noSession', AgentApproval>;

  beforeEach(async () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);

    const users = new UsersRepository();
    const authSessions = new SessionsRepository();
    const userA = users.create({ name: 'A', email: 'a@example.com' });
    const userB = users.create({ name: 'B', email: 'b@example.com' });
    const tokenA = (await authSessions.createAsync(userA.id)).token;
    creds = installHumanApprovalTestCredentials();
    headersA = { Authorization: `Bearer ${tokenA}`, ...creds.capabilityHeader };

    insertSession('sess-a', userA.id);
    insertSession('sess-b', userB.id);
    insertSession('sess-none', null);
    const repo = new AgentApprovalsRepository();
    cards = {
      own: repo.create({ sessionId: 'sess-a', action: 'own card' }),
      foreign: repo.create({ sessionId: 'sess-b', action: 'foreign card' }),
      ownerless: repo.create({ sessionId: 'sess-none', action: 'ownerless card' }),
      noSession: repo.create({ sessionId: null, action: 'no-session card' }),
    };

    ({ baseUrl, close: closeServer } = await startTestServer(createApp()));
  });

  afterEach(async () => {
    await closeServer();
  });

  it.each(['pending', 'all'])('GET ?status=%s hides another user\'s cards', async (status) => {
    const res = await fetch(`${baseUrl}/agent-approvals?status=${status}`, { headers: headersA });
    expect(res.status).toBe(200);
    const actions = ((await res.json()) as { action: string }[]).map((c) => c.action).sort();
    expect(actions).toEqual(['no-session card', 'own card', 'ownerless card']);
  });

  it('PATCH on another user\'s card is a 404 and leaves it pending', async () => {
    const res = await fetch(`${baseUrl}/agent-approvals/${cards.foreign.id}`, {
      method: 'PATCH',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'approved',
        signature: signHumanApprovalDecision(creds, cards.foreign as never, 'approved'),
      }),
    });
    expect(res.status).toBe(404);
    expect(new AgentApprovalsRepository().getById(cards.foreign.id)?.status).toBe('pending');

    const own = await fetch(`${baseUrl}/agent-approvals/${cards.own.id}`, {
      method: 'PATCH',
      headers: { ...headersA, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'approved',
        signature: signHumanApprovalDecision(creds, cards.own as never, 'approved'),
      }),
    });
    expect(own.status).toBe(200);
  });

  it('internal callers keep the unscoped list', () => {
    expect(new AgentApprovalsRepository().list(null)).toHaveLength(4);
  });
});
