/**
 * Removing an MCP server through DELETE /opencode/mcp/:name must also drop its OAuth client + tokens from
 * mcp-auth.json. Before the fix the grant stayed on disk, so re-adding the same name/URL reconnected on the old
 * credential with no consent (seen by packaged-w3-settings-mcp-credentials.spec.ts). Uses the REAL McpOAuthService
 * singleton and McpAuthStore against the hermetic opencode data path; only the engine boundary is stubbed.
 *
 * Run with:
 *   cd apps/api_server && npx vitest run src/__tests__/mcp_remove_clears_oauth_credential.test.ts
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { AppError } from '../errors/app_error';

const { removeMcpSpy } = vi.hoisted(() => ({ removeMcpSpy: vi.fn() }));

vi.mock('../services/opencode_engine', () => ({
  opencodeClient: {
    isReady: true,
    removeMcp: removeMcpSpy,
    reconnectMcp: vi.fn().mockResolvedValue(true),
    listMcp: vi.fn().mockResolvedValue({}),
    getPersistedMcpConfigs: vi.fn().mockResolvedValue({}),
    statusMessage: 'ready',
    listCommands: vi.fn().mockResolvedValue([]),
  },
  opencodeSessionMap: new Map(),
}));

vi.mock('../config/env', async () => ({
  ...(await import('./helpers/opencode_paths_mock')).opencodePathMocks,
  env: { agentLocal: true, agentExecutionEnabled: true, role: 'local', corsAllowedOrigins: [], jwtSecret: 'test-secret' },
}));

import { createApp } from '../app';
import { startTestServer } from './helpers/real_server';
import { defaultMcpAuthFilePath } from '../services/mcp_auth_store';

const entry = (url: string) => ({ clientInfo: { clientId: `client-${url}` }, serverUrl: url,
  tokens: { accessToken: `secret-${url}`, refreshToken: `refresh-${url}`, expiresAt: 4_102_444_800, scope: 'x' } });

describe('DELETE /opencode/mcp/:name clears the stored MCP OAuth credential', () => {
  let baseUrl: string;
  let close: () => Promise<void>;
  const file = defaultMcpAuthFilePath();
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

  beforeEach(async () => {
    vi.clearAllMocks();
    expect(file).not.toContain('/.local/share/opencode/'); // hermetic path, never the developer's real store
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ removed: entry('http://127.0.0.1:1/mcp'), kept: entry('http://127.0.0.1:2/mcp') }));
    setDb((() => { const db = new Database(':memory:'); db.pragma('foreign_keys = ON'); runMigrations(db); return db; })());
    ({ baseUrl, close } = await startTestServer(createApp()));
  });

  afterEach(async () => { await close(); });

  it('drops only the removed server entry after a successful remove', async () => {
    removeMcpSpy.mockResolvedValueOnce(undefined);
    const res = await fetch(`${baseUrl}/opencode/mcp/removed`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(removeMcpSpy).toHaveBeenCalledWith('removed');
    expect(existsSync(file)).toBe(true);
    expect(read()).toEqual({ kept: entry('http://127.0.0.1:2/mcp') });
  });

  it('keeps the credential when the remove itself fails', async () => {
    removeMcpSpy.mockRejectedValueOnce(new AppError(502, 'SDK_ERROR', 'removeMcp failed'));
    const res = await fetch(`${baseUrl}/opencode/mcp/removed`, { method: 'DELETE' });
    expect(res.status).toBe(502);
    expect(Object.keys(read()).sort()).toEqual(['kept', 'removed']);
  });
});
