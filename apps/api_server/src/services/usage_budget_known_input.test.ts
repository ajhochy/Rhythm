import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';

// Actual service/parser/router. Only fixture authority, credential boundaries and
// provider network are inert. These controls do not attest a packaged fixture.
const boundary = vi.hoisted(() => ({
  authority: vi.fn<() => null | { syntheticActor?: { modelLoan?: object } }>(),
  exists: vi.fn<() => boolean>(), read: vi.fn(), credentials: vi.fn(),
  anthropicList: vi.fn(), anthropicAccount: vi.fn(),
  openaiList: vi.fn(), openaiAccount: vi.fn(), network: vi.fn(),
}));
vi.mock('fs', () => ({ existsSync: boundary.exists, readFileSync: boundary.read }));
vi.mock('../config/env', () => ({
  env: { agentLocal: true }, GEMINI_CODE_ASSIST_PROJECT_ID: '',
  opencodeDataFile: () => '/inert-qualification-auth/auth.json',
}));
vi.mock('../utils/logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('../middleware/auth_middleware', () => ({ requireAuth: () => { throw new Error('Unexpected nonlocal auth seam'); } }));
vi.mock('./qualification_fixture_authority', () => ({ loadQualificationFixtureAuthority: boundary.authority }));
vi.mock('./credentials_bridge_service', () => ({ CredentialsBridgeService: class {
  readClaudeCreds() { return boundary.credentials(); }
} }));
vi.mock('./anthropic_accounts_service', () => ({ anthropicAccountsService: {
  listRedacted: boundary.anthropicList, getAccount: boundary.anthropicAccount,
} }));
vi.mock('./openai_accounts_service', () => ({ openaiAccountsService: {
  listRedacted: boundary.openaiList, getAccount: boundary.openaiAccount,
}, identityFromTokens: () => ({}) }));

const MARKER = 'openai-used-75-v1';
const knownProvider = {
  provider: 'openai', label: 'OpenAI — [smoke] known usage input', kind: 'window',
  items: [{ label: '5h limit', remainingFraction: 0.25, resetAt: '2033-05-18T03:33:20.000Z' }],
};

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('RHYTHM_QUALIFICATION_USAGE_INPUT', undefined);
  boundary.authority.mockReset().mockReturnValue({ syntheticActor: {} });
  boundary.exists.mockReset().mockReturnValue(false);
  boundary.read.mockReset(); boundary.credentials.mockReset().mockReturnValue(null);
  boundary.anthropicList.mockReset().mockReturnValue({ accounts: [], defaultAccountId: null });
  boundary.anthropicAccount.mockReset();
  boundary.openaiList.mockReset().mockReturnValue({ accounts: [], defaultAccountId: null });
  boundary.openaiAccount.mockReset();
  boundary.network.mockReset().mockRejectedValue(new Error('Unexpected provider network'));
  vi.stubGlobal('fetch', boundary.network);
});
afterEach(() => {
  try { expect(boundary.network).not.toHaveBeenCalled(); }
  finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); }
});

async function importKnownUsageService(marker: string | undefined = MARKER) {
  vi.stubEnv('RHYTHM_QUALIFICATION_USAGE_INPUT', marker);
  return import('./usage_budget_service');
}
function assertNoUsageInputs(): void {
  for (const fn of [boundary.exists, boundary.read, boundary.credentials,
    boundary.anthropicList, boundary.anthropicAccount, boundary.openaiList,
    boundary.openaiAccount, boundary.network]) expect(fn).not.toHaveBeenCalled();
}
async function requestBudget(query = ''): Promise<{ status: number; body: unknown }> {
  const { usageBudgetRouter } = await import('../routes/usage_budget_routes');
  const app = express(); app.use('/agents/usage-budget', usageBudgetRouter);
  const server = createServer(app);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as AddressInfo).port;
    return await new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: `/agents/usage-budget${query}`, method: 'GET' }, res => {
        let body = ''; res.setEncoding('utf8');
        res.on('data', part => { body += part; });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(body) }); }
          catch (error) { reject(error); }
        });
      });
      req.setTimeout(2500, () => req.destroy(new Error('Owned HTTP fixture timed out')));
      req.on('error', reject); req.end();
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

