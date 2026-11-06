import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { writeAgentProfileFile, renderAgentProfileContents, agentProfileRenderInputs,
  readAgentProfileProjectionSnapshot, compareAndSetAgentProfileProjection, agentProfileProjectionBytesEquivalent } from '../services/opencode_agent_writer';
vi.mock('../services/opencode_engine', () => ({ opencodeClient: { reloadConfig: vi.fn(async () => undefined), isReady: false } }));
let db: Database.Database; let previous: Database.Database | null; let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'projection-cas-contract-')));
  vi.stubEnv('HOME', root); vi.stubEnv('RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', ''); vi.stubEnv('NODE_ENV', 'development'); vi.stubEnv('VITEST', '');
  mkdirSync(join(root, '.config', 'opencode', 'agents'), { recursive: true });
  db = new Database(':memory:'); runMigrations(db); previous = setDb(db);
});
afterEach(() => { setDb(previous); db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
// Regression caught: extracting a renderer must not alter the established
// canonical profile bytes or make a stale rollback snapshot an overwrite grant.
it.each([
  ['normal', {}], ['model', { modelProvider: 'synthetic', modelId: 'fixture-model' }],
  ['scope', { allowedSkillsJson: '["alpha"]', allowedMcpsJson: '["rhythm"]', corePermissionsJson: '{"read":"allow"}' }],
  ['manager', { isManager: true, allowedDelegatesJson: '[]' }],
] as const)('projection-c1-%s: fresh and existing renders exactly match the original writer for identical prior inputs', (name, extra) => {
  const config = new AgentConfigsRepository().insert({ id: `rollback-golden-${name}`, label: `Golden ${name}`, icon: 'x', systemPrompt: 'Canonical owned prompt', ...extra });
  const path = join(root, '.config', 'opencode', 'agents', `${config.id}.md`);
  const fresh = renderAgentProfileContents(config, null, agentProfileRenderInputs(config));
  expect(existsSync(path)).toBe(false); expect(writeAgentProfileFile(config)).toBe('written');
  expect(readFileSync(path, 'utf8')).toBe(fresh);
  console.info(JSON.stringify({ canonicalProfile: name, canonicalContext: 'fresh', sha256: createHash('sha256').update(fresh).digest('hex') }));
  const prior = fresh.replace('---\n', '---\n# retained custom comment\ncustom: keep\n');
  writeFileSync(path, prior);
  const existing = renderAgentProfileContents(config, prior, agentProfileRenderInputs(config));
  expect(readFileSync(path, 'utf8')).toBe(prior); expect(writeAgentProfileFile(config)).toBe('written');
  expect(readFileSync(path, 'utf8')).toBe(existing);
  console.info(JSON.stringify({ canonicalProfile: name, canonicalContext: 'existing', sha256: createHash('sha256').update(existing).digest('hex') }));
});
it('projection-c2: rendering restored prompt bytes has no filesystem effect', () => {
  const config = new AgentConfigsRepository().insert({ label: 'Read-only render', icon: 'x', systemPrompt: 'NEW' });
  expect(writeAgentProfileFile(config)).toBe('written'); const snapshot = readAgentProfileProjectionSnapshot(config.id);
  const old = Buffer.from(snapshot.file!.bytesBase64, 'base64').toString('utf8');
  const restored = { ...config, systemPrompt: 'OLD' }; const rendered = renderAgentProfileContents(restored, old, agentProfileRenderInputs(restored));
  expect(rendered).toContain('OLD'); expect(readFileSync(snapshot.path, 'utf8')).toBe(old);
});
it('projection-c4: exact current bytes without opaque authority cannot install any render', () => {
  const config = new AgentConfigsRepository().insert({ label: 'Exact render', icon: 'x', systemPrompt: 'NEW' });
  expect(writeAgentProfileFile(config)).toBe('written'); const snapshot = readAgentProfileProjectionSnapshot(config.id);
  const restored = { ...config, systemPrompt: 'OLD' }; const desired = renderAgentProfileContents(restored,
    Buffer.from(snapshot.file!.bytesBase64, 'base64').toString('utf8'), agentProfileRenderInputs(restored));
  expect(compareAndSetAgentProfileProjection(restored, snapshot, desired).status).toBe('conflict');
  expect(readFileSync(snapshot.path, 'utf8')).toBe(Buffer.from(snapshot.file!.bytesBase64, 'base64').toString('utf8')); expect(existsSync(snapshot.path)).toBe(true);
});


const options = 'options: {"skillAllowlist":{"skills":["alpha"]}}';
const permission = 'permission:\n  read: allow\n  task: deny';
const freshShape = `---\ndescription: Fixture\nmode: all\n${permission}\n${options}\ncustom: keep\n# keep this comment\n---\nBODY\n`;
const rewriteShape = `---\ndescription: Fixture\nmode: all\n${options}\n${permission}\ncustom: keep\n# keep this comment\n---\nBODY\n`;
it('projection-c5: only relocating the identical complete options line preserves canonical health', () => {
  expect(agentProfileProjectionBytesEquivalent(freshShape, freshShape)).toBe(true);
  expect(agentProfileProjectionBytesEquivalent(freshShape, rewriteShape)).toBe(true);
  expect(agentProfileProjectionBytesEquivalent(rewriteShape, freshShape)).toBe(true);
});
it.each([
  ['body', rewriteShape.replace('BODY', 'HUMAN BODY')],
  ['mode', rewriteShape.replace('mode: all', 'mode: subagent')],
  ['permission', rewriteShape.replace('read: allow', 'read: deny')],
  ['custom content', rewriteShape.replace('custom: keep', 'custom: changed')],
  ['comment', rewriteShape.replace('# keep this comment', '# changed comment')],
  ['options bytes', rewriteShape.replace('["alpha"]', '["beta"]')],
  ['duplicate options', rewriteShape.replace('custom: keep', `${options}\ncustom: keep`)],
  ['multiline options', rewriteShape.replace(options, 'options:\n  skillAllowlist: {"skills":["alpha"]}')],
  ['inside permission block', rewriteShape.replace(`${options}\n${permission}`, `permission:\n${options}\n  read: allow\n  task: deny`)],
] as const)('projection-c6-%s: compatibility rejects every non-options-position byte change', (_name, changed) => {
  expect(agentProfileProjectionBytesEquivalent(freshShape, changed)).toBe(false);
});
