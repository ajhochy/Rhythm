import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test as unverified } from '@playwright/test';
import { API, expect, expectedRevision, localRows, ObservedApi, test } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type DbRow = Record<string, unknown>;
type WritableDb = {
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number };
    get(...args: unknown[]): DbRow | undefined;
    all(...args: unknown[]): DbRow[];
  };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
type SeededSession = {
  id: string;
  name: string;
  ownerUserId: number | null;
  status: 'closed' | 'error';
};
type RunQualityAgent = {
  agentKind: string;
  agentLabel: string;
  totalRuns: number;
  completedRuns: number;
  escalatedRuns: number;
  inProgressRuns: number;
  unmeasuredRuns: number;
  notEnoughData: boolean;
  completionRate: number | null;
  escalationRate: number | null;
  totalTokens: number;
  wastedTokens: number;
  wastePercentOfSpend: number | null;
  totalUserCorrections: number;
  avgCorrectionsPerRun: number | null;
  repeatedMistakes: Array<{ message: string; count: number }>;
};
type RunQualityRollup = { windowDays: number; agents: RunQualityAgent[] };

const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI quality] signed-in Report Card excludes foreign and ownerless stored runs @tier:no-model';

function openFixtureDb(dbPath: string): WritableDb {
  const Database = requireApi('better-sqlite3') as new (
    path: string,
    options: { fileMustExist: true },
  ) => WritableDb;
  return new Database(dbPath, { fileMustExist: true });
}

function sortedSeedRows(rows: SeededSession[], agentKind: string) {
  return rows.map(({ id, name, ownerUserId, status }) => ({
    id,
    name,
    agent_kind: agentKind,
    owner_user_id: ownerUserId,
    status,
  })).sort((left, right) => left.id.localeCompare(right.id));
}

