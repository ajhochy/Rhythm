// Shared private-fixture plumbing for the packaged-w2-* specs. Every helper refuses to run
// without the explicit disposable qualification manifest, so no helper can open a real profile.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { API, expect, expectedRevision, ObservedApi } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

export type DbRow = Record<string, unknown>;
export type WritableDb = {
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...args: unknown[]): DbRow | undefined;
    all(...args: unknown[]): DbRow[];
  };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
export type Manifest = ReturnType<typeof readQualificationFixture>['manifest'];
export type Profile = {
  id: string; revision: number; label: string; enabled: boolean; schedulable?: boolean;
  systemPrompt: string | null; corePermissionsJson: string | null; allowedMcpsJson: string | null;
  allowedSkillsJson: string | null; allowedDelegatesJson: string | null;
  modelProvider: string | null; modelId: string | null;
};
type ProjectedAgent = { name: string; mode: string; prompt?: string; model?: { providerID: string; modelID: string };
  permission?: Array<{ permission: string; pattern: string; action: string }> };

const requireApi = createRequire(new URL('../../../../api_server/package.json', import.meta.url));
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const shortNonce = () => randomUUID().replaceAll('-', '').slice(0, 12);

export function manifestPathOrNull(): string | null {
  return process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST ?? null;
}

/** The disposable signed-in actor and a bearer-bound API handle; never a saved operator profile. */
export async function privateActor() {
  const manifestPath = manifestPathOrNull();
  expect(manifestPath, 'UNVERIFIED: explicit disposable synthetic actor manifest required').toBeTruthy();
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'UNVERIFIED: private writes require the synthetic actor').toBeDefined();
  expect(manifest.publicUserSeed.email).toMatch(/\.invalid$/);
  expect(realpathSync(manifest.dbPath)).toBe(manifest.dbPath);
  const token = readFileSync(manifest.syntheticActor.tokenPath, 'utf8');
  const api = new ObservedApi(API, { authorization: `Bearer ${token}` });
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me'))
    .toMatchObject({ user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email } });
  return { manifest, manifestPath: manifestPath!, token, api };
}

export function openFixtureDb(manifest: Manifest): WritableDb {
  const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb;
  const db = new Database(manifest.dbPath, { fileMustExist: true });
  db.prepare('PRAGMA busy_timeout = 5000').get();
  return db;
}

export function withFixtureDb<T>(manifest: Manifest, fn: (db: WritableDb) => T): T {
  const db = openFixtureDb(manifest);
  try { return fn(db); } finally { db.close(); }
}

/** The paid loan must still cover `needMs` before any write that could start model work. */
export function requireLoan(manifest: Manifest, needMs: number) {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: bounded real model opt-in RHYTHM_FEATURE_MODEL=1 required').toBe('1');
  const loan = manifest.syntheticActor?.modelLoan as { issuedAt: number; stopAt: number; expires: number } | undefined;
  const now = Date.now();
  expect(loan && Number.isSafeInteger(loan.issuedAt) && Number.isSafeInteger(loan.stopAt)
    && Number.isSafeInteger(loan.expires) && loan.issuedAt <= now
    && loan.stopAt > loan.issuedAt && loan.stopAt - loan.issuedAt <= 600_000
    && loan.stopAt <= loan.expires - 1_200_000 && loan.stopAt - now >= needMs,
  `UNVERIFIED: at least ${Math.round(needMs / 60_000)} minutes of model loan needed before any write`).toBe(true);
  return loan!;
}

/** Ordered fork rules: the last wildcard must deny everything; only fixture truncation output may follow. */
function effectiveNoTools(rules: NonNullable<ProjectedAgent['permission']>, fixtureRoot: string) {
  let last = -1;
  for (let index = rules.length - 1; index >= 0; index -= 1) if (rules[index].permission === '*') { last = index; break; }
  if (last < 0 || rules[last].pattern !== '*' || rules[last].action !== 'deny') return false;
  const truncate = path.join(fixtureRoot, 'xdg-data', 'opencode', 'tool-output', '*');
  return rules.slice(last + 1).every(rule => rule.action === 'deny'
    || (rule.permission === 'external_directory' && rule.pattern === truncate && rule.action === 'allow'));
}

/**
 * Bind a seeded synthetic profile to the private Luna loan with every tool denied, and wait until
 * the live fork projects exactly that boundary. Returns the prior profile for an exact restore.
 */
