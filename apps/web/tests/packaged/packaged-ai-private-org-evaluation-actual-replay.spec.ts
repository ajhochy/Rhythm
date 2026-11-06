import { observeOrgReviewOwner } from './helpers/org-human-review';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test as unverified } from '@playwright/test';
import { test as packagedTest, expect, API, ObservedApi, expectedRevision, responseFor, assertResponse } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { assertOwnedReviewerSchedule, terminalReviewerScheduleError,
  type ReviewerScheduleState, type ReviewerScheduleRun } from './org-evaluation-schedule-terminal';

type Row = Record<string, unknown>;
type Snapshot = { schemaVersion: 1; sourceKind: string; sourceReadOnly: boolean;
  sourceOwnerUserId: number; sourcePath: string; windowDays: number; capturedAt: string;
  excludedControlProfiles: string[]; omissions: string[];
  managedSkillDependencies: Array<{ name: string; state: 'present' | 'absent';
    sha256?: string; bytesBase64?: string }>;
  provenance: Array<{ sessionId: string; profileId: string; selectionRole: 'failure' | 'counterexample';
    sourceStatus: string; sourceCreatedAt: string; sourceMessageCount: number; sourceRowsSha256: string }>;
  tables: Record<'agent_configs' | 'agent_sessions' | 'agent_session_messages' |
    'agent_scheduled_tasks' | 'agent_skills' | 'agent_cookbook', Row[]> };
type Job = { id: string; budgetRootId: string | null; ownerUserId: number | null; status: string;
  targetRef: string; failureReason: string | null; finalCandidateId: string | null; qualifiedProposalId: string | null;
  inputJson: string };
type Candidate = { id: string; role: string; configHash: string; changeJson: string;
  parentCandidateIds: string[]; compositionParts: Array<{ sourceCandidateId: string; changePath: string;
    retained: boolean; evidenceResultIds: string[] }> };
type Detail = { job: Job; candidates: Candidate[];
  results: Array<{ candidateId: string; phase: string; taskKey: string; status: string; score: number | null; receiptJson: string }>;
  budget: { maxTokens: number; settledTokens: number; outstandingTokens: number; hasUnknownUsage: boolean } };
type Proposal = { id: string; status: string; targetRef: string;
  preReviewEvaluation: { evaluationId: string; status: string; finalCandidateHash: string } | null };
type Db = { pragma(sql: string): unknown; prepare(sql: string): {
  run(...args: unknown[]): unknown; get(...args: unknown[]): Row | undefined; all(...args: unknown[]): Row[] };
  transaction<T>(action: () => T): () => T; close(): void };
type ActualReplayCase = {
  name: 'morning-briefing' | 'read-only-email-triage';
  profileId: string;
  snapshotCapturedAt: string;
  poorOutcome: { sessionId: string; sourceRowsSha256: string; sourceCreatedAt: string };
  exactProfile: { revision: number; systemPromptSha256: string; modelProvider: string | null; modelId: string | null;
    allowedMcpsSha256: string; allowedSkillsSha256: string; corePermissionsSha256: string; allowedDelegatesSha256: string };
  managedSkillInventorySha256: string;
};

const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const hashValue = (value: unknown) => sha256(JSON.stringify(value ?? null));
const snapshotPath = process.env.RHYTHM_ORG_EVALUATION_REAL_SNAPSHOT_PATH;
const snapshotSha = process.env.RHYTHM_ORG_EVALUATION_REAL_SNAPSHOT_SHA256;
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI Org Reviewer] actual owner config positive replay requires a measured improvement @tier:paid-model';

// The run orchestrator chooses exactly one named case only after checking the
// captured owner-scoped evidence for a clear poor outcome and a safe held-out
// oracle. Keeping this immutable source constant unbound prevents either
// morning-briefing or read-only email-triage from being implied as qualified.
const ACTUAL_REPLAY_CASE: ActualReplayCase | null = null;

const seedFields = {
  label: 'label', icon: 'icon', enabled: 'enabled', isAgent: 'is_agent',
  isManager: 'is_manager', systemPrompt: 'system_prompt', allowedMcpsJson: 'allowed_mcps_json',
  allowedSkillsJson: 'allowed_skills_json', corePermissionsJson: 'core_permissions_json',
  allowedDelegatesJson: 'allowed_delegates_json', modelProvider: 'model_provider',
  modelId: 'model_id', ocAgent: 'oc_agent', sessionSelectable: 'session_selectable',
  schedulable: 'schedulable', reasoningEffort: 'reasoning_effort',
  autoApproveActions: 'auto_approve_actions',
} as const;

function selectedReplayCase(): ActualReplayCase {
  if (!ACTUAL_REPLAY_CASE) {
    throw new Error('UNRUN: select exactly one evidence-checked morning-briefing or read-only-email-triage replay case before spending a model loan');
  }
  return ACTUAL_REPLAY_CASE;
}

function skillSlug(name: string): string {
  if (!name || name === '.' || name === '..' || name.includes('..') || /[\\/]/.test(name))
    throw new Error('Managed skill snapshot name is unsafe');
  return name.trim().replace(/[^a-zA-Z0-9_-]+/g, '__');
}

function seedManagedSkills(snapshot: Snapshot, fixtureRoot: string): void {
  const root = join(fixtureRoot, 'opencode-config', 'skills');
  for (const dependency of snapshot.managedSkillDependencies) {
    const destination = join(root, skillSlug(dependency.name), 'SKILL.md');
    if (dependency.state === 'absent') {
      if (existsSync(destination)) throw new Error('Source-absent managed skill appeared in private fixture');
      continue;
    }
    const bytes = Buffer.from(dependency.bytesBase64!, 'base64');
    mkdirSync(join(root, skillSlug(dependency.name)), { recursive: true, mode: 0o700 });
    writeFileSync(destination, bytes, { flag: 'wx', mode: 0o400 });
    if (sha256(readFileSync(destination)) !== dependency.sha256)
      throw new Error('Private managed skill differs from pinned source bytes');
  }
}

