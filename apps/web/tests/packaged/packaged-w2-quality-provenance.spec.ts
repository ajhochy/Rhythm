import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, localRows, responseFor } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { manifestPathOrNull, privateActor, shortNonce, withFixtureDb } from './helpers/w2-schedules-fixture';

type Agent = { agentKind: string; agentLabel: string; totalRuns: number; completedRuns: number; escalatedRuns: number;
  inProgressRuns: number; unmeasuredRuns: number; notEnoughData: boolean; completionRate: number | null;
  escalationRate: number | null; totalTokens: number; wastedTokens: number; wastePercentOfSpend: number | null;
  totalUserCorrections: number; avgCorrectionsPerRun: number | null; repeatedMistakes: Array<{ message: string; count: number }> };
type Seed = { key: string; status: string; ageDays: number; statusMessage?: string;
  messages: Array<{ role: 'input' | 'output'; tokens?: Record<string, unknown> }> };

const title = '[AI GAP:run-quality-report-card] Report Card rates trace to each seeded raw run; unmeasured, in-progress and thin history never become percentages @tier:no-model';
const DAY = 86_400_000;

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bugs caught: an unrecognised status folded into "completed"; in-progress runs counted in the
  // completion rate; tokens of errored or looped runs not attributed as waste; corrections counted
  // from the first ask; near-duplicate errors not grouped; a window boundary that keeps old runs;
  // and a thin-history agent rendered as 0%/100% instead of "Not scored yet".
  const { manifest } = await privateActor();
  const nonce = shortNonce();
  const scored = `smoke-quality-scored-${nonce}`;
  const thin = `smoke-quality-thin-${nonce}`;
  const firstMistake = `[smoke] n${nonce} tool timeout in session 1a2b-3c4d`;
  const secondMistake = `[smoke] n${nonce} Tool timeout in session 9f8e-7d6c.`;
  // Either original wording may label the group (rows are unordered); both normalize to one mistake.
  const mistakeLabel = expect.stringMatching(new RegExp(`^\\[smoke\\] n${nonce} [Tt]ool timeout in session (1a2b-3c4d|9f8e-7d6c\\.)$`));
  // Known raw evidence per run; expected rollups below are derived by hand from these rows only.
  const plan: Record<string, Seed[]> = {
    [scored]: [
      { key: 'a1', status: 'closed', ageDays: 1, messages: [{ role: 'input' }, { role: 'output', tokens: { input: 100, output: 50 } }] },
      { key: 'a2', status: 'closed', ageDays: 1, messages: [{ role: 'input' }, { role: 'input' },
        { role: 'output', tokens: { input: 200, output: 100, cache: { read: 10, write: 5 } } }] },
      { key: 'a3', status: 'idle', ageDays: 2, messages: [] },
      { key: 'a4', status: 'error', ageDays: 2, statusMessage: firstMistake,
        messages: [{ role: 'input' }, { role: 'output', tokens: { input: 300, output: 100 } }] },
      { key: 'a5', status: 'error', ageDays: 3, statusMessage: secondMistake, messages: [{ role: 'input' }] },
      { key: 'a6', status: 'working', ageDays: 0, messages: [{ role: 'input' }, { role: 'input' }, { role: 'input' },
        { role: 'output', tokens: { output: 50 } }] },
      { key: 'a7', status: 'paused', ageDays: 0, messages: [{ role: 'input' }] },
      { key: 'a8', status: 'closed', ageDays: 40, messages: [{ role: 'input' }, { role: 'output', tokens: { input: 1000 } }] },
    ],
    [thin]: [
      { key: 'b1', status: 'closed', ageDays: 1, messages: [{ role: 'input' }, { role: 'output', tokens: { input: 10 } }] },
      { key: 'b2', status: 'error', ageDays: 1, statusMessage: `[smoke] n${nonce} thin failure`, messages: [{ role: 'input' }] },
      { key: 'b3', status: 'paused', ageDays: 1, messages: [] },
      { key: 'b4', status: 'working', ageDays: 0, messages: [{ role: 'input' }] },
    ],
  };
  const ids = new Map<string, string>();
  const nameOf = (key: string) => `[smoke] quality ${nonce} ${key}`;
  let seeded = false;
  try {
    const now = Date.now();
    withFixtureDb(manifest, db => db.transaction(() => {
      for (const [kind, rows] of Object.entries(plan)) for (const row of rows) {
        const id = randomUUID();
        ids.set(row.key, id);
        const created = new Date(now - row.ageDays * DAY - 60_000).toISOString();
        db.prepare(`INSERT INTO agent_sessions (id,agent_kind,status,status_message,cwd,name,owner_user_id,is_system,category,
          last_activity_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,0,'chat',?,?,?)`)
          .run(id, kind, row.status, row.statusMessage ?? null, manifest.fixtureRoot, nameOf(row.key), manifest.ownerUserId,
            new Date(now).toISOString(), created, created);
        row.messages.forEach((message, index) => {
          const text = `[smoke] quality ${nonce} ${row.key} ${message.role} ${index}`;
          db.prepare(`INSERT INTO agent_session_messages (session_id,role,raw_text,stripped_text,tokens_json,created_at)
            VALUES (?,?,?,?,?,?)`).run(id, message.role, text, text, message.tokens ? JSON.stringify(message.tokens) : null,
            new Date(Date.parse(created) + (index + 1) * 1_000).toISOString());
        });
      }
    })());
    seeded = true;
    expect(localRows(`SELECT count(*) AS n FROM agent_sessions WHERE agent_kind IN (?,?)`, scored, thin)).toEqual([{ n: 12 }]);

    const surface = aiSurfaces.find(item => item.slug === 'report-card')!;
    const response = await openAiSurface(page, surface);
    expect(new URL(response.url()).searchParams.get('windowDays')).toBe('30');
    const rows = await readAiCollection(response, surface) as Agent[];
    // 30-day window: a8 (40 days old) is outside. Measurable = 3 completed + 2 escalated = 5.
    const expected30 = {
      agentKind: scored, agentLabel: scored, totalRuns: 7, completedRuns: 3, escalatedRuns: 2, inProgressRuns: 1,
      unmeasuredRuns: 1, notEnoughData: false, completionRate: 3 / 5, escalationRate: 2 / 5,
      totalTokens: 150 + 315 + 400 + 50, wastedTokens: 400 + 50, wastePercentOfSpend: 450 / 915,
      totalUserCorrections: 1 + 2, avgCorrectionsPerRun: 3 / 7, repeatedMistakes: [{ message: mistakeLabel, count: 2 }],
    };
    expect(rows.find(row => row.agentKind === scored)).toEqual(expected30);
    expect(rows.find(row => row.agentKind === thin)).toEqual({
      agentKind: thin, agentLabel: thin, totalRuns: 4, completedRuns: 1, escalatedRuns: 1, inProgressRuns: 1,
      unmeasuredRuns: 1, notEnoughData: true, completionRate: null, escalationRate: null, totalTokens: 10,
      wastedTokens: 0, wastePercentOfSpend: 0, totalUserCorrections: 0, avgCorrectionsPerRun: null, repeatedMistakes: [],
    });

    const inspector = page.getByTestId('list-inspector-detail');
    await page.getByTestId(`report-agent-${scored}`).click();
    await expect(page.getByTestId(`report-agent-${scored}`)).toContainText('60%');
    await expect(inspector).toContainText('Finished the job 60% of the time.');
    await expect(inspector).toContainText('49%');
    await expect(inspector).toContainText('1 unmeasured · 1 in progress · 3 completed · 2 escalated · 915 tokens (450 wasted) · 3 corrections');
    await expect(inspector.getByText('Keeps making the same mistake')).toBeVisible();
    await expect(inspector).toContainText(/\[smoke\] n[0-9a-f]+ [Tt]ool timeout in session (1a2b-3c4d|9f8e-7d6c\.) · 2×/);
    await page.getByTestId(`report-agent-${thin}`).click();
    await expect(page.getByTestId(`report-agent-${thin}`)).toContainText('Not scored yet');
    await expect(inspector).toContainText('Not enough data to score this agent yet.');
    await expect(inspector).toContainText('1 unmeasured · 1 in progress · 1 completed · 1 escalated · 10 tokens (0 wasted) · 0 corrections');
    // Regression caught: thin history must never surface a fabricated percentage anywhere in the card.
    expect(await inspector.innerText(), 'no percentage for a thin-history agent').not.toMatch(/\d+%/);

    // Window boundary: 90 days admits a8 and recomputes every rate from the wider raw set.
    const wider = responseFor(page, 'GET', '/agents/run-quality');
    await page.getByTestId('report-window').selectOption('90');
    const widerResponse = await wider;
    expect(new URL(widerResponse.url()).searchParams.get('windowDays')).toBe('90');
    const widerRows = (await widerResponse.json() as { windowDays: number; agents: Agent[] });
    expect(widerRows.windowDays).toBe(90);
    expect(widerRows.agents.find(row => row.agentKind === scored)).toEqual({
      ...expected30, totalRuns: 8, completedRuns: 4, completionRate: 4 / 6, escalationRate: 2 / 6,
      totalTokens: 1915, wastePercentOfSpend: 450 / 1915, avgCorrectionsPerRun: 3 / 8,
    });
    await page.getByTestId(`report-agent-${scored}`).click();
    await expect(inspector).toContainText('8 runs');
    await expect(inspector).toContainText('Finished the job 67% of the time.');
  } finally {
    if (seeded) {
      const all = [...ids.entries()];
      withFixtureDb(manifest, db => db.transaction(() => {
        for (const [key, id] of all) {
          const row = db.prepare('SELECT name,owner_user_id FROM agent_sessions WHERE id=?').get(id);
          expect(row, `seeded run ${key}`).toEqual({ name: nameOf(key), owner_user_id: manifest.ownerUserId });
          db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(id);
          expect(db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=?').run(id, nameOf(key)).changes).toBe(1);
        }
      })());
      expect(localRows(`SELECT id FROM agent_sessions WHERE agent_kind IN (?,?)`, scored, thin)).toEqual([]);
      expect(localRows(`SELECT id FROM agent_session_messages WHERE raw_text LIKE ?`, `[smoke] quality ${nonce} %`)).toEqual([]);
    }
  }
});
