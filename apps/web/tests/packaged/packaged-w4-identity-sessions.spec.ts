// sessions-crud: account-switch isolation through a real sign-out and sign-in as a second identity.
import { randomUUID } from 'node:crypto';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ObservedApi, expectOwnedApiErrorLine, localRows, responseFor } from './feature-test';
import { expandRailGroup, openFixtureDb } from './helpers/w2-sessions-fixture';
import { identities, restoreIdentityA, switchIdentity, type Identity } from './helpers/w4-identity-switch';

const title = '[AI GAP:sessions-crud] after signing out and in as a second identity, each identity\'s session history and rail show only its own sessions, both ways @tier:no-model';
type Seed = { id: string; name: string; owner: number };
// w2-sessions-fixture.ts RAIL_GROUPS_KEY; restored on the live window because the switch closes the first one.
const RAIL_GROUPS_KEY = 'rhythm-agents-projects-open';

async function openAgents(page: Page, identity: Identity): Promise<ObservedApi> {
  const pending = responseFor(page, 'GET', '/agent-sessions');
  await page.goto('rhythm://app/index.html#/agents');
  await page.reload(); // an unchanged hash route can be a same-document navigation with no collection request
  const response = await pending;
  expect(response.status()).toBe(200);
  expect(new URL(response.url()).origin).toBe(API);
  expect(response.request().headers().authorization === `Bearer ${identity.token}`, `the session list must load as identity ${identity.name}`).toBe(true);
  return ObservedApi.from(response);
}

function insert(dbPath: string, row: Seed, cwd: string) {
  const db = openFixtureDb(dbPath), now = new Date().toISOString();
  try {
    expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(row.id)).toBeUndefined();
    db.prepare(`INSERT INTO agent_sessions
      (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,model_mode,last_activity_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, 'coding-agent', 'coding-agent', 'closed', cwd, row.name, row.owner, 0, 'chat', 'fixed', now, now, now);
  } finally { db.close(); }
}

/** History API and rendered rail agree: exactly `own` among this test's rows. */
async function expectOnly(page: Page, api: ObservedApi, tag: string, own: Seed, foreign: Seed | undefined) {
  const chats = await api.json<{ sessions: Array<{ id: string }> }>(`/agent-sessions?scope=chats&includeArchived=true&limit=100&search=${tag}`);
  expect(chats.sessions.map(row => row.id)).toEqual([own.id]);
  await expandRailGroup(page);
  await expect(page.getByTestId(`session-${own.id}`)).toContainText(own.name);
  if (foreign) await expect(page.getByTestId(`session-${foreign.id}`)).toHaveCount(0);
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: after logout the next identity's history or rail still shows the previous identity's sessions
  // (a renderer cache that survives the window rebuild, or a list scoped to the first bearer), or switching back
  // loses the first identity's own sessions.
  test.setTimeout(420_000);
  const { A, B, manifest } = identities();
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const tag = `w4iso${nonce}`;
  const rowA: Seed = { id: randomUUID(), name: `[smoke] ${tag} A`, owner: A.userId };
  const rowB: Seed = { id: randomUUID(), name: `[smoke] ${tag} B`, owner: B.userId };
  const inserted: Seed[] = [];
  const errors: unknown[] = [];
  // A desktop reader outside the traced page can resolve a foreign row by id; the owner check refuses it.
  for (const [row, reader] of [[rowA, B], [rowB, A]] as const) {
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${row.id} — AgentSession not found { authUserId: ${reader.userId} }`);
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${row.id}/messages?limit=200 — AgentSession not found { authUserId: ${reader.userId} }`);
  }
  const railGroups = await page.evaluate(key => localStorage.getItem(key), RAIL_GROUPS_KEY);
  try {
    insert(manifest.dbPath, rowA, manifest.fixtureRoot);
    inserted.push(rowA);
    await expectOnly(page, await openAgents(page, A), tag, rowA, undefined);

    let live = await switchIdentity(packaged, 'B');
    insert(manifest.dbPath, rowB, manifest.fixtureRoot); // B's user row exists once B has signed in
    inserted.push(rowB);
    await expectOnly(live, await openAgents(live, B), tag, rowB, rowA);

    live = await switchIdentity(packaged, 'A');
    await expectOnly(live, await openAgents(live, A), tag, rowA, rowB);
  } finally {
    try {
      const live = await restoreIdentityA(packaged);
      await live.goto('rhythm://app/index.html#/tasks');
      await live.evaluate(({ key, value }) => { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); },
        { key: RAIL_GROUPS_KEY, value: railGroups });
    } catch (error) { errors.push(error); }
    try {
      const db = openFixtureDb(manifest.dbPath);
      try {
        for (const row of inserted) {
          db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(row.id);
          expect(db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=?').run(row.id, row.name, row.owner).changes,
            `cleanup must remove only ${row.id}`).toBe(1);
        }
      } finally { db.close(); }
      expect(localRows('SELECT id FROM agent_sessions WHERE name LIKE ?', `[smoke] ${tag}%`)).toEqual([]);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'identity sessions cleanup failed');
  }
});