describe('approved known usage input: actual parser and HTTP route', () => {
  it('U01 converts raw 75 used to exactly 25 remaining before any credential/account/provider input', async () => {
    const service = await importKnownUsageService();
    const snapshot = await service.getUsageBudget({ force: true });
    expect(snapshot.providers).toEqual([knownProvider]);
    expect(Number.isFinite(Date.parse(snapshot.fetchedAt))).toBe(true);
    assertNoUsageInputs();
  });
  it('U02 serves the same actual parser outcome through the existing HTTP route', async () => {
    await importKnownUsageService();
    const response = await requestBudget('?force=true');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ providers: [knownProvider] });
    assertNoUsageInputs();
  });
  it('U03 refuses a marker without qualification authority before ordinary inputs', async () => {
    boundary.authority.mockReturnValue(null);
    const service = await importKnownUsageService();
    await expect(service.getUsageBudget({ force: true })).rejects.toThrow('Qualification usage input unavailable');
    assertNoUsageInputs();
  });
  it('U04 refuses nonsynthetic authority and does not make a production account look healthy', async () => {
    boundary.authority.mockReturnValue({});
    const service = await importKnownUsageService();
    await expect(service.getUsageBudget()).rejects.toThrow('Qualification usage input unavailable');
    assertNoUsageInputs();
  });
  it('U05 refuses arbitrary marker text instead of accepting a raw provider URL', async () => {
    const service = await importKnownUsageService('https://example.invalid/usage');
    await expect(service.getUsageBudget()).rejects.toThrow('Qualification usage input unavailable');
    expect(boundary.authority).not.toHaveBeenCalled(); assertNoUsageInputs();
  });
  it('U06 keeps diagnostic snapshots out of routing cache and paid recovery notifications', async () => {
    const service = await importKnownUsageService(); const listener = vi.fn();
    const unsubscribe = service.subscribeUsageBudgetRefresh(listener);
    try {
      expect((await service.getUsageBudget()).providers).toEqual([knownProvider]);
      expect((await service.getUsageBudget({ force: true })).providers).toEqual([knownProvider]);
      expect((await service.getUsageBudget({ cachedOnly: true })).providers).toEqual([]);
      expect(listener).not.toHaveBeenCalled(); assertNoUsageInputs();
    } finally { unsubscribe(); }
  });
  it('U07 revalidates authority on every read and never falls back to the diagnostic cache', async () => {
    const service = await importKnownUsageService();
    expect((await service.getUsageBudget()).providers).toEqual([knownProvider]);
    boundary.authority.mockReturnValue(null);
    await expect(service.getUsageBudget()).rejects.toThrow('Qualification usage input unavailable');
    await expect(service.getUsageBudget({ cachedOnly: true })).rejects.toThrow('Qualification usage input unavailable');
    assertNoUsageInputs();
  });
  it('U08 rejects authority retirement during parsing before exposing a snapshot', async () => {
    const service = await importKnownUsageService();
    boundary.authority.mockReturnValueOnce({ syntheticActor: {} }).mockReturnValueOnce({ syntheticActor: {} }).mockReturnValue(null);
    await expect(service.getUsageBudget()).rejects.toThrow('Qualification usage input unavailable');
    assertNoUsageInputs();
  });
  it('U09 excludes a fixture with a model loan at the authority boundary', async () => {
    boundary.authority.mockReturnValue({ syntheticActor: { modelLoan: {} } });
    const service = await importKnownUsageService();
    await expect(service.getUsageBudget()).rejects.toThrow('Qualification usage input unavailable');
    assertNoUsageInputs();
  });
  it('U10 ignores late marker injection and request query activation in an ordinary no-credential process', async () => {
    await import('./usage_budget_service');
    vi.stubEnv('RHYTHM_QUALIFICATION_USAGE_INPUT', MARKER);
    const response = await requestBudget('?force=true&RHYTHM_QUALIFICATION_USAGE_INPUT=openai-used-75-v1&used_percent=75');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ providers: expect.arrayContaining([
      expect.objectContaining({ provider: 'openai', kind: 'unavailable' }),
    ]) });
    expect((response.body as { providers: unknown[] }).providers).toHaveLength(4);
    expect(boundary.exists).toHaveBeenCalled();
  });
  it('U11 reports fixed unavailable HTTP status when known-input authority is absent', async () => {
    boundary.authority.mockReturnValue(null); await importKnownUsageService();
    const response = await requestBudget();
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'usage budget unavailable', detail: 'Error: Qualification usage input unavailable' });
    assertNoUsageInputs();
  });
  it('U12 refuses startup marker replacement rather than changing inputs midprocess', async () => {
    const service = await importKnownUsageService();
    vi.stubEnv('RHYTHM_QUALIFICATION_USAGE_INPUT', 'openai-used-25-v1');
    await expect(service.getUsageBudget()).rejects.toThrow('Qualification usage input unavailable');
    assertNoUsageInputs();
  });
});
