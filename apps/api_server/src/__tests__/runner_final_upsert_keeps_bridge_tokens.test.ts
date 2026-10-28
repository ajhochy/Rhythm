import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentSessionMessagesRepository } from '../repositories/agent_session_messages_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';

/**
 * AgentRunner's completion write (`upsertStructured(..., null, null)`) lands on the same row the stream
 * bridge's `message.updated` already filled with the engine's tokens/cost. Passing null must not erase them:
 * research budgets, Runs usage and run quality all sum `tokens_json`, so a single-message stage whose
 * bridge event won the race was counted as zero tokens and a maxTokens budget never tripped.
 */
let db: Database.Database;
let messages: AgentSessionMessagesRepository;
let sessionId: string;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  setDb(db);
  messages = new AgentSessionMessagesRepository();
  sessionId = new AgentSessionsRepository().insert({
    agentKind: 'claude-code', cwd: '/private/tmp/rhythm-final-upsert', name: 'Research stage', taskId: null, taskTitle: null,
  }).id;
});

afterEach(() => { db.close(); });

const row = () => db.prepare('SELECT tokens_json, cost, parts_json FROM agent_session_messages WHERE session_id=? AND sdk_message_id=?')
  .get(sessionId, 'msg_final') as { tokens_json: string | null; cost: number | null; parts_json: string | null };

describe('runner completion upsert after the bridge recorded usage', () => {
  it('keeps the bridge-recorded tokens and cost when the runner writes the final parts without usage', () => {
    const tokens = { input: 60_000, output: 10, reasoning: 0, cache: { read: 0, write: 0 } };
    messages.upsertMessageInfo(sessionId, 'msg_final', 'output', JSON.stringify(tokens), 0.25, JSON.stringify({ id: 'msg_final', role: 'assistant' }));
    messages.upsertStructured(sessionId, 'msg_final', 'output', JSON.stringify([{ type: 'text', text: 'final report' }]), null, null);
    expect(row()).toEqual({ tokens_json: JSON.stringify(tokens), cost: 0.25, parts_json: JSON.stringify([{ type: 'text', text: 'final report' }]) });
  });

  it('still writes usage a caller does supply (fork copy)', () => {
    messages.upsertMessageInfo(sessionId, 'msg_final', 'output', JSON.stringify({ input: 1, output: 1 }), 0.01);
    messages.upsertStructured(sessionId, 'msg_final', 'output', '[]', JSON.stringify({ input: 5, output: 7 }), 0.5);
    expect(row()).toMatchObject({ tokens_json: JSON.stringify({ input: 5, output: 7 }), cost: 0.5 });
  });
});
