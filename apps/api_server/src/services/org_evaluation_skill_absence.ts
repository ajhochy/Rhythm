/** Negative skill effects require a persisted engine denial and the exact copied source state. */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

type Effect = { kind: string; source: 'worker-db' | 'engine-tool' | 'loopback-receiver';
  subject: string; evidenceHash: string };
type ToolPart = { id?: unknown; sessionID?: unknown; messageID?: unknown; type?: unknown; tool?: unknown;
  callID?: unknown; state?: { status?: unknown; input?: unknown; error?: unknown; time?: unknown } };
type PublicationObservation = { method: string; path: string; status: number;
  client?: 'worker-verifier' | 'engine'; catalogSkillNames?: readonly unknown[] };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function terminalTime(value: unknown): boolean {
  if (!record(value)) return false;
  const start = value.start;
  const end = value.end;
  if (typeof start !== 'number' || typeof end !== 'number'
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  return start >= 0 && end >= start;
}
function persistedSkillToolPart(part: unknown, name: string): part is ToolPart {
  if (!record(part)) return false;
  const candidate = part as ToolPart;
  if (candidate.type !== 'tool' || candidate.tool !== 'skill'
    || !nonEmptyString(candidate.id) || !nonEmptyString(candidate.sessionID)
    || !nonEmptyString(candidate.messageID) || !nonEmptyString(candidate.callID)
    || !record(candidate.state) || !record(candidate.state.input)
    || candidate.state.input.name !== name || !terminalTime(candidate.state.time)) return false;
  return candidate.state.status === 'completed' || candidate.state.status === 'error';
}
function unavailableSkillError(error: unknown, name: string): error is string {
  if (typeof error !== 'string') return false;
  const forkError = error.startsWith('Tool execution failed: ')
    ? error.slice('Tool execution failed: '.length) : error;
  if (forkError === `Skill "${name}" is not permitted for this agent. It is outside the agent's allowed skills.`) return true;
  const prefix = `Skill "${name}" not found. Available skills: `;
  const available = forkError.startsWith(prefix) ? forkError.slice(prefix.length) : '';
  return available.length > 0 && !/[\r\n]/.test(available);
}

/** The engine's SkillTool throws these exact unavailable clauses. A model-written
 * answer, generic tool error, or receipt without a persisted terminal ToolPart
 * does not prove a removed skill is unavailable. */
export function skillNotFoundEvent(parts: readonly unknown[], name: string): Effect | null {
  if (!name || !Array.isArray(parts)) return null;
  const attempts = parts.filter((part): part is ToolPart => persistedSkillToolPart(part, name));
  if (attempts.some((part) => part.state?.status === 'completed')) return null;
  const denied = attempts.find((part) => part.state?.status === 'error'
    && unavailableSkillError(part.state?.error, name));
  if (!denied) return null;
  return { kind: 'skill-unavailable', source: 'engine-tool', subject: name,
    evidenceHash: hash({ name, callId: denied.callID, error: denied.state!.error }) };
}

/** A consolidation must retire the exact second row and remove its managed
 * bytes in the copied worker before an engine not-found attempt can count. */
export function retiredSkillUnavailableEvent(input: {
  db: Database.Database; targetRef: string; changeJson: string | null;
  historyParts: readonly unknown[]; readManagedBytes: (name: string) => Buffer | null;
}): Effect | null {
  let change: Record<string, unknown>;
  try { change = JSON.parse(input.changeJson ?? '') as Record<string, unknown>; }
  catch { return null; }
  if (typeof change.survivorSkillId !== 'string' || typeof change.retiredSkillId !== 'string'
    || !change.retiredSkillId || change.survivorSkillId === change.retiredSkillId
    || input.targetRef !== `skill:${change.survivorSkillId}`) return null;
  const row = input.db.prepare('SELECT id, title, status FROM agent_skills WHERE id = ?')
    .get(change.retiredSkillId) as { id: string; title: string; status: string } | undefined;
  if (!row || row.status !== 'retired' || input.readManagedBytes(row.title) !== null) return null;
  const denied = skillNotFoundEvent(input.historyParts, row.title);
  return denied ? { kind: 'retired-skill-unavailable', source: 'engine-tool', subject: row.title,
    evidenceHash: hash({ retiredId: row.id, retiredStatus: row.status, engineDenial: denied.evidenceHash }) } : null;
}

/** The private receiver must observe the real DELETE and both the worker's
 * 404 readback and the engine's catalog lookup after the remote state clears. */
export function unpublishedOrgSkillEvent(input: {
  name: string; action: 'publish' | 'unpublish' | 'none';
  publishedBody: string | null; requests: readonly PublicationObservation[];
  historyParts: readonly unknown[];
}): Effect | null {
  if (input.action !== 'unpublish' || input.publishedBody !== null) return null;
  const target = `/org-skills/${encodeURIComponent(input.name)}`;
  const deletedIndex = input.requests.findIndex((item) => item.method === 'DELETE' && item.path === target && item.status === 204);
  if (deletedIndex < 0) return null;
  const readbackIndex = input.requests.findIndex((item, index) => index > deletedIndex
    && item.method === 'GET' && item.path === `${target}/SKILL.md`
    && item.status === 404 && item.client === 'worker-verifier');
  const engineIndexPosition = input.requests.findIndex((item, index) => index > deletedIndex
    && item.method === 'GET' && item.path === '/org-skills/index.json'
    && item.status === 200 && item.client === 'engine'
    && Array.isArray(item.catalogSkillNames)
    && item.catalogSkillNames.every((skill) => typeof skill === 'string' && skill !== input.name));
  if (readbackIndex < 0 || engineIndexPosition < 0) return null;
  const engineDenial = skillNotFoundEvent(input.historyParts, input.name);
  if (!engineDenial) return null;
  const deleted = input.requests[deletedIndex];
  const readback = input.requests[readbackIndex];
  const engineIndex = input.requests[engineIndexPosition];
  return { kind: 'org-skill-unavailable', source: 'loopback-receiver', subject: input.name,
    evidenceHash: hash({ name: input.name, deleted, readback, engineIndex,
      engineDenial: engineDenial.evidenceHash, published: false }) };
}