// No manifest means no disposable actor; fail before the packaged worker can open a real profile.
if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Catches the desktop bearer path returning foreign or ownerless Report Card evidence.
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const actor = manifest.syntheticActor;
  expect(actor, 'UNVERIFIED: Report Card owner isolation requires a synthetic actor').toBeDefined();
  if (!actor) throw new Error('UNVERIFIED: Report Card owner isolation requires a synthetic actor');
  expect(realpathSync(manifest.dbPath)).toBe(manifest.dbPath);

  const surface = aiSurfaces.find((candidate) => candidate.slug === 'report-card')!;
  const initial = await openAiSurface(page, surface);
  const api = ObservedApi.from(initial);
  expect(new URL(initial.url()).origin).toBe(API);
  expect(initial.request().headers().authorization).toMatch(/^Bearer .+/);
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me')).toMatchObject({
    user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email },
  });

  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const agentKind = `smoke-report-owner-${nonce}`;
  // A nonce-derived negative key avoids advancing the fixture's AUTOINCREMENT sequence.
  const foreignUserId = -1 - Number.parseInt(nonce.slice(0, 8), 16);
  const foreignUser = {
    id: foreignUserId,
    name: `[smoke] report foreign ${nonce}`,
    email: `report-foreign-${nonce}@example.invalid`,
  };
  const now = new Date().toISOString();
  const seeded = [
    ...Array.from({ length: 5 }, (_, index): SeededSession => ({
      id: randomUUID(),
      name: `[smoke] report owner ${nonce} ${index + 1}`,
      ownerUserId: manifest.ownerUserId,
      status: 'closed',
    })),
    ...Array.from({ length: 5 }, (_, index): SeededSession => ({
      id: randomUUID(),
      name: `[smoke] report foreign ${nonce} ${index + 1}`,
      ownerUserId: foreignUserId,
      status: 'error',
    })),
    {
      id: randomUUID(),
      name: `[smoke] report ownerless ${nonce}`,
      ownerUserId: null,
      status: 'error',
    } as SeededSession,
  ];
  const seededIds = seeded.map((row) => row.id);
  let fixtureSeeded = false;

  try {
    const db = openFixtureDb(manifest.dbPath);
    try {
      expect(db.prepare('SELECT id FROM users WHERE id=?').get(foreignUserId)).toBeUndefined();
      db.transaction(() => {
        db.prepare('INSERT INTO users (id,name,email) VALUES (?,?,?)')
          .run(foreignUser.id, foreignUser.name, foreignUser.email);
        for (const row of seeded) {
          db.prepare(`INSERT INTO agent_sessions
            (id,agent_kind,status,status_message,cwd,name,owner_user_id,is_system,category,last_activity_at,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            row.id,
            agentKind,
            row.status,
            row.status === 'error' ? `[smoke] foreign-only error ${nonce}` : null,
            manifest.fixtureRoot,
            row.name,
            row.ownerUserId,
            0,
            'chat',
            now,
            now,
            now,
          );
        }
      })();
      fixtureSeeded = true;
    } finally {
      db.close();
    }

    expect(localRows(`SELECT id,name,agent_kind,owner_user_id,status FROM agent_sessions
      WHERE id IN (${seededIds.map(() => '?').join(',')}) ORDER BY id`, ...seededIds))
      .toEqual(sortedSeedRows(seeded, agentKind));

    const response = await openAiSurface(page, surface);
    const rows = await readAiCollection(response, surface) as RunQualityAgent[];
    const rendered = rows.find((row) => row.agentKind === agentKind);
    // Five signed-in-owner completions are the only visible rows; the historical leak was 11 / 6 escalated.
    expect(rendered?.totalRuns, 'foreign and ownerless rows must be absent for the signed-in Report Card owner').toBe(5);
    expect(rendered).toMatchObject({
      agentKind,
      agentLabel: agentKind,
      totalRuns: 5,
      completedRuns: 5,
      escalatedRuns: 0,
      inProgressRuns: 0,
      unmeasuredRuns: 0,
      notEnoughData: false,
      completionRate: 1,
      escalationRate: 0,
      totalTokens: 0,
      wastedTokens: 0,
      wastePercentOfSpend: null,
      totalUserCorrections: 0,
      avgCorrectionsPerRun: 0,
      repeatedMistakes: [],
    });

    const canonical = await ObservedApi.from(response).json<RunQualityRollup>('/agents/run-quality?windowDays=30');
    expect(canonical.windowDays).toBe(30);
    expect(canonical.agents.find((row) => row.agentKind === agentKind)).toEqual(rendered);

    const reportRow = page.getByTestId(`report-agent-${agentKind}`);
    await expect(reportRow).toContainText(agentKind);
    await expect(reportRow).toContainText('5 runs');
    await expect(reportRow).toContainText('5 completed');
    await reportRow.click();
    const inspector = page.getByTestId('list-inspector-detail');
    await expect(inspector).toContainText('5 runs');
    await expect(inspector).toContainText('5 completed');
    await expect(inspector).toContainText('0 escalated');
  } finally {
    if (fixtureSeeded) {
      const db = openFixtureDb(manifest.dbPath);
      try {
        expect(db.prepare(`SELECT id,name,agent_kind,owner_user_id,status FROM agent_sessions
          WHERE id IN (${seededIds.map(() => '?').join(',')}) ORDER BY id`).all(...seededIds))
          .toEqual(sortedSeedRows(seeded, agentKind));
        db.transaction(() => {
          for (const row of seeded) {
            const removed = db.prepare(`DELETE FROM agent_sessions
              WHERE id=? AND name=? AND agent_kind=? AND status=? AND owner_user_id IS ? AND is_system=0`)
              .run(row.id, row.name, agentKind, row.status, row.ownerUserId);
            expect(removed.changes, `cleanup must remove only ${row.id}`).toBe(1);
          }
          expect(db.prepare('SELECT id,name,email FROM users WHERE id=?').get(foreignUser.id)).toEqual(foreignUser);
          const removedUser = db.prepare('DELETE FROM users WHERE id=? AND name=? AND email=?')
            .run(foreignUser.id, foreignUser.name, foreignUser.email);
          expect(removedUser.changes, 'cleanup must remove only the nonce foreign user').toBe(1);
        })();
      } finally {
        db.close();
      }
      expect(localRows(`SELECT id FROM agent_sessions WHERE id IN (${seededIds.map(() => '?').join(',')})`, ...seededIds)).toEqual([]);
      expect(localRows('SELECT id FROM users WHERE id=?', foreignUser.id)).toEqual([]);
      const cleaned = await api.json<RunQualityRollup>('/agents/run-quality?windowDays=30');
      expect(cleaned.agents.some((row) => row.agentKind === agentKind), 'nonce Report Card rows leaked after cleanup').toBe(false);
    }
  }
});
