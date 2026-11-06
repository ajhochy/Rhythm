import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { createBodyHumanFixture, type BodyHumanFixture } from '../../__tests__/helpers/body_human_fixture';
vi.mock('../opencode_engine', () => ({ opencodeClient: { isReady: false, hasOwnedEngine: false,
  reloadConfig: vi.fn(async () => true), listSkills: vi.fn(async () => []) } }));
let db: Database.Database, previous: ReturnType<typeof setDb>, h: BodyHumanFixture;
beforeEach(async () => { db = new Database(':memory:'); runMigrations(db); previous = setDb(db); h = await createBodyHumanFixture(); });
afterEach(() => { h.dispose(); setDb(previous); db.close(); vi.restoreAllMocks(); });
it('BF01 a real terminal proposal SQL abort cannot strand changed target bytes without a durable body receipt', async () => {
  const skill = new AgentSkillsRepository().create({ title: 'terminal-body', body: 'STORED BEFORE', status: 'active' });
  const dir = join(h.managed, skill.title); mkdirSync(dir);
  const file = join(dir, 'SKILL.md'), original = '---\nname: terminal-body\ncustom_key: preserved\n---\n\nFILE BEFORE  \n';
  writeFileSync(file, original);
  const p = await h.persist({ kind: 'refine-skill', risk: 'high', title: 'Exact terminal receipt',
    targetRef: `skill:${skill.id}`, changeJson: JSON.stringify({ skillName: skill.title, priorBody: 'FILE BEFORE', revisedBody: 'AFTER\n' }) });
  const targetBefore = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skill.id);
  let reached = 0;
  db.function('terminal_body_abort_reached', () => { reached++; return 0; });
  db.exec(`CREATE TRIGGER abort_terminal_body BEFORE UPDATE OF status ON agent_org_proposals
    WHEN OLD.status='approved' AND NEW.status='applied'
    BEGIN SELECT terminal_body_abort_reached(); SELECT RAISE(ABORT,'controlled terminal body receipt abort'); END`);
  await expect(h.apply(p)).rejects.toThrow();
  expect(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skill.id)).toEqual(targetBefore);
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(reached).toBe(1);
  const current = (await h.proposals.findByIdAsync(p.id))!;
  expect(current.status).toBe('failed');
  expect(current.beforeSnapshotJson).toBeNull();
});
it('BF02 a terminal forward fault preserves a later human replacement and durably holds its original backup', async () => {
  const skill = new AgentSkillsRepository().create({ title: 'forward-held-body', body: 'STORED BEFORE', status: 'active' });
  const dir = join(h.managed, skill.title); mkdirSync(dir);
  const file = join(dir, 'SKILL.md'), original = '---\nname: forward-held-body\n---\nFILE BEFORE\n';
  writeFileSync(file, original); const identity = lstatSync(file);
  const p = await h.persist({ kind: 'refine-skill', risk: 'high', title: 'Exact held forward receipt',
    targetRef: `skill:${skill.id}`, changeJson: JSON.stringify({ skillName: skill.title, priorBody: 'FILE BEFORE', revisedBody: 'AFTER\n' }) });
  const before = db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skill.id);
  const replacement = '---\nname: forward-held-body\n---\nLATER HUMAN EDIT\n'; let reached = 0;
  const observed: string[] = [];
  db.function('terminal_body_human_edit', () => {
    reached++; observed.push(readFileSync(file, 'utf8')); writeFileSync(file, replacement); return 0;
  });
  db.exec(`CREATE TRIGGER abort_forward_with_human_edit BEFORE UPDATE OF status ON agent_org_proposals
    WHEN OLD.status='approved' AND NEW.status='applied'
    BEGIN SELECT terminal_body_human_edit(); SELECT RAISE(ABORT,'controlled forward replacement fault'); END`);
  await expect(h.apply(p)).rejects.toThrow();
  const current = (await h.proposals.findByIdAsync(p.id))!;
  expect(current.status).toBe('reconciliation-required');
  expect(reached).toBe(1); expect(observed).toEqual(['---\nname: forward-held-body\n---\nAFTER\n']);
  expect(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(skill.id)).toEqual(before);
  expect(readFileSync(file, 'utf8')).toBe(replacement);
  const snapshot = JSON.parse(current.beforeSnapshotJson!);
  expect(snapshot.bodyReceipt).toBeUndefined();
  expect(snapshot.bodyReconciliation).toMatchObject({ version: 1, phase: 'reconciliation-required' });
  const backups = readdirSync(dir).filter(name => /^\.rhythm-body-[0-9a-f-]+\.bytes$/.test(name));
  expect(backups).toHaveLength(1);
  const backup = join(dir, backups[0]), saved = lstatSync(backup);
  expect({ dev: saved.dev, ino: saved.ino }).toEqual({ dev: identity.dev, ino: identity.ino });
  expect(saved.nlink).toBe(1); expect(saved.isSymbolicLink()).toBe(false);
  expect(readFileSync(backup, 'utf8')).toBe(original);
});