function verifyManagedSkillReadback(snapshot: Snapshot, fixtureRoot: string): { present: number; absent: number } {
  const root = join(fixtureRoot, 'opencode-config', 'skills');
  let present = 0;
  let absent = 0;
  for (const dependency of snapshot.managedSkillDependencies) {
    const path = join(root, skillSlug(dependency.name), 'SKILL.md');
    if (dependency.state === 'absent') {
      if (existsSync(path)) throw new Error('Source-absent managed skill appeared in private engine library');
      absent++;
    } else {
      if (!existsSync(path) || sha256(readFileSync(path)) !== dependency.sha256)
        throw new Error('Private engine managed skill no longer matches the pinned source');
      present++;
    }
  }
  return { present, absent };
}

function seedActualProfiles(snapshot: Snapshot, seedPath: string, selectedProfileIds: string[]) {
  const source = new Map(snapshot.tables.agent_configs.map(row => [String(row.id), row]));
  const original = JSON.parse(readFileSync(seedPath, 'utf8')) as { profiles: Array<{ id: string }> };
  if (!Array.isArray(original.profiles) || original.profiles.some(row => !['secretary', 'workflow-orchestrator',
      'coding-agent', 'verification-gate'].includes(row.id)))
    throw new Error('Only the untouched owned qualification profile seed may be replaced');
  const projected = new Set(selectedProfileIds);
  const dependencies = [...projected].flatMap(id => {
    const profile = source.get(id);
    const parsed = JSON.parse(String(profile?.allowed_delegates_json ?? '[]')) as unknown;
    if (!Array.isArray(parsed) || parsed.some(value => typeof value !== 'string'))
      throw new Error('Actual delegate catalog is malformed');
    return parsed as string[];
  });
  if ([...projected].some(id => !source.has(id)))
    throw new Error('Selected actual replay profile is absent from the snapshot');
  const profiles = [...projected].map(id => {
    const row = source.get(id)!;
    const values: Record<string, unknown> = { id, revision: row.revision };
    for (const [camel, snake] of Object.entries(seedFields)) {
      const value = row[snake];
      values[camel] = ['enabled', 'isAgent', 'isManager', 'sessionSelectable', 'autoApproveActions'].includes(camel)
        ? Boolean(value) : camel === 'schedulable' && value !== null ? Boolean(value) : value;
    }
    if (!Number.isSafeInteger(row.revision) || Number(row.revision) < 1)
      throw new Error('Actual replay profile revision cannot be projected');
    return values;
  });
  writeFileSync(seedPath, JSON.stringify({ profiles, preserveCapturedProfileSemantics: true }, null, 2) + '\n', { mode: 0o600 });
  return { projectedIds: [...projected], unprojectedDependencies: [...new Set(dependencies)].filter(id => !projected.has(id)) };
}

function readSnapshot(path: string, expectedSha: string, ownerUserId: number): Snapshot {
  if (!path.startsWith('/private/tmp/') || resolve(path) !== path || realpathSync(path) !== path)
    throw new Error('Actual replay snapshot must be an exact private canonical path');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
    throw new Error('Actual replay snapshot is not one private owned ordinary file');
  const bytes = readFileSync(path);
  if (!/^[a-f0-9]{64}$/.test(expectedSha) || sha256(bytes) !== expectedSha)
    throw new Error('Actual replay snapshot differs from operator-pinned SHA-256');
  const value = JSON.parse(bytes.toString('utf8')) as Snapshot;
  if (value.schemaVersion !== 1 || value.sourceKind !== 'actual-electron-owner-snapshot' ||
      value.sourceReadOnly !== true || value.sourceOwnerUserId !== ownerUserId ||
      value.sourcePath === path || value.windowDays !== 14 ||
      !Array.isArray(value.provenance) || !Array.isArray(value.excludedControlProfiles) ||
      !Array.isArray(value.managedSkillDependencies) ||
      !Array.isArray(value.omissions) || !Number.isFinite(Date.parse(value.capturedAt)))
    throw new Error('Actual replay snapshot provenance or owner differs from fixture');
  const names = ['agent_configs', 'agent_sessions', 'agent_session_messages',
    'agent_scheduled_tasks', 'agent_skills', 'agent_cookbook'] as const;
  if (Object.keys(value.tables ?? {}).sort().join(',') !== [...names].sort().join(',') ||
      names.some(name => !Array.isArray(value.tables[name])))
    throw new Error('Actual replay snapshot contains an unexpected table collection');
  const profiles = new Set(value.tables.agent_configs.map(row => String(row.id)));
  const sessions = new Map(value.tables.agent_sessions.map(row => [String(row.id), row]));
  if (profiles.size !== value.tables.agent_configs.length || sessions.size !== value.tables.agent_sessions.length ||
      value.tables.agent_configs.some(row => value.excludedControlProfiles.includes(String(row.id))) ||
      value.tables.agent_sessions.some(row => row.owner_user_id !== null && row.owner_user_id !== ownerUserId ||
        !profiles.has(String(row.profile_id)) || row.cwd !== '__QUALIFICATION_WORKSPACE__' ||
        row.sdk_session_id !== null || row.session_token !== null || row.worktree_path !== null) ||
      value.tables.agent_session_messages.some(row => !sessions.has(String(row.session_id))) ||
      value.tables.agent_scheduled_tasks.some(row => row.created_by_user_id !== null && row.created_by_user_id !== ownerUserId) ||
      value.tables.agent_cookbook.some(row => row.owner_user_id !== null && row.owner_user_id !== ownerUserId))
    throw new Error('Actual replay snapshot contains a foreign owner or live execution handle');
  const allowedNames = new Set<string>();
  for (const profile of value.tables.agent_configs) {
    if (profile.allowed_skills_json === null) continue;
    const names: unknown = JSON.parse(String(profile.allowed_skills_json));
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string'))
      throw new Error('Actual managed skill scope is malformed');
    for (const name of names) allowedNames.add(name);
  }
  if (value.managedSkillDependencies.length !== allowedNames.size ||
      value.managedSkillDependencies.length > 512 ||
      new Set(value.managedSkillDependencies.map(item => item.name)).size !== allowedNames.size ||
      new Set(value.managedSkillDependencies.map(item => skillSlug(item.name))).size !== allowedNames.size)
    throw new Error('Actual managed skill source inventory is incomplete');
  for (const dependency of value.managedSkillDependencies) {
    skillSlug(dependency.name);
    if (!allowedNames.has(dependency.name)) throw new Error('Unexpected managed skill dependency');
    if (dependency.state === 'absent') {
      if (dependency.sha256 !== undefined || dependency.bytesBase64 !== undefined)
        throw new Error('Absent managed skill claims file bytes');
    } else if (dependency.state === 'present') {
      if (!/^[a-f0-9]{64}$/.test(dependency.sha256 ?? '') ||
          typeof dependency.bytesBase64 !== 'string' ||
          Buffer.from(dependency.bytesBase64, 'base64').toString('base64') !== dependency.bytesBase64 ||
          sha256(Buffer.from(dependency.bytesBase64, 'base64')) !== dependency.sha256)
        throw new Error('Managed skill bytes or digest differ from source receipt');
    } else throw new Error('Managed skill source state is invalid');
  }
  for (const provenance of value.provenance) {
    const session = sessions.get(provenance.sessionId);
    if (!session || session.profile_id !== provenance.profileId ||
        session.status !== provenance.sourceStatus || session.created_at !== provenance.sourceCreatedAt ||
        !['failure', 'counterexample'].includes(provenance.selectionRole) ||
        value.tables.agent_session_messages.filter(row => row.session_id === provenance.sessionId).length !== provenance.sourceMessageCount)
      throw new Error('Actual replay session provenance differs from captured evidence rows');
  }
  return value;
}

