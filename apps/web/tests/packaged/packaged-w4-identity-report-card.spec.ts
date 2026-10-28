// Report Card owner isolation across two signed-in identities in the same window.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ObservedApi, localRows } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { identities, restoreIdentityA, switchIdentity, type Identity } from './helpers/w4-identity-switch';

const title = '[AI GAP:run-quality-report-card] each signed-in identity\'s Report Card scores only its own runs across an in-app account switch @tier:no-model';
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
type WritableDb = { prepare(sql: string): { run(...args: unknown[]): { changes: number }; all(...args: unknown[]): unknown[] };
  transaction<T>(fn: () => T): () => T; close(): void };
type Seed = { id: string; name: string; owner: number; status: 'closed' | 'error' };
type Agent = { agentKind: string; totalRuns: number; completedRuns: number; escalatedRuns: number };

const openDb = (dbPath: string) => new (requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb)(dbPath, { fileMustExist: true });
const surface = aiSurfaces.find(candidate => candidate.slug === 'report-card')!;

function insert(dbPath: string, rows: Seed[], agentKind: string, cwd: string) {
  const db = openDb(dbPath), now = new Date().toISOString();
  try {
    db.transaction(() => {
      for (const row of rows) db.prepare(`INSERT INTO agent_sessions
        (id,agent_kind,status,status_message,cwd,name,owner_user_id,is_system,category,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, agentKind, row.status, row.status === 'error' ? `[smoke] w4 escalated ${row.id}` : null,
        cwd, row.name, row.owner, 0, 'chat', now, now, now);
    })();
  } finally { db.close(); }
}

/** The Report Card the signed-in window loads, read from both the UI's own response and its rendered row. */
async function reportFor(page: Page, identity: Identity, agentKind: string, runs: number, completed: number) {
  const response = await openAiSurface(page, surface);
  expect(response.request().headers().authorization === `Bearer ${identity.token}`, `the Report Card must load as identity ${identity.name}`).toBe(true);
  const row = (await readAiCollection(response, surface) as Agent[]).find(agent => agent.agentKind === agentKind);
  expect(row, `${identity.name}'s Report Card row`).toMatchObject({ agentKind, totalRuns: runs, completedRuns: completed, escalatedRuns: runs - completed });
  expect((await ObservedApi.from(response).json<{ agents: Agent[] }>('/agents/run-quality?windowDays=30')).agents.find(agent => agent.agentKind === agentKind))
    .toMatchObject({ totalRuns: runs, completedRuns: completed });
  const rendered = page.getByTestId(`report-agent-${agentKind}`);
  await expect(rendered).toContainText(`${runs} runs`);
  await expect(rendered).toContainText(`${completed} completed`);
}

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page, packaged }) => {
  // Bug caught: the Report Card aggregates every owner's runs on the desktop (the historical leak counted foreign
  // rows: 10 runs here), or keeps the previous identity's cached rollup after an account switch.
  test.setTimeout(420_000);
  const { A, B, manifest } = identities();
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const agentKind = `smoke-w4-report-${nonce}`;
  const seeds = (owner: number, status: Seed['status'], label: string) => Array.from({ length: 5 }, (_, index): Seed =>
    ({ id: randomUUID(), name: `[smoke] w4 report ${label} ${nonce} ${index + 1}`, owner, status }));
  const rowsA = seeds(A.userId, 'closed', 'A');
  const rowsB = seeds(B.userId, 'error', 'B');
  const inserted: Seed[] = [];
  const errors: unknown[] = [];
  try {
    insert(manifest.dbPath, rowsA, agentKind, manifest.fixtureRoot);
    inserted.push(...rowsA);
    await reportFor(page, A, agentKind, 5, 5);

    let live = await switchIdentity(packaged, 'B');
    insert(manifest.dbPath, rowsB, agentKind, manifest.fixtureRoot); // B's user row exists once B has signed in
    inserted.push(...rowsB);
    await reportFor(live, B, agentKind, 5, 0);

    live = await switchIdentity(packaged, 'A');
    await reportFor(live, A, agentKind, 5, 5);
  } finally {
    try { await restoreIdentityA(packaged); } catch (error) { errors.push(error); }
    try {
      const db = openDb(manifest.dbPath);
      try {
        db.transaction(() => {
          for (const row of inserted) expect(db.prepare(`DELETE FROM agent_sessions WHERE id=? AND name=? AND agent_kind=? AND owner_user_id=? AND status=? AND is_system=0`)
            .run(row.id, row.name, agentKind, row.owner, row.status).changes, `cleanup must remove only ${row.id}`).toBe(1);
        })();
      } finally { db.close(); }
      expect(localRows('SELECT id FROM agent_sessions WHERE agent_kind=?', agentKind)).toEqual([]);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'identity Report Card cleanup failed');
  }
});
