import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ObservedApi, expectedRevision, responseFor, assertResponse } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { createDeterministicOrgEvaluationFixture } from './helpers/org-evaluation-deterministic-fixture';
import { captureFixtureCustody, withFixtureDatabase } from './helpers/org-reviewer-signed-read-boundary.mjs';
import { CANONICAL_REVIEW_TOKEN_CAP, assertCanonicalSeedReviewOutcome, canonicalSeedPermissionDenied } from './helpers/org-reviewer-canonical-seed-proof.mjs';

const title = '[AI Org Reviewer canonical] the seeded ownerless scan evaluates a broken target and ignores a distinct already-fixed target @tier:paid-model';
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const hash = (value: unknown) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
type Row = Record<string, any>;
type Db = { prepare(sql: string): { all(...args: unknown[]): Row[]; run(...args: unknown[]): { changes: number } };
  transaction<T>(fn: () => T): () => T; close(): void };
type Settings = { tokenLimit: number; candidateCount: 2 | 3; lookbackDays: 7 | 14 };
const scheduleColumns = `id,name,description,schedule_type,scheduled_time,scheduled_day,cron_expression,run_at,timezone,
  prompt,agent_kind,agent_config_id,model_provider,model_id,allowed_mcps_json,allowed_skills_json,enabled,created_by_user_id`;

type CatalogRow = { provider: string; modelId: string; authorized: boolean };
const canonicalModelAuthorized = (rows: CatalogRow[]) => rows.some(row =>
  row.provider === 'anthropic' && row.modelId === 'claude-sonnet-4-5' && row.authorized);

const canonicalTest = test.extend<{}, { authorizedModelReady: void }>({
  authorizedModelReady: [async ({ engineColdStart }, use) => {
    void engineColdStart;
    if (!manifestPath || process.env.RHYTHM_QUALIFICATION_ORG_SEED_FIXED !== '1' ||
        process.env.RHYTHM_FEATURE_MODEL !== '1') throw new Error('Canonical loan fixture required');
    const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
    const api = new ObservedApi(API, {
      authorization: `Bearer ${readFileSync(manifest.syntheticActor.tokenPath, 'utf8')}`,
    });
    // Engine/bridge health precedes the first bounded provider catalogue read.
    // This preflight only reads fixture authorization before the case audits and
    // triggers work. It neither changes the model nor spends the evaluation.
    await expect.poll(async () => canonicalModelAuthorized(await api.json<CatalogRow[]>('/agents/models/catalog/full')),
      { timeout: 15_000, intervals: [250, 500, 1_000], message: 'The exact loaned Sonnet model must be authorized before the case starts' })
      .toBe(true);
    await use();
  }, { scope: 'worker', auto: true, timeout: 30_000 }],
});