export async function armNoToolsLunaProfile(api: ObservedApi, manifest: Manifest, profileId: string,
  systemPrompt: string, cwd: string): Promise<Profile> {
  const catalog = await api.json<Array<{ provider: string; modelId: string; authorized: boolean }>>('/agents/models/catalog/full');
  expect(catalog.find(row => row.provider === 'openai' && row.modelId === 'gpt-6-luna'), 'UNVERIFIED: Luna loan not authorized')
    .toMatchObject({ authorized: true });
  const visibility = await api.fetch('/agent-models/visibility', { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ updates: [{ provider: 'openai', modelId: 'gpt-6-luna', visible: true }] }) });
  expect(visibility.status).toBe(200);
  const before = await api.json<Profile>(`/agent-configs/${profileId}`);
  expect(before.label, 'only a seeded synthetic profile may be re-bound').toMatch(/^\[smoke\]/);
  const noTools = '{"*":"deny","task":"deny","rhythm_delegate_async":"deny","image_generation":"deny"}';
  const patched = await api.fetch(`/agent-configs/${profileId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: before.revision, corePermissionsJson: noTools, allowedMcpsJson: '[]',
      allowedSkillsJson: '[]', systemPrompt, modelProvider: 'openai', modelId: 'gpt-6-luna' }) });
  expect(patched.status, `arm ${profileId}`).toBe(200);
  expect(realpathSync(path.join(manifest.fixtureRoot, 'xdg-data')), 'engine data home must be fixture-owned')
    .toBe(path.join(manifest.fixtureRoot, 'xdg-data'));
  let projected: ProjectedAgent | undefined;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(500)) {
    const agents = await api.json<{ agents: ProjectedAgent[] }>(`/agent-sessions/agents?full=1&cwd=${encodeURIComponent(cwd)}`);
    projected = agents.agents.find(agent => agent.name === profileId);
    if (projected?.prompt?.includes(systemPrompt) && projected.model?.modelID === 'gpt-6-luna'
      && effectiveNoTools(projected.permission ?? [], manifest.fixtureRoot)) break;
  }
  expect(projected, `UNVERIFIED: live fork must load the no-tools ${profileId} before any paid turn`)
    .toMatchObject({ name: profileId, prompt: expect.stringContaining(systemPrompt), model: { providerID: 'openai', modelID: 'gpt-6-luna' } });
  expect(effectiveNoTools(projected!.permission ?? [], manifest.fixtureRoot), 'last effective rule must deny every tool').toBe(true);
  return before;
}

/** Put back exactly the fields armNoToolsLunaProfile changed. */
export async function restoreProfile(api: ObservedApi, before: Profile) {
  const current = await api.json<Profile>(`/agent-configs/${before.id}`);
  const restored = await api.fetch(`/agent-configs/${before.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision: current.revision, corePermissionsJson: before.corePermissionsJson,
      allowedMcpsJson: before.allowedMcpsJson, allowedSkillsJson: before.allowedSkillsJson, systemPrompt: before.systemPrompt,
      modelProvider: before.modelProvider, modelId: before.modelId }) });
  expect(restored.status, `restore ${before.id}`).toBe(200);
  expect(await api.json<Profile>(`/agent-configs/${before.id}`)).toMatchObject({
    corePermissionsJson: before.corePermissionsJson, allowedMcpsJson: before.allowedMcpsJson,
    allowedSkillsJson: before.allowedSkillsJson, systemPrompt: before.systemPrompt,
    modelProvider: before.modelProvider, modelId: before.modelId,
  });
}

export type RetentionSweep = { report: null | {
  mode: string; days: number; cutoff: string; finishedAt: string; engine: unknown;
  rhythm: null | { eligibleRows: number; eligibleParts: number; sessionsTouched: number; written: number;
    skippedConcurrent: number; bytesReclaimable: number; newScannerDefects: number; byTool: Record<string, { parts: number }>; error?: string };
} };

/**
 * Run the SHIPPED session-retention job module (the signed bundle's own dist + node) once against the
 * fixture rhythm.db, in a child bound to the same qualification manifest as the packaged API. The
 * nightly 02:15 timer is the only other entry point; this calls the same sweepSessionRetention it calls.
 * Omit `nowIso` to reproduce the timer's exact call shape, `sweepSessionRetention(env)`, with no clock.
 */
export function runPackagedRetentionSweep(manifest: Manifest, manifestPath: string, env: Record<string, string>,
  nowIso?: string): { ok: true; result: RetentionSweep } | { ok: false; error: string } {
  const app = realpathSync(process.env.RHYTHM_PACKAGED_APP ?? '');
  const apiRoot = path.join(app, 'Contents/Resources/api_server');
  const node = path.join(app, 'Contents/Resources/node/bin/node');
  const identity = JSON.parse(readFileSync(path.join(apiRoot, 'build-identity.json'), 'utf8')) as { sourceRevision: string };
  expect(identity.sourceRevision, 'retention job must come from the exact packaged revision').toBe(expectedRevision);
  const script = `
    const [apiRoot, dbPath, envJson, nowIso] = process.argv.slice(1);
    const Database = require(apiRoot + '/node_modules/better-sqlite3');
    const job = require(apiRoot + '/dist/jobs/session_retention_job.js');
    const db = new Database(dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    const args = [JSON.parse(envJson), db, dbPath];
    if (nowIso) args.push(new Date(nowIso));
    job.sweepSessionRetention(...args).then(
      (report) => { db.close(); process.stdout.write('\\nW2_RETENTION_RESULT ' + JSON.stringify({ report }) + '\\n'); },
      (error) => { db.close(); process.stdout.write('\\nW2_RETENTION_ERROR ' + JSON.stringify(String(error)) + '\\n'); });`;
  const output = execFileSync(node, ['-e', script, apiRoot, manifest.dbPath, JSON.stringify(env), nowIso ?? ''], {
    encoding: 'utf8', timeout: 60_000, cwd: path.join(manifest.fixtureRoot, 'home'),
    // Only fixture-scoped paths: the manifest re-isolates DB/XDG/log paths exactly as for the packaged API.
    env: { PATH: '/usr/bin:/bin', HOME: path.join(manifest.fixtureRoot, 'home'),
      RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath, NODE_ENV: 'production' },
  });
  const lines = output.split('\n').reverse();
  const failed = lines.find(item => item.startsWith('W2_RETENTION_ERROR '));
  if (failed) return { ok: false, error: JSON.parse(failed.slice('W2_RETENTION_ERROR '.length)) as string };
  const line = lines.find(item => item.startsWith('W2_RETENTION_RESULT '));
  expect(line, 'packaged retention job must report a result').toBeTruthy();
  return { ok: true, result: JSON.parse(line!.slice('W2_RETENTION_RESULT '.length)) as RetentionSweep };
}