/** The destination is an already bootstrapped disposable fixture DB, never the source path. */
function importSnapshot(snapshot: Snapshot, dbPath: string, fixtureRoot: string,
  selectedProfileIds: string[], projectedProfileIds: string[]): { readbackHashes: Record<string, string>;
    selectedSessionIds: string[]; pausedRecurring: number; revisionMap: Array<{ id: string; source: number; clone: number }> } {
  const Database = requireApi('better-sqlite3') as new (path: string) => Db;
  const workspace = join(fixtureRoot, 'actual-replay-workspace');
  mkdirSync(workspace, { mode: 0o700 });
  const db = new Database(dbPath);
  const selected = new Set(selectedProfileIds);
  const projected = new Set(projectedProfileIds);
  const selectedSessions = snapshot.tables.agent_sessions.filter(row => selected.has(String(row.profile_id)));
  const selectedIds = new Set(selectedSessions.map(row => String(row.id)));
  const selectedMessages = snapshot.tables.agent_session_messages.filter(row => selectedIds.has(String(row.session_id)));
  const expected: Record<string, Row[]> = {
    agent_configs: snapshot.tables.agent_configs.map(row => ({ ...row })),
    agent_skills: snapshot.tables.agent_skills,
    agent_scheduled_tasks: snapshot.tables.agent_scheduled_tasks.map(row => ({ ...row,
      next_run_at: row.enabled && ['daily', 'weekly', 'monthly', 'cron'].includes(String(row.schedule_type))
        ? '2099-12-31T23:59:59.000Z' : row.next_run_at })),
    agent_cookbook: snapshot.tables.agent_cookbook,
    agent_sessions: selectedSessions.map(row => ({ ...row, cwd: workspace })),
    agent_session_messages: selectedMessages,
  };
  try {
    db.pragma('foreign_keys = ON');
    const controlProfiles = snapshot.excludedControlProfiles.map(id => db.prepare('SELECT * FROM agent_configs WHERE id=?').get(id));
    const controlSchedules = db.prepare("SELECT * FROM agent_scheduled_tasks WHERE agent_config_id='org-reviewer' ORDER BY id").all();
    const columnsFor = (table: string) => new Set((db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(col => col.name));
    const insert = (table: string, row: Row) => {
      const keys = Object.keys(row);
      if (!keys.length || keys.some(key => !/^[a-z_][a-z0-9_]*$/.test(key) || !columnsFor(table).has(key)))
        throw new Error(`Actual replay ${table} schema differs from frozen source`);
      db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
        .run(...keys.map(key => row[key]));
    };
    db.transaction(() => {
      for (const row of expected.agent_configs) {
        const id = String(row.id);
        const existing = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(id);
        if (projected.has(id)) {
          const projection = db.prepare('SELECT projection_state,file_projected_revision FROM agent_profile_projections WHERE profile_id=?').get(id);
          if (!existing || projection?.projection_state !== 'projected' ||
              projection.file_projected_revision !== row.revision ||
              Object.values(seedFields).some(field => existing[field] !== row[field]))
            throw new Error(`Projected actual replay profile ${id} differs from captured semantics or revision`);
        }
        if (existing) {
          const keys = Object.keys(row).filter(key => key !== 'id' && key !== 'revision');
          if (keys.some(key => !/^[a-z_][a-z0-9_]*$/.test(key) || !columnsFor('agent_configs').has(key)))
            throw new Error('Actual replay profile schema differs from source');
          db.prepare(`UPDATE agent_configs SET ${keys.map(key => `${key}=?`).join(',')} WHERE id=?`)
            .run(...keys.map(key => row[key]), id);
        } else insert('agent_configs', row);
        row.revision = db.prepare('SELECT revision FROM agent_configs WHERE id=?').get(id)!.revision;
      }
      for (const table of ['agent_skills', 'agent_scheduled_tasks', 'agent_cookbook'] as const)
        for (const row of expected[table]) {
          if (table === 'agent_scheduled_tasks' && row.schedule_type === 'once' && row.enabled &&
              typeof row.next_run_at === 'string' && Date.parse(row.next_run_at) <= Date.now())
            throw new Error('An enabled copied one-shot task is due; refuse unrelated dispatch');
          db.prepare(`DELETE FROM ${table} WHERE id=?`).run(row.id);
          insert(table, row);
        }
      for (const table of ['agent_sessions', 'agent_session_messages'] as const)
        for (const row of expected[table]) {
          if (db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(row.id))
            throw new Error('Actual replay evidence ID collides with fixture history');
          insert(table, row);
        }
      const controlsAfter = snapshot.excludedControlProfiles.map(id => db.prepare('SELECT * FROM agent_configs WHERE id=?').get(id));
      const controlSchedulesAfter = db.prepare("SELECT * FROM agent_scheduled_tasks WHERE agent_config_id='org-reviewer' ORDER BY id").all();
      if (JSON.stringify(controlsAfter) !== JSON.stringify(controlProfiles) ||
          JSON.stringify(controlSchedulesAfter) !== JSON.stringify(controlSchedules))
        throw new Error('Code-owned Reviewer controls changed during actual replay snapshot import');
      const fk = db.pragma('foreign_key_check') as unknown[];
      if (fk.length) throw new Error('Actual replay import created a broken fixture reference');
      for (const [table, rows] of Object.entries(expected)) {
        for (const source of rows) {
          const readback = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(source.id);
          if (!readback || Object.keys(source).some(key => readback[key] !== source[key]))
            throw new Error(`Actual replay ${table} readback differs from exact source fields`);
        }
      }
    })();
    return { readbackHashes: Object.fromEntries(Object.entries(expected).map(([table, rows]) =>
      [table, sha256(JSON.stringify(rows.map(row => {
        const readback = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(row.id)!;
        return Object.fromEntries(Object.keys(row).map(key => [key, readback[key]]));
      })))])), selectedSessionIds: [...selectedIds],
      revisionMap: snapshot.tables.agent_configs.map(source => {
        const id = String(source.id);
        const clone = db.prepare('SELECT revision FROM agent_configs WHERE id=?').get(id)!;
        return { id, source: Number(source.revision), clone: Number(clone.revision) };
      }),
      pausedRecurring: expected.agent_scheduled_tasks.filter((row, index) =>
        row.next_run_at !== snapshot.tables.agent_scheduled_tasks[index].next_run_at).length };
  } finally { db.close(); }
}

async function resyncSelectedProfiles(snapshot: Snapshot, dbPath: string, selectedIds: string[], api: ObservedApi) {
  const Database = requireApi('better-sqlite3') as new (path: string) => Db;
  const source = new Map(snapshot.tables.agent_configs.map(row => [String(row.id), row]));
  const operational: Array<{ id: string; sourceRevision: number; cloneRevision: number }> = [];
  for (const id of selectedIds) {
    const original = source.get(id)!;
    const before = await api.json<{ revision: number; systemPrompt: string | null }>(`/agent-configs/${encodeURIComponent(id)}`);
    if (before.systemPrompt !== original.system_prompt)
      throw new Error(`Selected ${id} prompt drifted before ordinary projection`);
    const resynced = await api.fetch(`/agent-configs/${encodeURIComponent(id)}/resync-agent-file`, { method: 'POST' });
    if (resynced.status !== 200) throw new Error(`Selected ${id} ordinary projection failed (${resynced.status})`);
    const updated = await resynced.json() as { id: string; revision: number; systemPrompt: string | null };
    if (updated.id !== id || updated.revision !== before.revision || updated.systemPrompt !== original.system_prompt)
      throw new Error(`Selected ${id} recovery projection changed the imported semantic version`);
    const db = new Database(dbPath);
    try {
      const row = db.prepare('SELECT * FROM agent_configs WHERE id=?').get(id);
      const projection = db.prepare('SELECT projection_state,file_projected_revision FROM agent_profile_projections WHERE profile_id=?').get(id);
      if (!row || projection?.projection_state !== 'projected' || projection.file_projected_revision !== row.revision ||
          row.revision !== updated.revision || Object.keys(original).some(key =>
            key !== 'revision' && key !== 'updated_at' && row[key] !== original[key]))
        throw new Error(`Selected ${id} semantic row or durable projection differs after ordinary resync`);
      operational.push({ id, sourceRevision: Number(original.revision), cloneRevision: Number(row.revision) });
    } finally { db.close(); }
  }
  return operational;
}

function assertExactCapturedCase(snapshot: Snapshot, replayCase: ActualReplayCase): Row {
  expect(snapshot.capturedAt, 'The selected replay case must pin the exact capture date').toBe(replayCase.snapshotCapturedAt);
  const profile = snapshot.tables.agent_configs.find(row => row.id === replayCase.profileId);
  expect(profile, `Selected ${replayCase.name} profile must be present in the read-only capture`).toBeDefined();
  expect(profile!.revision, 'Selected actual profile revision drifted from its evidence selection').toBe(replayCase.exactProfile.revision);
  expect(hashValue(profile!.system_prompt), 'Selected actual system-prompt bytes drifted from the evidence selection')
    .toBe(replayCase.exactProfile.systemPromptSha256);
  expect(profile!.model_provider, 'Selected actual provider drifted from the evidence selection').toBe(replayCase.exactProfile.modelProvider);
  expect(profile!.model_id, 'Selected actual model drifted from the evidence selection').toBe(replayCase.exactProfile.modelId);
  for (const [field, expected] of [
    ['allowed_mcps_json', replayCase.exactProfile.allowedMcpsSha256],
    ['allowed_skills_json', replayCase.exactProfile.allowedSkillsSha256],
    ['core_permissions_json', replayCase.exactProfile.corePermissionsSha256],
    ['allowed_delegates_json', replayCase.exactProfile.allowedDelegatesSha256],
  ] as const) expect(hashValue(profile![field]), `Selected actual ${field} bytes drifted from the evidence selection`).toBe(expected);
  expect(hashValue(snapshot.managedSkillDependencies), 'Selected actual managed-skill presence/bytes drifted from the evidence selection')
    .toBe(replayCase.managedSkillInventorySha256);
  const poorOutcome = snapshot.provenance.find(item => item.sessionId === replayCase.poorOutcome.sessionId);
  expect(poorOutcome, 'Selected replay must name one captured historical poor outcome').toBeDefined();
  expect(poorOutcome).toMatchObject({ profileId: replayCase.profileId, selectionRole: 'failure', sourceStatus: 'error',
    sourceRowsSha256: replayCase.poorOutcome.sourceRowsSha256, sourceCreatedAt: replayCase.poorOutcome.sourceCreatedAt });
  expect(Date.parse(poorOutcome!.sourceCreatedAt), 'Selected poor outcome needs a real capture date').toBeGreaterThan(0);
  return profile!;
}

function cleanupFixtureEvaluation(dbPath: string, ownerUserId: number, profileId: string, cycleId: string | null,
  jobIds: string[], proposalIds: string[], reviewerTaskId: string | null): void {
  const Database = requireApi('better-sqlite3') as new (path: string) => Db;
  const db = new Database(dbPath);
  try {
    db.transaction(() => {
      for (const id of proposalIds) {
        const proposal = db.prepare('SELECT id,target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(id);
        if (!proposal) continue;
        if (proposal.target_ref !== `agent_config:${profileId}` || Number(proposal.owner_user_id) !== ownerUserId)
          throw new Error('Refusing foreign actual replay proposal cleanup');
        db.prepare('DELETE FROM agent_org_proposals WHERE id=?').run(id);
      }
      for (const id of [...jobIds].reverse()) {
        const job = db.prepare('SELECT id,target_ref,owner_user_id FROM org_evaluation_jobs WHERE id=?').get(id);
        if (!job) continue;
        if (Number(job.owner_user_id) !== ownerUserId || (id !== cycleId && job.target_ref !== `agent_config:${profileId}`))
          throw new Error('Refusing foreign actual replay evaluation cleanup');
        db.prepare('DELETE FROM org_evaluation_results WHERE job_id=?').run(id);
        db.prepare('DELETE FROM org_evaluation_candidates WHERE job_id=?').run(id);
        db.prepare('DELETE FROM org_evaluation_token_reservations WHERE job_id=?').run(id);
        db.prepare('DELETE FROM org_evaluation_jobs WHERE id=?').run(id);
      }
      if (reviewerTaskId) {
        const runs = db.prepare('SELECT id,task_id,root_session_id FROM agent_scheduled_task_runs WHERE task_id=?').all(reviewerTaskId);
        if (runs.length > 1) throw new Error('Multiple actual replay Reviewer runs appeared; refusing ambiguous cleanup');
        for (const run of runs) {
          db.prepare('DELETE FROM agent_scheduled_task_runs WHERE id=? AND task_id=?').run(run.id, reviewerTaskId);
          if (run.root_session_id) {
            const session = db.prepare('SELECT id,scheduled_task_id,owner_user_id,category FROM agent_sessions WHERE id=?').get(String(run.root_session_id));
            if (session) {
              if (session.scheduled_task_id !== reviewerTaskId || Number(session.owner_user_id) !== ownerUserId ||
                  session.category !== 'self_improvement') throw new Error('Refusing foreign actual replay session cleanup');
              db.prepare('DELETE FROM agent_sessions WHERE id=?').run(String(run.root_session_id));
            }
          }
        }
      }
    })();
  } finally { db.close(); }
}

let seedPlan: ReturnType<typeof seedActualProfiles> | null = null;
const test = packagedTest.extend<{}, { actualReplaySeed: void }>({
  actualReplaySeed: [async ({}, use) => {
    if (!manifestPath || !snapshotPath || !snapshotSha || process.env.RHYTHM_FEATURE_MODEL !== '1')
      throw new Error('Actual replay seed requires exact fixture and model authorization');
    const replayCase = selectedReplayCase();
    const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
    if (!manifest.profileSeedPath || existsSync(manifest.dbPath))
      throw new Error('Actual replay profile seed must precede first private fixture bootstrap');
    const snapshot = readSnapshot(snapshotPath, snapshotSha, manifest.ownerUserId);
    assertExactCapturedCase(snapshot, replayCase);
    seedPlan = seedActualProfiles(snapshot, manifest.profileSeedPath, [replayCase.profileId]);
    seedManagedSkills(snapshot, manifest.fixtureRoot);
    readQualificationFixture(manifestPath, expectedRevision);
    await use();
  }, { scope: 'worker', auto: true }],
});

if (!manifestPath || !snapshotPath || !snapshotSha || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: packaged fixture, real snapshot path/SHA, and explicit real-model flag are required'); });
} else test(title, async ({ page }, testInfo) => {
  // Bug: a zero-diagnosis actual scan was previously recorded as improvement evidence.
  test.setTimeout(600_000);
  const replayCase = selectedReplayCase();
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor).toBeDefined();
  const loan = manifest.syntheticActor.modelLoan as { issuedAt: number; stopAt: number; expires: number } | undefined;
  expect(loan && loan.issuedAt <= Date.now() && loan.stopAt - Date.now() >= 300_000 &&
    loan.stopAt <= loan.expires - 1_200_000, 'UNRUN: a fresh bounded real-model loan is required').toBe(true);
  const snapshot = readSnapshot(snapshotPath, snapshotSha, manifest.ownerUserId);
  const sourceProfile = assertExactCapturedCase(snapshot, replayCase);
  const poorSession = snapshot.tables.agent_sessions.find(row => row.id === replayCase.poorOutcome.sessionId);
  expect(poorSession, 'Selected historical poor outcome must remain in the private capture').toBeDefined();
  const poorActivityAt = String(poorSession!.last_activity_at ?? poorSession!.updated_at ?? poorSession!.created_at ?? '');
  expect(Date.parse(poorActivityAt), 'Selected historical poor outcome must have a valid activity date').toBeGreaterThan(0);
  expect(Date.parse(poorActivityAt) >= Date.now() - 14 * 86_400_000,
    'Selected historical poor outcome is outside the Reviewer’s fourteen-day window; recapture before spending a model loan').toBe(true);
  expect(snapshot.tables.agent_session_messages.some(row => row.session_id === replayCase.poorOutcome.sessionId &&
    typeof (row.stripped_text ?? row.raw_text) === 'string' && String(row.stripped_text ?? row.raw_text).trim()),
  'Selected historical poor outcome needs citable captured message text').toBe(true);
  expect(seedPlan, 'The actual replay profile seed must run before packaged backend bootstrap').not.toBeNull();
  const observedOwner = await observeOrgReviewOwner(page, manifest);
  const api = observedOwner.api;
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  const existing = new Set((await api.json<{ jobs: Job[] }>('/agent-org-proposals/evaluations')).jobs.map(job => job.id));
  const existingProposalIds = new Set((await api.json<Proposal[]>('/agent-org-proposals?status=proposed')).map(proposal => proposal.id));
  const imported = importSnapshot(snapshot, manifest.dbPath, manifest.fixtureRoot, [replayCase.profileId], seedPlan!.projectedIds);
  const managedSkillReadback = verifyManagedSkillReadback(snapshot, manifest.fixtureRoot);
  const reprojection = await resyncSelectedProfiles(snapshot, manifest.dbPath, [replayCase.profileId], api);
  const copiedProfile = (() => {
    const Database = requireApi('better-sqlite3') as new (path: string) => Db;
    const db = new Database(manifest.dbPath);
    try { return db.prepare('SELECT * FROM agent_configs WHERE id=?').get(replayCase.profileId); }
    finally { db.close(); }
  })();
  expect(copiedProfile, 'Actual replay must read back the selected fixture profile').toBeDefined();
  for (const field of ['system_prompt', 'model_provider', 'model_id', 'allowed_mcps_json', 'allowed_skills_json',
    'core_permissions_json', 'allowed_delegates_json'] as const)
    expect(copiedProfile![field], `Actual replay must retain exact ${field} bytes in its disposable clone`).toBe(sourceProfile[field]);

  const settings = await api.json<{ tokenLimit: number; candidateCount: 2 | 3; lookbackDays: 7 | 14 }>('/agent-org-proposals/evaluations/settings');
  expect(settings.tokenLimit, 'Actual replay must keep the shared default 1,500,000-token cap').toBe(1_500_000);
  const nonce = randomUUID().slice(0, 8);
  const taskName = `[smoke] Actual Org Reviewer positive replay ${nonce}`;
  const report: Record<string, unknown> = { sourceRevision: expectedRevision, snapshotSha256: snapshotSha,
    replayCase: replayCase.name, profileId: replayCase.profileId, capturedAt: snapshot.capturedAt,
    poorOutcome: { sessionId: replayCase.poorOutcome.sessionId, sourceRowsSha256: replayCase.poorOutcome.sourceRowsSha256 },
    importReadbackHashes: imported.readbackHashes, managedSkillReadback, projection: reprojection,
    sourcePromptSha256: replayCase.exactProfile.systemPromptSha256, outcome: 'unrun' };
  let reviewerTaskId: string | null = null;
  let cycleId: string | null = null;
  let jobIds: string[] = [];
  let proposalIds: string[] = [];
  let settingsWriteAttempted = false;
  let primaryError: unknown;
  try {
    const reviewLoaded = responseFor(page, 'GET', '/agent-org-proposals/evaluations/settings');
    await page.goto('rhythm://app/index.html#/tools/review');
    await assertResponse(await reviewLoaded, 'GET', '/agent-org-proposals/evaluations/settings', 200);
    const settingsRegion = page.getByRole('region', { name: 'Evaluation settings' });
    await expect(settingsRegion).toBeVisible();
    await expect(settingsRegion.getByLabel('Review lookback')).toHaveValue(String(settings.lookbackDays));
    if (settings.lookbackDays !== 14) {
      await settingsRegion.getByLabel('Review lookback').selectOption('14');
      const saved = responseFor(page, 'PATCH', '/agent-org-proposals/evaluations/settings');
      settingsWriteAttempted = true;
      await settingsRegion.getByRole('button', { name: 'Save evaluation settings' }).click();
      const response = await saved;
      await assertResponse(response, 'PATCH', '/agent-org-proposals/evaluations/settings', 200);
      expect(response.request().postDataJSON()).toEqual({ ...settings, lookbackDays: 14 });
    }
    expect(await api.json('/agent-org-proposals/evaluations/settings')).toEqual({ ...settings, lookbackDays: 14 });
    const controls = await api.json<Array<{ id: string; name: string; prompt: string; agentConfigId: string;
      agentKind: string; allowedMcpsJson: string | null; allowedSkillsJson: string | null }>>('/agent-schedules');
    const control = controls.find(row => row.name === 'Org Reviewer' && row.agentConfigId === 'org-reviewer');
    expect(control, 'Current code-owned Reviewer control must remain available').toBeDefined();
    const created = await api.fetch('/agent-schedules', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: taskName, description: 'Private actual-owner positive replay', scheduleType: 'weekly',
        scheduledDay: 1, scheduledTime: '08:30', timezone: 'America/Los_Angeles', prompt: control!.prompt,
        agentKind: 'opencode', agentConfigId: 'org-reviewer', enabled: true,
        allowedMcps: JSON.parse(control!.allowedMcpsJson ?? '{}'),
        allowedSkills: JSON.parse(control!.allowedSkillsJson ?? '[]') }) });
    expect(created.status).toBe(201);
    reviewerTaskId = String((await created.json() as { id: string }).id);
    await page.goto('rhythm://app/index.html#/tools/tasks');
    const row = page.getByTestId(`schedule-${reviewerTaskId}`);
    await expect(row).toBeVisible();
    await row.click();
    const triggered = responseFor(page, 'POST', `/agent-schedules/${reviewerTaskId}/trigger-now`);
    await page.getByTestId('schedule-trigger').click();
    await assertResponse(await triggered, 'POST', `/agent-schedules/${reviewerTaskId}/trigger-now`, 200);
    const deadline = Math.min(Date.now() + 480_000, loan!.stopAt - 20_000);
    let cycle: Job | undefined;
    let jobs: Job[] = [];
    while (Date.now() < deadline) {
      jobs = (await api.json<{ jobs: Job[] }>('/agent-org-proposals/evaluations')).jobs.filter(job => !existing.has(job.id));
      cycle = jobs.find(job => job.budgetRootId === null && job.ownerUserId === manifest.ownerUserId);
      if (cycle) {
        cycleId = cycle.id;
        jobIds = jobs.filter(job => job.id === cycle!.id || job.budgetRootId === cycle!.id).map(job => job.id);
        if (!['qualified', 'inconclusive', 'failed'].includes(cycle.status)) {
          const proposedDuringCycle = await api.json<Proposal[]>('/agent-org-proposals?status=proposed');
          expect(proposedDuringCycle.filter(proposal => jobIds.includes(proposal.preReviewEvaluation?.evaluationId ?? '')),
            'No actual replay child may queue while the shared cycle is open').toEqual([]);
        }
        if (['qualified', 'inconclusive', 'failed'].includes(cycle.status)) break;
      } else {
        const schedule = await api.json<ReviewerScheduleState>(`/agent-schedules/${reviewerTaskId}`);
        if (assertOwnedReviewerSchedule(schedule, { id: reviewerTaskId, name: taskName, ownerUserId: manifest.ownerUserId })) {
          const runs = await api.json<ReviewerScheduleRun[]>(`/agent-schedules/${reviewerTaskId}/runs?limit=1`);
          throw terminalReviewerScheduleError(schedule, runs);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
    expect(cycle, 'Positive actual replay must create a durable shared-budget cycle').toBeDefined();
    expect(cycle!.status, cycle!.failureReason ?? 'Positive actual replay did not qualify').toBe('qualified');
    const allJobs = (await api.json<{ jobs: Job[] }>('/agent-org-proposals/evaluations')).jobs;
    const children = allJobs.filter(job => job.budgetRootId === cycle!.id);
    jobIds = [cycle!.id, ...children.map(job => job.id)];
    const diagnosed = children.filter(job => job.targetRef === `agent_config:${replayCase.profileId}`);
    expect(diagnosed.length, 'Positive actual replay requires at least one diagnosis of the selected historical poor outcome').toBeGreaterThanOrEqual(1);
    expect(diagnosed.every(job => job.status === 'qualified'), 'Every selected diagnosis must independently qualify').toBe(true);
    const details = await Promise.all(jobIds.map(id => api.json<Detail>(`/agent-org-proposals/evaluations/${id}`)));
    const root = details.find(item => item.job.id === cycle!.id);
    expect(root, 'Positive actual replay must retain its root context receipt').toBeDefined();
    const frozen = JSON.parse(root!.job.inputJson) as {
      context?: { metadata?: { windowDays?: number }; batches?: Array<{
        sessionEvidence?: Array<{ sessionId: string; profileId: string; status: string;
          messages?: Array<{ messageId: string; text: string }> }> }> } };
    expect(frozen.context?.metadata?.windowDays, 'Positive replay must evaluate the imported failure in its selected fourteen-day context').toBe(14);
    const capturedPoorOutcome = (frozen.context?.batches ?? []).flatMap(batch => batch.sessionEvidence ?? [])
      .find(item => item.sessionId === replayCase.poorOutcome.sessionId);
    expect(capturedPoorOutcome, 'Positive replay must send the selected historical poor outcome to the Reviewer').toMatchObject({
      sessionId: replayCase.poorOutcome.sessionId, profileId: replayCase.profileId, status: 'error',
    });
    expect(capturedPoorOutcome?.messages?.some(message => typeof message.text === 'string' && message.text.trim()),
      'Positive replay must retain citable evidence from the selected historical poor outcome').toBe(true);
    const detail = details.find(item => item.job.id === diagnosed[0].id)!;
    const childInput = JSON.parse(detail.job.inputJson) as {
      validation?: Array<{ key?: unknown }>;
      hiddenValidation?: { withheldCase?: unknown };
      problem?: { evidence?: Array<{ sessionId?: unknown }> };
    };
    expect(childInput.hiddenValidation?.withheldCase,
      'Positive replay child must mark its frozen validation oracle as withheld').toBe(true);
    const hiddenTasks = Array.isArray(childInput.validation) ? childInput.validation : [];
    expect(hiddenTasks, 'Positive replay child must contain exactly one frozen held-out validation task').toHaveLength(1);
    const heldOutTaskKey = String(hiddenTasks[0]?.key ?? '');
    expect(heldOutTaskKey, 'Positive replay held-out validation key must be a fresh opaque fixture key')
      .toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(childInput.problem?.evidence?.some(item => item.sessionId === replayCase.poorOutcome.sessionId),
      'Selected historical poor outcome must be cited by the diagnosed child, not merely present in the scan').toBe(true);
    expect(detail.budget.outstandingTokens, 'Qualified positive replay must settle its shared token budget').toBe(0);
    expect(detail.budget.hasUnknownUsage, 'Unknown provider usage cannot qualify a positive replay').toBe(false);
    const variants = detail.candidates.filter(candidate => candidate.role === 'variant');
    expect(variants.length, 'Positive actual replay requires at least two genuine alternatives').toBeGreaterThanOrEqual(2);
    expect(new Set(variants.map(candidate => candidate.configHash)).size,
      'Genuine alternatives must produce distinct effective configuration hashes').toBeGreaterThanOrEqual(2);
    expect(new Set(variants.map(candidate => candidate.changeJson)).size,
      'Genuine alternatives must carry distinct candidate changes, not duplicate prose').toBeGreaterThanOrEqual(2);
    expect(variants.every(candidate => detail.results.some(result => result.candidateId === candidate.id &&
      result.phase === 'probe' && result.status === 'pass')),
    'Every genuine alternative must have an independently observed probe result').toBe(true);
    const original = detail.candidates.find(candidate => candidate.role === 'original');
    const final = detail.candidates.find(candidate => candidate.role === 'final');
    expect(original, 'Positive actual replay needs a fresh original candidate').toBeDefined();
    expect(final, 'Positive actual replay needs an independently validated final candidate').toBeDefined();
    expect(final!.configHash, 'A positive replay final must be a real configuration change').not.toBe(original!.configHash);
    const originalHeldOut = detail.results.filter(result => result.candidateId === original!.id &&
      result.phase === 'validation' && result.taskKey === heldOutTaskKey);
    const finalHeldOut = detail.results.filter(result => result.candidateId === final!.id &&
      result.phase === 'validation' && result.taskKey === heldOutTaskKey);
    expect(originalHeldOut.length, 'Fresh original must run the frozen held-out task').toBeGreaterThan(0);
    expect(finalHeldOut.length, 'Final must run the same frozen held-out task').toBeGreaterThan(0);
    expect(finalHeldOut.every(result => result.status === 'pass' && result.score === 1),
      'Final must pass every selected held-out behavior check').toBe(true);
    expect(originalHeldOut.some(result => result.score !== null && result.score < 1),
      'Fresh original must reproduce the selected held-out failure').toBe(true);
    const originalScores = new Map(originalHeldOut.map(result => [result.taskKey, result.score]));
    expect(finalHeldOut.some(result => result.score !== null && result.score > (originalScores.get(result.taskKey) ?? Infinity)),
      'Final must be strictly better than the fresh original on the same held-out task').toBe(true);
    const receiptSessionId = (result: { receiptJson: string }) => {
      let receipt: { sessionId?: unknown };
      try { receipt = JSON.parse(result.receiptJson) as { sessionId?: unknown }; }
      catch { throw new Error('Held-out validation receipt is not parseable JSON'); }
      expect(typeof receipt.sessionId === 'string' && receipt.sessionId.length > 0,
        'Held-out receipt must identify its fresh engine session').toBe(true);
      return receipt.sessionId as string;
    };
    const originalSessions = originalHeldOut.map(receiptSessionId);
    const finalSessions = finalHeldOut.map(receiptSessionId);
    expect(new Set([...originalSessions, ...finalSessions]).size,
      'Original and final held-out comparisons must use distinct fresh sessions').toBe(originalSessions.length + finalSessions.length);
    expect([...originalSessions, ...finalSessions].every(sessionId => !imported.selectedSessionIds.includes(sessionId)),
      'Held-out original and final sessions must not reuse imported historical evidence').toBe(true);
    const proposalId = detail.job.qualifiedProposalId;
    expect(proposalId, 'A measured positive replay must create a proposal for human review').toBeTruthy();
    expect(existingProposalIds.has(proposalId!), 'Positive replay must create, not relink, its proposed review row').toBe(false);
    const proposed = await api.json<Proposal[]>('/agent-org-proposals?status=proposed');
    const proposal = proposed.find(item => item.id === proposalId);
    expect(proposal, 'Positive replay proposal must be visible in the human-review queue').toMatchObject({ id: proposalId,
      targetRef: `agent_config:${replayCase.profileId}`,
      preReviewEvaluation: { evaluationId: detail.job.id, status: 'qualified', finalCandidateHash: final!.configHash } });
    proposalIds = [proposalId!];
    report.outcome = 'qualified-improvement-proved';
    report.evaluationId = detail.job.id;
    report.proposalId = proposalId;
    report.heldOut = { taskKeySha256: sha256(heldOutTaskKey), originalSessions, finalSessions };
    testInfo.annotations.push({ type: 'org-evaluation-outcome', description: 'qualified-improvement-proved' });
  } catch (error) {
    primaryError = error;
    const known = cycleId ? [...new Set([cycleId, ...jobIds])] : jobIds;
    report.failureEvaluationDetails = await Promise.all(known.map(async id => {
      try { return await api.json<Detail>(`/agent-org-proposals/evaluations/${id}`); }
      catch { return { id, unavailable: true }; }
    }));
    report.failure = String(error);
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    try {
      if (settingsWriteAttempted) {
        const restored = await api.fetch('/agent-org-proposals/evaluations/settings', {
          method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings),
        });
        if (restored.status !== 200) throw Error('Private actual replay settings restoration failed');
        expect(await api.json('/agent-org-proposals/evaluations/settings')).toEqual(settings);
      }
    } catch (error) { cleanupErrors.push(`evaluation settings: ${String(error)}`); }
    try {
      if (reviewerTaskId) {
        const owned = await api.json<{ id: string; name: string; createdByUserId: number }>(`/agent-schedules/${reviewerTaskId}`);
        if (owned.name !== taskName || owned.createdByUserId !== manifest.ownerUserId) throw Error('Refusing foreign actual replay schedule cleanup');
        const deleted = await api.fetch(`/agent-schedules/${reviewerTaskId}`, { method: 'DELETE' });
        if (deleted.status !== 204) throw Error('Owned actual replay schedule cleanup failed');
      }
      cleanupFixtureEvaluation(manifest.dbPath, manifest.ownerUserId, replayCase.profileId, cycleId, jobIds, proposalIds, reviewerTaskId);
    } catch (error) { cleanupErrors.push(String(error)); }
    report.cleanupErrors = cleanupErrors;
    await testInfo.attach('actual-org-review-positive-replay.json', { body: Buffer.from(JSON.stringify(report, null, 2)),
      contentType: 'application/json' });
    if (cleanupErrors.length && !primaryError) throw Error(cleanupErrors.join('; '));
  }
});