// Regression caught: canonical NULL-owner admission must scan both current targets,
// improve only the still-broken one, and leave an already-fixed target unchanged.
canonicalTest.use({ trace: 'off', video: 'off' });
if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1' || process.env.RHYTHM_QUALIFICATION_ORG_SEED_FIXED !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: dedicated canonical-seed diagnostic and one approved100k/10-minute loan required'); });
} else canonicalTest(title, async function runCanonicalSeedFixedReview({ page }, testInfo) {
  test.setTimeout(550_000);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const custody = captureFixtureCustody(manifest);
  const loan = manifest.syntheticActor.modelLoan as { issuedAt: number; stopAt: number; expires: number } | undefined;
  expect(loan && loan.issuedAt <= Date.now() && loan.stopAt - Date.now() >= 420_000 &&
    loan.stopAt - loan.issuedAt <= 600_000 && loan.stopAt <= loan.expires - 1_200_000).toBe(true);
  const token = readFileSync(manifest.syntheticActor.tokenPath, 'utf8');
  const api = new ObservedApi(API, { authorization: `Bearer ${token}` });
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  const Database = requireApi('better-sqlite3') as new (file: string) => Db;
  const database = <T,>(operation: (db: Db) => T): T => withFixtureDatabase(custody, (file: string) => new Database(file), operation);
  const rows = (sql: string, ...args: unknown[]): Row[] => database(db => db.prepare(sql).all(...args));
  // Pairing owns lazy schema initialization. Absence and an empty table both
  // prove that no paired device can narrow this ownerless canonical scan.
  const assertNoPairedDevices = () => {
    const tables = rows("SELECT name FROM sqlite_master WHERE type='table' AND name='mobile_devices'");
    expect(tables.length).toBeLessThanOrEqual(1);
    if (tables.length) expect(rows('SELECT id FROM mobile_devices')).toEqual([]);
  };
  const logs = join(manifest.fixtureRoot, 'logs'), logsInfo = lstatSync(logs);
  expect(logsInfo.isDirectory() && !logsInfo.isSymbolicLink() && realpathSync(logs) === logs &&
    logsInfo.uid === process.getuid?.() && (logsInfo.mode & 0o777) === 0o700).toBe(true);
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const targets = [false, true].map((fixed, index) => {
    const id = `smoke-canonical-${nonce}-${index}`;
    return { id, label: `[smoke] canonical ${nonce} ${fixed ? 'fixed' : 'broken'}`, fixed,
      fixture: createDeterministicOrgEvaluationFixture(`${nonce}-${index}`), revision: 0, currentPrompt: '',
      sessionIds: [`${id}-a`, `${id}-b`] };
  });
  const sessionIds = targets.flatMap(row => row.sessionIds);
  const seedRows = rows(`SELECT ${scheduleColumns} FROM agent_scheduled_tasks WHERE agent_config_id='org-reviewer'`);
  expect(seedRows).toHaveLength(1); const seed = seedRows[0];
  expect(seed).toMatchObject({ name: 'Org Reviewer', created_by_user_id: null, enabled: 1, agent_kind: 'opencode',
    schedule_type: 'weekly', scheduled_day: 1, scheduled_time: '08:30', timezone: 'America/Los_Angeles' });
  expect(rows("SELECT key FROM schema_meta WHERE key='seeded_task:Org Reviewer:v1'")).toHaveLength(1);
  assertNoPairedDevices();
  expect(rows('SELECT id FROM agent_sessions')).toEqual([]);
  expect(rows('SELECT id FROM org_evaluation_jobs')).toEqual([]);
  expect(rows('SELECT id FROM agent_org_proposals')).toEqual([]);
  expect(rows('SELECT id FROM org_proposal_revision_requests')).toEqual([]);
  expect(rows('SELECT id FROM agent_scheduled_task_runs WHERE task_id=?', seed.id)).toEqual([]);
  // Keep the manual canonical trigger as the only possible scheduled admission
  // inside this loan. A near-due seed is a prerequisite refusal, never rewritten.
  const enabledSchedules = rows('SELECT id,next_run_at FROM agent_scheduled_tasks WHERE enabled=1');
  expect(enabledSchedules.find(row => row.id === seed.id)?.next_run_at).toBeTruthy();
  for (const row of enabledSchedules) if (row.next_run_at !== null)
    expect(Date.parse(row.next_run_at), 'scheduled work must not become due during this one-cycle loan').toBeGreaterThan(loan!.stopAt);
  const modelCatalog = await api.json<CatalogRow[]>('/agents/models/catalog/full');
  expect(canonicalModelAuthorized(modelCatalog)).toBe(true);
  const originalSettings = await api.json<Settings>('/agent-org-proposals/evaluations/settings');
  const settings: Settings = { tokenLimit: CANONICAL_REVIEW_TOKEN_CAP, candidateCount: 2, lookbackDays: 7 };
  const marker = { schemaVersion: 1, case: 'canonical-seed-fixed-v1', sourceRevision: expectedRevision, fixtureRoot: manifest.fixtureRoot,
    rootIdentity: custody.root, databaseIdentity: custody.database, manifestSha256: hash(readFileSync(manifestPath, 'utf8')),
    seedId: seed.id, targetIds: targets.map(row => row.id), sourceIds: sessionIds, issuedAt: loan!.issuedAt, stopAt: loan!.stopAt };
  writeFileSync(join(logs, 'org-seed-fixed-pending.json'), JSON.stringify(marker) + '\n', { mode: 0o600, flag: 'wx' });
  const configSnapshot = () => ({
    profiles: hash(rows('SELECT * FROM agent_configs ORDER BY id')),
    skills: hash(rows(`SELECT id,title,when_to_use,description,steps_json,tags_json,body,confidence,status,source,version,
      applied_for_name,base_version,origin_location,is_external FROM agent_skills ORDER BY id`)),
    schedules: hash(rows(`SELECT ${scheduleColumns} FROM agent_scheduled_tasks ORDER BY id`)),
    recipes: hash(rows('SELECT * FROM agent_cookbook ORDER BY id')),
    projections: hash(rows('SELECT profile_id,projection_state,file_projected_revision FROM agent_profile_projections ORDER BY profile_id')),
  });
  const sourceRows = () => rows(`SELECT id,session_id,sdk_message_id,role,raw_text,stripped_text,created_at
    FROM agent_session_messages WHERE session_id IN (?,?,?,?) ORDER BY session_id,id`, ...sessionIds);
  let primary: unknown, settingsTouched = false, triggered = false, verified = false, proof: Row | undefined;
  const cleanupErrors: unknown[] = [], evidence: Row = { ...marker, status: 'pending', modelCallsAuthorizedByThisFile: false };
  try {
    for (const target of targets) {
      const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: target.id, label: target.label, icon: 'science', modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5',
          systemPrompt: target.fixture.originalPrompt, allowedMcpsJson: '{}', allowedSkillsJson: '[]',
          corePermissionsJson: target.fixture.corePermissionsJson, allowedDelegatesJson: '[]', isAgent: true,
          isManager: false, enabled: true }) });
      expect(created.status).toBe(201); const profile = await created.json() as Row;
      expect(profile.id).toBe(target.id); target.revision = profile.revision; target.currentPrompt = profile.systemPrompt;
    }
    // Controlled historical failures, explicitly not claimed as paid source executions.
    database(db => db.transaction(() => {
      const now = new Date().toISOString();
      for (const target of targets) for (const id of target.sessionIds) {
        expect(db.prepare(`INSERT INTO agent_sessions(id,agent_kind,profile_id,status,cwd,name,owner_user_id,category,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,NULL,'chat',?,?,?)`).run(id, target.id, target.id, 'error', manifest.fixtureRoot,
          `[smoke] canonical history ${id}`, now, now, now).changes).toBe(1);
        for (const [role, text] of [['input', target.fixture.taskPrompt], ['output', target.fixture.wrong]])
          expect(db.prepare(`INSERT INTO agent_session_messages(session_id,role,raw_text,stripped_text,created_at)
            VALUES (?,?,?,?,?)`).run(id, role, text, text, now).changes).toBe(1);
      }
    })());
    const fixed = targets[1], oldFixedRevision = fixed.revision;
    const repaired = await api.fetch(`/agent-configs/${fixed.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: oldFixedRevision, systemPrompt: fixed.fixture.repairedPrompt }) });
    expect(repaired.status).toBe(200); const repairedProfile = await repaired.json() as Row;
    expect(repairedProfile.revision).toBeGreaterThan(oldFixedRevision); expect(repairedProfile.systemPrompt).toBe(fixed.fixture.repairedPrompt);
    fixed.revision = repairedProfile.revision; fixed.currentPrompt = repairedProfile.systemPrompt;
    for (const target of targets) expect(rows(`SELECT projection_state,file_projected_revision FROM agent_profile_projections WHERE profile_id=?`, target.id))
      .toEqual([{ projection_state: 'projected', file_projected_revision: target.revision }]);
    const sources = sourceRows(), sourceHashBefore = hash(sources), configBefore = configSnapshot();
    expect(sources).toHaveLength(8); assertNoPairedDevices();
    expect(rows('SELECT id,owner_user_id FROM agent_sessions')).toHaveLength(4);
    settingsTouched = true;
    const changed = await api.fetch('/agent-org-proposals/evaluations/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
    expect(changed.status).toBe(200); expect(await changed.json()).toEqual(settings);
    expect(await api.json<Settings>('/agent-org-proposals/evaluations/settings')).toEqual(settings);
    await page.goto('rhythm://app/index.html#/tools/tasks');
    const task = page.getByTestId(`schedule-${seed.id}`); await expect(task).toBeVisible(); await task.click();
    const queued = responseFor(page, 'POST', `/agent-schedules/${seed.id}/trigger-now`);
    triggered = true; // A lost UI acknowledgement still owns the one possible admitted run.
    await page.getByTestId('schedule-trigger').click(); await assertResponse(await queued, 'POST', `/agent-schedules/${seed.id}/trigger-now`, 200);
    const deadline = Math.min(Date.now() + 480_000, loan!.stopAt - 30_000);
    let jobs: Row[] = [], cycle: Row | undefined, runs: Row[] = [], root: Row | undefined;
    while (Date.now() < deadline) {
      jobs = (await api.json<{ jobs: Row[] }>('/agent-org-proposals/evaluations')).jobs;
      expect(jobs.filter(row => row.budgetRootId === null).length).toBeLessThanOrEqual(1);
      cycle = jobs.find(row => row.budgetRootId === null);
      runs = await api.json<Row[]>(`/agent-schedules/${seed.id}/runs?limit=10`);
      expect(runs.length).toBeLessThanOrEqual(1);
      root = runs[0]?.rootSessionId ? rows('SELECT * FROM agent_sessions WHERE id=?', runs[0].rootSessionId)[0] : undefined;
      if (cycle && ['qualified', 'inconclusive', 'failed'].includes(cycle.status) && runs.length === 1 && root && ['closed', 'error'].includes(root.status)) break;
      if (!cycle && runs.length === 1 && ['error', 'cancelled'].includes(runs[0].status)) throw new Error('Canonical seeded schedule failed before creating its cycle');
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
    expect(cycle, 'exact canonical seed must create one whole-run cycle').toBeDefined();
    const child = jobs.find(row => row.budgetRootId === cycle!.id && row.targetRef === `agent_config:${targets[0].id}`);
    expect(child, 'the still-broken positive control must create one evaluation').toBeDefined();
    const cycleDetail = await api.json<Row>(`/agent-org-proposals/evaluations/${cycle!.id}`);
    const detail = await api.json<Row>(`/agent-org-proposals/evaluations/${child!.id}`);
    const rawJobs = rows('SELECT id FROM org_evaluation_jobs'); expect(rawJobs.map(row => row.id).sort()).toEqual(jobs.map(row => row.id).sort());
    proof = assertCanonicalSeedReviewOutcome({ cycle: cycleDetail.job, detail, jobs, sources, targets, scheduleBefore: seed,
      scheduleAfter: rows(`SELECT ${scheduleColumns} FROM agent_scheduled_tasks WHERE id=?`, seed.id)[0], runs, rootSession: root,
      proposals: rows('SELECT * FROM agent_org_proposals'), reservations: rows('SELECT job_id,stage,status,actual_tokens FROM org_evaluation_token_reservations'),
      configBefore, configAfter: configSnapshot(), sourceHashBefore, sourceHashAfter: hash(sourceRows()),
      allCandidateJobIds: rows('SELECT job_id FROM org_evaluation_candidates').map(row => row.job_id),
      allResultJobIds: rows('SELECT job_id FROM org_evaluation_results').map(row => row.job_id) });
    assertNoPairedDevices();
    evidence.proof = proof; evidence.status = 'qualified-canonical-fixed-control'; verified = true;
  } catch (error) { primary = error; evidence.status = 'failed-retained'; evidence.failureSha256 = hash(String(error)); }
  finally {
    // Keep all histories/jobs/proposals for parent capture. The reviewed loan
    // runner alone owns whole-fixture scrub after app close+drain+lifecycle proof.
    try {
      if (verified && !primary && settingsTouched) {
        const restored = await api.fetch('/agent-org-proposals/evaluations/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(originalSettings) });
        expect(restored.status).toBe(200); expect(await api.json<Settings>('/agent-org-proposals/evaluations/settings')).toEqual(originalSettings);
        evidence.settingsRestored = true;
      } else if (triggered) {
        const current = rows(`SELECT ${scheduleColumns} FROM agent_scheduled_tasks WHERE id=?`, seed.id)[0];
        expect(current).toEqual(seed);
        const disabled = await api.fetch(`/agent-schedules/${seed.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
        expect(disabled.status).toBe(200); expect((await disabled.json()).enabled).toBe(false);
        evidence.furtherSchedulingDisabled = true; // Does not claim to cancel an already running evaluation.
      }
    } catch (error) { cleanupErrors.push(error); }
    try {
      await testInfo.attach('canonical-seed-fixed-structural.json', { body: Buffer.from(JSON.stringify({ ...evidence,
        cleanupErrors: cleanupErrors.map(error => hash(String(error))),
        permissionDenied: canonicalSeedPermissionDenied({ errors: [primary, ...cleanupErrors] }),
        fixtureRowsRetainedForParentCapture: true }, null, 2)), contentType: 'application/json' });
    } catch (error) { cleanupErrors.push(error); }
    if (verified && !primary && cleanupErrors.length === 0) {
      try {
        database(() => undefined);
        const current = lstatSync(logs);
        expect(current.dev === logsInfo.dev && current.ino === logsInfo.ino && current.uid === logsInfo.uid &&
          current.isDirectory() && !current.isSymbolicLink() && realpathSync(logs) === logs).toBe(true);
        writeFileSync(join(logs, 'org-seed-fixed-complete.json'), JSON.stringify({ ...marker, status: 'complete',
          proof, settingsRestored: true, requiredEvidenceAttached: true }) + '\n', { mode: 0o600, flag: 'wx' });
      } catch (error) { cleanupErrors.push(error); }
    }
  }
  if (primary || cleanupErrors.length) {
    const errors = [primary, ...cleanupErrors].filter(Boolean);
    throw new AggregateError(errors, canonicalSeedPermissionDenied({ errors })
      ? 'Permission denied: STOP; canonical seed fixture retained'
      : 'Canonical seed diagnostic failed; retain the complete fixture');
  }
});
