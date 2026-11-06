import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { refreshSessionUser } from '../src/gateway/session-user.ts';

const cached = { id: 7, name: 'Owner', email: 'owner@example.test', role: 'admin', artifactTabIds: [] };
const login = { sessionToken: 'session-token', user: cached };
const respond = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('session user: a restored session renders with the server\'s current artifact tabs', async () => {
  // Regression: Electron's currentSession returns the user frozen at sign-in, so tabs saved during the
  // session (persisted server-side) were never restored after a reload.
  const calls = [];
  const fetcher = async (url, init) => { calls.push([url, init.headers.authorization]); return respond(200, { user: { ...cached, artifactTabIds: ['tab-1'], name: 'Renamed' } })(); };
  const user = await refreshSessionUser(login, 'http://127.0.0.1:4001/', fetcher);
  assert.deepEqual(calls, [['http://127.0.0.1:4001/auth/me', 'Bearer session-token']]);
  assert.deepEqual(user, { ...cached, artifactTabIds: ['tab-1'], name: 'Renamed' });
});

test('session user: every refresh failure keeps the cached user instead of signing out', async () => {
  for (const fetcher of [
    async () => { throw new TypeError('fetch failed'); },
    respond(401, { error: { code: 'UNAUTHORIZED' } }),
    respond(200, { user: { ...cached, id: 8, artifactTabIds: ['foreign'] } }),
    respond(200, { nope: true }),
    respond(200, { user: { ...cached, artifactTabIds: [1] } }),
    async () => new Response('not json', { status: 200 }),
  ]) {
    const user = await refreshSessionUser(login, 'https://api.example.test', fetcher);
    assert.deepEqual(user.artifactTabIds, []);
    assert.equal(user.id, 7);
  }
  let called = false;
  assert.equal(await refreshSessionUser(login, undefined, async () => { called = true; throw new Error('unused'); }), cached);
  assert.equal(called, false);
});

test('session user: the authenticated render path uses the refreshed user', () => {
  const source = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('const onAuthenticated'), source.indexOf('const renderSignIn'));
  assert.match(handler, /refreshSessionUser\(login, productionApiBase\)\.then\(\(user\) => \{\s*if \(expected !== authGeneration\) return;\s*try \{ renderGateway\(login\.sessionToken, user, mcpReady\)/);
  assert.doesNotMatch(handler, /renderGateway\(login\.sessionToken, login\.user/);
});
