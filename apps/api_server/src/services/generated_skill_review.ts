/** Unapplied exact generated-skill publication extension. See packet integration gates. */
import { createHash, randomUUID } from 'node:crypto';
import { load as loadYaml } from 'js-yaml';
import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { env } from '../config/env';
import { getDb } from '../database/db';
import { AppError } from '../errors/app_error';
import { agentOrgProposalFromJson, agentOrgProposalToJson, type AgentOrgProposal } from '../models/agent_org_proposal';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { scanContextContent } from '../security/context_scanner';
import { managedSkillsRoot, slugForSkillName } from './rhythm_managed_skills';
import { stripFrontmatterBlock } from './skill_frontmatter';
import { assertActiveOrgProposalApplicationContext, assertActiveOrgProposalTargetOwner, type ProposalApplyResult } from './org_proposal_apply_service';

export type GeneratedSkillIntent = 'create' | 'refine' | 'promote-legacy' | 'replace-legacy' | 'disable-legacy';
type Identity = { dev: number; ino: number; uid: number; mode: number };
type FrozenFile = Identity & { size: number; mtimeMs: number; ctimeMs: number; sha256: string; bytesBase64: string };
export type GeneratedSkillReview = {
  version: 1; intent: GeneratedSkillIntent; skillName: string; sourceSessionId: string; sourceOwnerUserId: number;
  expectedAbsent: boolean; description: string | null;
  targetSource: { sessionId: string; ownerUserId: number } | null;
  root: Identity & { path: string }; relativePath: string; expectedFile: FrozenFile | null;
  expectedSidecarJson: string | null; expectedPriorBody: string | null; reviewedFileBase64: string | null;
};
type CaptureInput = Pick<GeneratedSkillReview, 'intent' | 'skillName' | 'sourceSessionId' | 'sourceOwnerUserId'> & { body: string; description?: string | null };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const stable = (value: unknown): string => JSON.stringify(value, (_key, v) => v && !Array.isArray(v) && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
const conflict: (reason: string) => never = (reason) => { throw AppError.conflict(`Generated skill review conflict: ${reason}`); };
const identity = (stat: Stats): Identity => ({ dev: Number(stat.dev), ino: Number(stat.ino), uid: Number(stat.uid), mode: Number(stat.mode) });
const sameIdentity = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
function keys(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== 'object' || stable(Object.keys(value).sort()) !== stable([...names].sort())) conflict('closed schema required');
}
function present(path: string) {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function directory(path: string): Identity {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) conflict('directory custody changed');
  return identity(stat);
}
function file(path: string, allowedLinks = 1): FrozenFile | null {
  const before = present(path);
  if (!before) return null;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== allowedLinks || before.uid !== process.getuid?.() || before.size > 128_000) conflict('one owned regular file required');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!sameIdentity(identity(before), identity(opened))) conflict('file changed while opening');
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || !Buffer.from(bytes.toString('utf8')).equals(bytes)) conflict('file changed or is not UTF-8');
    return { ...identity(after), size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, sha256: digest(bytes), bytesBase64: bytes.toString('base64') };
  } finally { closeSync(fd); }
}
function rawSidecar(name: string): string | null {
  const rows = getDb().prepare('SELECT * FROM agent_skills WHERE title = ? COLLATE NOCASE').all(name) as Array<Record<string, unknown>>;
  if (rows.length > 1 || rows[0] && rows[0].title !== name) conflict('ambiguous exact metadata name');
  if (rows[0] && Object.values(rows[0]).some(value => value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value)))) conflict('metadata requires an exact supported scalar row');
  return rows[0] ? stable(rows[0]) : null;
}
function sourceOwner(sessionId: string, owner: number): void {
  if (!Number.isSafeInteger(owner) || owner <= 0 || new AgentSessionsRepository().findById(sessionId)?.ownerUserId !== owner) conflict('immutable source owner changed');
}
function rootNow(): GeneratedSkillReview['root'] {
  if (env.dbClient !== 'sqlite') throw new AppError(503, 'GENERATED_SKILL_UNAVAILABLE', 'Generated local skill publication requires the local workspace');
  const path = resolve(managedSkillsRoot());
  if (realpathSync(path) !== path) conflict('canonical managed root required');
  return { ...directory(path), path };
}
function locations(review: Pick<GeneratedSkillReview, 'root' | 'skillName' | 'intent'>) {
  if (!review.skillName || review.skillName.length > 120 || review.skillName !== review.skillName.trim() || /[\r\n\0]/.test(review.skillName)) conflict('exact safe skill name required');
  const slug = slugForSkillName(review.skillName);
  const managed = join(review.root.path, slug, 'SKILL.md');
  const source = review.intent.endsWith('-legacy') ? join(review.root.path, 'drafts', slug, 'SKILL.md') : managed;
  return { managed, source, relativePath: relative(review.root.path, source) };
}
function assertParents(root: string, path: string) {
  const rel = relative(root, dirname(path));
  if (rel === '..' || rel.startsWith(`..${sep}`)) conflict('target escaped root');
  let cursor = root;
  directory(cursor);
  for (const part of rel.split(sep).filter(Boolean)) { cursor = join(cursor, part); if (present(cursor)) directory(cursor); else break; }
}
function exactFrontmatter(raw: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) conflict('unparsed skill header requires explicit reconciliation');
  let parsed: unknown;
  try { parsed = loadYaml(match[1]); } catch { conflict('ambiguous skill YAML requires explicit reconciliation'); }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') conflict('skill header must be an object');
  const row = parsed as Record<string, unknown>;
  if (row.description !== undefined && typeof row.description !== 'string') conflict('existing description needs manual review');
  if (row.source_session !== undefined && (typeof row.source_session !== 'string' || !row.source_session.trim())) conflict('existing source provenance needs manual review');
  return { name: typeof row.name === 'string' ? row.name : undefined,
    description: typeof row.description === 'string' ? row.description : undefined,
    sourceSession: typeof row.source_session === 'string' ? row.source_session : undefined,
    status: typeof row.status === 'string' ? row.status : undefined };
}

/** No fuzzy resolver and no symlink traversal. Any duplicate exact/case-folded name refuses. */
function assertNoOtherName(root: string, name: string, allowedSource: string | null) {
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) conflict('skill catalog contains an unresolved symlink');
      if (entry.isDirectory()) { directory(path); walk(path); }
      else if (entry.name === 'SKILL.md' && path !== allowedSource) {
        const bytes = file(path);
        const found = bytes && exactFrontmatter(Buffer.from(bytes.bytesBase64, 'base64').toString('utf8')).name;
        if (found?.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US')) conflict('skill name already exists in the managed catalog');
      }
    }
  };
  walk(root);
}
function rendered(name: string, body: string, description?: string | null): Buffer {
  if (!body.trim() || body.length > 96_000) conflict('non-empty bounded reviewed body required');
  const scan = scanContextContent(body, `generated skill "${name}"`);
  if (scan.blocked) throw AppError.badRequest(scan.warning ?? 'Generated skill content was blocked');
  // Preserve the exact reviewed body. Existing manual writer normalization is not reused.
  const bytes = Buffer.from(`---\nname: ${JSON.stringify(name)}\n${description ? `description: ${JSON.stringify(description)}\n` : ''}---\n${body}`);
  if (scanContextContent(description ?? '', `generated skill description`).blocked || scanContextContent(bytes.toString('utf8'), `generated skill exact file`).blocked) throw AppError.badRequest('Generated skill metadata or rendered file was blocked');
  return bytes;
}
function reviewedBytes(name: string, body: string, description: string | null | undefined,
  intent: GeneratedSkillIntent, prior: FrozenFile | null): Buffer {
  // Rendering/scanning is common; a body-only refinement retains the exact prior header.
  const fresh = rendered(name, body, description);
  if (!prior) return fresh;
  const raw = Buffer.from(prior.bytesBase64, 'base64').toString('utf8');
  const stripped = stripFrontmatterBlock(raw);
  let header = raw.slice(0, raw.length - stripped.length);
  if (!header) conflict('existing exact skill header required');
  if (intent.endsWith('-legacy')) {
    if ((header.match(/^status:[^\r\n]*/gm) ?? []).length !== 1) conflict('one exact legacy status field required');
    header = header.replace(/^status:[^\r\n]*/m, 'status: active');
  }
  return Buffer.from(header + body);
}

/** Read only. The producer stores this closed manifest in the signed proposal bytes. */
export function captureGeneratedSkillReview(input: CaptureInput): GeneratedSkillReview {
  if (!['create', 'refine', 'promote-legacy', 'replace-legacy', 'disable-legacy'].includes(input.intent)) conflict('unknown action');
  const root = rootNow(); // Unsupported deployment refuses before any local DB lookup.
  sourceOwner(input.sourceSessionId, input.sourceOwnerUserId);
  const paths = locations({ ...input, root });
  assertParents(root.path, paths.source);
  const expectedFile = file(paths.source);
  if ((input.intent === 'create') !== (expectedFile === null)) conflict('source existence differs from action');
  if (input.intent === 'create' && present(dirname(paths.source))) conflict('creation directory already exists');
  if (input.intent.endsWith('-legacy')) {
    const frontmatter = exactFrontmatter(Buffer.from(expectedFile!.bytesBase64, 'base64').toString('utf8'));
    if (frontmatter.name !== input.skillName || frontmatter.sourceSession !== input.sourceSessionId) conflict('legacy source provenance differs');
  }
  assertNoOtherName(root.path, input.skillName, expectedFile ? paths.source : null);
  const expectedSidecarJson = rawSidecar(input.skillName);
  if (input.intent === 'create' && expectedSidecarJson !== null) conflict('creation metadata already exists');
  const prior = expectedFile ? stripFrontmatterBlock(Buffer.from(expectedFile.bytesBase64, 'base64').toString('utf8')) : null;
  const targetSessionId = expectedFile && exactFrontmatter(Buffer.from(expectedFile.bytesBase64, 'base64').toString('utf8')).sourceSession;
  const targetOwner = targetSessionId ? new AgentSessionsRepository().findById(targetSessionId)?.ownerUserId : null;
  if (targetSessionId && (targetOwner == null || targetOwner !== input.sourceOwnerUserId)) conflict('established target owner differs at capture');
  const targetSource = targetSessionId ? { sessionId: targetSessionId, ownerUserId: targetOwner! } : null;

  if (input.intent === 'promote-legacy' && prior!.trim() !== input.body.trim()) conflict('promotion must retain the reviewed legacy body');
  const body = input.body;
  const review: GeneratedSkillReview = { version: 1, intent: input.intent, skillName: input.skillName,
    sourceSessionId: input.sourceSessionId, sourceOwnerUserId: input.sourceOwnerUserId,
    targetSource, expectedAbsent: input.intent === 'create', description: expectedFile ? exactFrontmatter(Buffer.from(expectedFile.bytesBase64, 'base64').toString('utf8')).description ?? null : input.description ?? null,
    root, relativePath: paths.relativePath, expectedFile, expectedSidecarJson,
    expectedPriorBody: input.intent === 'refine' ? prior!.trim() : null,
    reviewedFileBase64: input.intent === 'disable-legacy' ? null : reviewedBytes(input.skillName, body, input.description, input.intent, expectedFile).toString('base64') };
  return review;
}
function admitted(proposal: AgentOrgProposal): { review: GeneratedSkillReview; paths: ReturnType<typeof locations>; body: string | null } {
  const change = JSON.parse(proposal.changeJson ?? '{}') as Record<string, unknown>;
  const review = change.generatedSkillReview as GeneratedSkillReview;
  const allowedChange = proposal.kind === 'refine-skill' ? ['skillName', 'priorBody', 'revisedBody', 'description', 'generatedSkillReview'] : ['rootCause', 'skillName', 'concreteFix', 'generatedSkillReview'];
  if (Object.keys(change).some(key => !allowedChange.includes(key))) conflict('undeclared change field');
  keys(review, ['version', 'intent', 'skillName', 'sourceSessionId', 'sourceOwnerUserId', 'targetSource', 'expectedAbsent', 'description', 'root', 'relativePath', 'expectedFile', 'expectedSidecarJson', 'expectedPriorBody', 'reviewedFileBase64']);
  if (review.version !== 1 || !['create', 'refine', 'promote-legacy', 'replace-legacy', 'disable-legacy'].includes(review.intent)) conflict('unknown action/version');
  if ((review.intent === 'refine') !== (proposal.kind === 'refine-skill') || review.intent !== 'refine' && (proposal.kind !== 'workflow-prompt-fix' || change.rootCause !== 'skill')) conflict('action/kind differs');
  if (review.expectedAbsent !== (review.intent === 'create') || review.description !== null && (typeof review.description !== 'string')) conflict('absence/description differs');
  if (review.intent === 'disable-legacy' && Object.prototype.hasOwnProperty.call(change, 'concreteFix')) conflict('disable has no replacement body');
  if (review.intent === 'refine' ? typeof review.expectedPriorBody !== 'string' : review.expectedPriorBody !== null) conflict('action preimage field differs');
  if (Object.prototype.hasOwnProperty.call(change, 'description') && change.description !== review.description) conflict('redundant description differs from reviewed metadata');
  if (proposal.ownerUserId !== review.sourceOwnerUserId || proposal.targetRef !== `skill:${review.skillName}` || change.skillName !== review.skillName) conflict('exact owner/name/target required');
  const provenance = JSON.parse(proposal.provenanceJson ?? '{}');
  if (provenance.source !== 'automatic-skill-review' || provenance.sourceSessionId !== review.sourceSessionId || provenance.humanReviewRequired !== true) conflict('source provenance differs');
  if (stable(rootNow()) !== stable(review.root)) conflict('managed root changed');
  sourceOwner(review.sourceSessionId, review.sourceOwnerUserId);
  const paths = locations(review);
  if (paths.relativePath !== review.relativePath) conflict('source path differs');
  assertParents(review.root.path, paths.source);
  if (stable(file(paths.source)) !== stable(review.expectedFile) || rawSidecar(review.skillName) !== review.expectedSidecarJson) conflict('file or metadata preimage changed');
  if ((review.intent === 'create') !== (review.expectedFile === null)) conflict('source existence differs');
  if (review.intent === 'create' && present(dirname(paths.managed))) conflict('creation directory already exists');
  assertNoOtherName(review.root.path, review.skillName, review.expectedFile ? paths.source : null);
  const prior = review.expectedFile ? Buffer.from(review.expectedFile.bytesBase64, 'base64').toString('utf8') : null;
  if (prior && exactFrontmatter(prior).name !== review.skillName) conflict('source frontmatter name differs');
  if (prior && review.description !== (exactFrontmatter(prior).description ?? null)) conflict('existing description differs from exact header');
  const targetSource = prior && exactFrontmatter(prior).sourceSession;
  if (review.targetSource !== null) keys(review.targetSource, ['sessionId', 'ownerUserId']);
  if (targetSource ? !review.targetSource || review.targetSource.sessionId !== targetSource || review.targetSource.ownerUserId !== review.sourceOwnerUserId : review.targetSource !== null) conflict('captured target source identity differs');

  if (targetSource) {
    const owner = new AgentSessionsRepository().findById(targetSource)?.ownerUserId;
    if (owner == null || owner !== review.targetSource!.ownerUserId) conflict('established target source owner differs');
  }
  if (review.intent.endsWith('-legacy') && targetSource !== review.sourceSessionId) conflict('legacy source session differs');
  if (review.intent === 'refine' && (typeof change.priorBody !== 'string' || review.expectedPriorBody !== change.priorBody || stripFrontmatterBlock(prior!).trim() !== change.priorBody)) conflict('body preimage differs');
  const body = review.reviewedFileBase64 === null ? null : stripFrontmatterBlock(strictDecodedUtf8(review.reviewedFileBase64));
  if (review.intent === 'disable-legacy' ? review.reviewedFileBase64 !== null : !body || !body.trim()) conflict('reviewed output differs from action');
  if (body !== null) {
    const bytes = Buffer.from(review.reviewedFileBase64!, 'base64');
    if (bytes.toString('base64') !== review.reviewedFileBase64 || bytes.length > 128_000 || exactFrontmatter(bytes.toString('utf8')).name !== review.skillName) conflict('invalid exact reviewed file');
    if (!bytes.equals(reviewedBytes(review.skillName, body, review.description, review.intent, review.expectedFile))) conflict('undeclared reviewed frontmatter');
    const expected = review.intent === 'refine' ? change.revisedBody : change.concreteFix;
    if (body !== expected || scanContextContent(body, `generated skill "${review.skillName}"`).blocked || scanContextContent(review.description ?? '', 'generated skill description').blocked || scanContextContent(bytes.toString('utf8'), 'generated skill exact file').blocked) conflict('reviewed body changed or blocked');
  }
  if (review.intent === 'promote-legacy' && body?.trim() !== stripFrontmatterBlock(prior!).trim()) conflict('promotion must retain the exact prior body semantics');
  const priorBody = prior === null ? null : stripFrontmatterBlock(prior);
  if ((priorBody?.length ?? 0) > GENERATED_SKILL_PREVIEW_LIMIT || (body?.length ?? 0) > GENERATED_SKILL_PREVIEW_LIMIT || (review.description?.length ?? 0) > GENERATED_SKILL_DESCRIPTION_LIMIT) conflict('full generated skill body/description requires explicit expanded human review');
  return { review, paths, body };
}
function strictDecodedUtf8(encoded: string): string {
  const bytes = Buffer.from(encoded, 'base64');
  const text = bytes.toString('utf8');
  if (bytes.toString('base64') !== encoded || !Buffer.from(text, 'utf8').equals(bytes)) conflict('canonical UTF-8 review bytes required');
  return text;
}

export const GENERATED_SKILL_PREVIEW_LIMIT = 12_000;
export const GENERATED_SKILL_DESCRIPTION_LIMIT = 1_000;
export function projectGeneratedSkillReview(proposal: AgentOrgProposal) {
  const invalid = { kind: 'generated-skill-review-v1', contentState: 'invalid', action: null,
    skillName: null, description: null, priorBody: null, reviewedBody: null, resultingStatus: null } as const;
  try {
    const change = JSON.parse(proposal.changeJson ?? '{}');
    const review = change.generatedSkillReview as GeneratedSkillReview;
    const allowedChange = proposal.kind === 'refine-skill' ? ['skillName', 'priorBody', 'revisedBody', 'description', 'generatedSkillReview'] : ['rootCause', 'skillName', 'concreteFix', 'generatedSkillReview'];
    if (Object.keys(change).some(key => !allowedChange.includes(key))) return invalid;
    keys(review, ['version', 'intent', 'skillName', 'sourceSessionId', 'sourceOwnerUserId', 'targetSource', 'expectedAbsent', 'description', 'root', 'relativePath', 'expectedFile', 'expectedSidecarJson', 'expectedPriorBody', 'reviewedFileBase64']);
    if (!review || review.version !== 1 || !['create', 'refine', 'promote-legacy', 'replace-legacy', 'disable-legacy'].includes(review.intent) ||
        typeof review.skillName !== 'string' || !review.skillName || review.skillName.length > 120 ||
        proposal.targetRef !== `skill:${review.skillName}` || proposal.ownerUserId !== review.sourceOwnerUserId) return invalid;
    if (review.intent !== 'disable-legacy' && review.reviewedFileBase64 === null) return invalid;
    if (review.expectedAbsent !== (review.intent === 'create') || (review.intent === 'create') !== (review.expectedFile === null) ||
        review.intent === 'disable-legacy' && (review.reviewedFileBase64 !== null || Object.prototype.hasOwnProperty.call(change, 'concreteFix'))) return invalid;
    if (review.expectedFile !== null) keys(review.expectedFile, ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeMs', 'ctimeMs', 'sha256', 'bytesBase64']);
    const provenance = JSON.parse(proposal.provenanceJson ?? '{}');
    if (provenance.source !== 'automatic-skill-review' || provenance.sourceSessionId !== review.sourceSessionId || provenance.humanReviewRequired !== true ||
        change.skillName !== review.skillName || !Number.isSafeInteger(review.sourceOwnerUserId) || review.sourceOwnerUserId <= 0 ||
        (review.intent === 'refine') !== (proposal.kind === 'refine-skill') ||
        review.intent !== 'refine' && (proposal.kind !== 'workflow-prompt-fix' || change.rootCause !== 'skill') ||
        Object.prototype.hasOwnProperty.call(change, 'description') && change.description !== review.description ||
        (review.intent === 'refine' ? typeof review.expectedPriorBody !== 'string' : review.expectedPriorBody !== null)) return invalid;
    const priorEncoded = review.expectedFile?.bytesBase64 ?? null;
    if (priorEncoded !== null && (typeof priorEncoded !== 'string' || priorEncoded.length > 180_000) ||
        review.reviewedFileBase64 !== null && (typeof review.reviewedFileBase64 !== 'string' || review.reviewedFileBase64.length > 180_000)) return invalid;
    const priorText = priorEncoded === null ? null : strictDecodedUtf8(priorEncoded);
    if (priorText !== null && review.description !== (exactFrontmatter(priorText).description ?? null)) return invalid;
    const headerSource = priorText === null ? undefined : exactFrontmatter(priorText).sourceSession;
    if (review.targetSource !== null) keys(review.targetSource, ['sessionId', 'ownerUserId']);
    if (headerSource ? !review.targetSource || review.targetSource.sessionId !== headerSource || review.targetSource.ownerUserId !== review.sourceOwnerUserId : review.targetSource !== null) return invalid;

    const priorBody = priorText === null ? null : stripFrontmatterBlock(priorText);
    const reviewedBody = review.reviewedFileBase64 === null ? null : stripFrontmatterBlock(strictDecodedUtf8(review.reviewedFileBase64));
    if (priorEncoded !== null && digest(Buffer.from(priorEncoded, 'base64')) !== review.expectedFile!.sha256) return invalid;
    if (review.intent === 'refine' && (change.priorBody !== review.expectedPriorBody || priorBody?.trim() !== change.priorBody)) return invalid;
    if (reviewedBody !== null) {
      const expectedBody = review.intent === 'refine' ? change.revisedBody : change.concreteFix;
      if (reviewedBody !== expectedBody || !reviewedBody.trim()) return invalid;
      let header = `---\nname: ${JSON.stringify(review.skillName)}\n${review.description ? `description: ${JSON.stringify(review.description)}\n` : ''}---\n`;
      if (priorText !== null) {
        header = priorText.slice(0, priorText.length - stripFrontmatterBlock(priorText).length);
        if (review.intent.endsWith('-legacy')) {
          if ((header.match(/^status:[^\r\n]*/gm) ?? []).length !== 1) return invalid;
          header = header.replace(/^status:[^\r\n]*/m, 'status: active');
        }
      }
      if (strictDecodedUtf8(review.reviewedFileBase64!) !== header + reviewedBody) return invalid;
      if (review.intent === 'promote-legacy' && reviewedBody.trim() !== priorBody?.trim()) return invalid;
    }

    if (review.description !== null && typeof review.description !== 'string') return invalid;
    const complete = (priorBody?.length ?? 0) <= GENERATED_SKILL_PREVIEW_LIMIT && (reviewedBody?.length ?? 0) <= GENERATED_SKILL_PREVIEW_LIMIT && (review.description?.length ?? 0) <= GENERATED_SKILL_DESCRIPTION_LIMIT;
    return { kind: 'generated-skill-review-v1', contentState: complete ? 'complete' : 'expansion-required',
      action: review.intent, skillName: review.skillName, description: complete ? review.description : null, descriptionLength: review.description?.length ?? 0, resultingStatus: review.intent === 'disable-legacy' ? 'disabled' : 'active',
      priorBody: complete ? priorBody : null, reviewedBody: complete ? reviewedBody : null,
      priorLength: priorBody?.length ?? 0, reviewedLength: reviewedBody?.length ?? 0 };
  } catch { return invalid; }
}

export function validateGeneratedSkillReview(proposal: AgentOrgProposal) {
  try { admitted(proposal); return { valid: true }; }
  catch (error) { if (error instanceof AppError) throw error; return { valid: false, reason: 'Generated skill review has malformed JSON/schema' }; }
}

/** This synchronous mutation helper is NEVER an authority factory. Its only caller is the
 * private central claimed-row applier scope, with the full generated marker still intact. */
export function applyGeneratedSkillReview(proposal: AgentOrgProposal): ProposalApplyResult {
  assertActiveOrgProposalApplicationContext(proposal);
  const { review, paths, body } = admitted(proposal);
  const db = getDb();
  if (db.inTransaction) conflict('publication requires its own immediate transaction');
  const durableRow = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id) as Record<string, unknown> | undefined;
  if (!durableRow || durableRow.status !== 'approved' || durableRow.revision !== proposal.revision ||
      durableRow.kind !== proposal.kind || durableRow.change_json !== proposal.changeJson ||
      durableRow.provenance_json !== proposal.provenanceJson || durableRow.target_ref !== proposal.targetRef ||
      durableRow.owner_user_id !== proposal.ownerUserId) conflict('exact durable claimed proposal differs');
  const durableRowJson = stable(durableRow);

  const targetSource = review.expectedFile && exactFrontmatter(Buffer.from(review.expectedFile.bytesBase64, 'base64').toString('utf8')).sourceSession;
  const assertTargetOwner = () => {
    if (!targetSource) return;
    const actualOwner = new AgentSessionsRepository().findById(targetSource)?.ownerUserId;
    if (actualOwner == null || actualOwner !== review.targetSource!.ownerUserId) conflict('established target source owner changed');
    assertActiveOrgProposalTargetOwner(proposal, actualOwner);
  };
  assertTargetOwner();
  const check = () => {
    assertActiveOrgProposalApplicationContext(proposal);
    if (getDb() !== db || stable(rootNow()) !== stable(review.root)) conflict('active publication context changed');
    if (stable(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(proposal.id)) !== durableRowJson) conflict('durable claim changed during publication');
    sourceOwner(review.sourceSessionId, review.sourceOwnerUserId);
    assertTargetOwner();
    assertParents(review.root.path, paths.source); assertParents(review.root.path, paths.managed);
  };
  const priorRow = review.expectedSidecarJson ? JSON.parse(review.expectedSidecarJson) as Record<string, unknown> : null;
  const nextBody = body ?? (priorRow ? priorRow.body : stripFrontmatterBlock(Buffer.from(review.expectedFile!.bytesBase64, 'base64').toString('utf8')));
  const stamp = new Date().toISOString();
  const blankRow = { id: randomUUID(), title: review.skillName, when_to_use: null,
    description: review.description, steps_json: null, tags_json: null, body: nextBody,
    confidence: 0, status: review.intent === 'disable-legacy' ? 'disabled' : 'active',
    source: 'generated-human-review', uses: 0, version: 1, applied_for_name: null,
    base_version: null, origin_location: null, is_external: 0, baseline_score: null,
    post_score: null, measure_reason: null, created_at: stamp, updated_at: stamp };
  const columns = (db.pragma('table_info(agent_skills)') as Array<{ name: string }>).map(row => row.name).sort();
  if (stable(columns) !== stable(Object.keys(blankRow).sort())) conflict('unsupported exact metadata schema');
  if (priorRow && priorRow.version !== null && (!Number.isSafeInteger(priorRow.version) || Number(priorRow.version) < 0)) conflict('invalid exact metadata version');
  if (priorRow && (typeof priorRow.id !== 'string' || !priorRow.id)) conflict('invalid exact metadata identity');
  const expectedSidecar: Record<string, unknown> = priorRow ? { ...priorRow, body: nextBody,
    status: review.intent === 'disable-legacy' ? 'disabled' : 'active',
    version: Number(priorRow.version ?? 1) + 1, updated_at: stamp } : blankRow;
  const expectedSidecarJson = stable(expectedSidecar);
  const archiveDir = join(review.root.path, '.generated-review-archive', randomUUID());
  const archive = join(archiveDir, 'source.skill-disabled');
  const stage = join(archiveDir, 'reviewed.snapshot');
  let claimed: FrozenFile | null = null;
  let sourceClaimed = false;
  let installed: FrozenFile | null = null;
  let committed = false;
  let mutationStarted = false;
  const restoreClaim = () => {
    if (!sourceClaimed || !present(archive)) return;
    // Exclusive restore never overwrites a file installed/edited by the human.
    try {
      check(); linkSync(archive, paths.source);
      // Remove only the verified extra archive link, never the restored source entry.
      const restored = file(paths.source, 2);
      const backup = file(archive, 2);
      if (claimed && restored && backup && sameIdentity(restored, claimed) && sameIdentity(backup, claimed) && restored.sha256 === claimed.sha256 && backup.sha256 === claimed.sha256) {
        check(); unlinkSync(archive); sourceClaimed = false;
      }
    } catch { /* Retain nonce archive for explicit reconciliation. */ }
  };
  try {
    const result = db.transaction(() => {
      check(); admitted(proposal);
      const archiveParent = dirname(archiveDir);
      if (!present(archiveParent)) { check(); mkdirSync(archiveParent, { mode: 0o700 }); }
      directory(archiveParent);
      check(); mkdirSync(archiveDir, { mode: 0o700 });
      const journal = { version: 1, action: review.intent, proposalId: proposal.id, proposalRevision: proposal.revision,
        sourceOwnerUserId: review.sourceOwnerUserId, review, phase: 'human-approved-before-file-claim' };
      check(); writeFileSync(join(archiveDir, 'operation.json'), JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
      if (review.expectedFile) {
        if (stable(file(paths.source)) !== stable(review.expectedFile)) conflict('source changed before claim');
        check(); renameSync(paths.source, archive);
        sourceClaimed = true; mutationStarted = true;
        claimed = file(archive);
        if (!claimed || !sameIdentity(claimed, review.expectedFile) || claimed.sha256 !== review.expectedFile.sha256 || claimed.mtimeMs !== review.expectedFile.mtimeMs) conflict('claimed source differs');
      }
      if (body !== null) {
        if (!present(dirname(paths.managed))) { check(); mkdirSync(dirname(paths.managed), { mode: 0o700 }); }
        directory(dirname(paths.managed));
        const bytes = Buffer.from(review.reviewedFileBase64!, 'base64');
        check(); const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
        const staged = file(stage)!;
        check(); linkSync(stage, paths.managed); // Complete bytes become discoverable atomically, exclusive destination.
        mutationStarted = true;
        const linked = file(paths.managed, 2);
        const stageNow = file(stage, 2);
        if (!linked || !stageNow || !sameIdentity(linked, staged) || !sameIdentity(stageNow, staged) || linked.sha256 !== staged.sha256 || stageNow.sha256 !== staged.sha256) conflict('staging custody changed');
        check(); unlinkSync(stage); // Only the nonce-owned staging link; target remains.
        const landed = file(paths.managed);
        if (!landed || landed.sha256 !== digest(bytes)) conflict('installed bytes differ');
        installed = landed;
      }
      check();
      if (rawSidecar(review.skillName) !== review.expectedSidecarJson) conflict('metadata changed at commit');
      check();
      if (priorRow) {
        const row = expectedSidecar as Record<string, unknown>;
        const updated = db.prepare('UPDATE agent_skills SET body=?,status=?,version=?,updated_at=? WHERE id=? AND version IS ?')
          .run(row.body, row.status, row.version, row.updated_at, row.id, priorRow.version);
        if (updated.changes !== 1) conflict('metadata CAS lost');
      } else {
        const names = Object.keys(blankRow);
        db.prepare(`INSERT INTO agent_skills (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
          .run(...names.map(key => (blankRow as Record<string, unknown>)[key]));
      }
      check();
      if (rawSidecar(review.skillName) !== expectedSidecarJson ||
          stable(db.prepare('SELECT * FROM agent_skills WHERE id=?').get(expectedSidecar.id)) !== expectedSidecarJson) conflict('metadata postimage differs from intended body/status/identity/revision');
      if (body === null ? present(paths.source) !== null : stable(file(paths.managed)) !== stable(installed)) conflict('file changed before metadata commit');
      const receipt = { version: 1, action: review.intent, outcome: 'committed', proposalId: proposal.id,
        proposalRevision: proposal.revision, skillName: review.skillName, sourceSessionId: review.sourceSessionId,
        sourceOwnerUserId: review.sourceOwnerUserId, targetSource: review.targetSource, root: review.root, sourceRelativePath: review.relativePath,
        priorFile: review.expectedFile, priorSidecarJson: review.expectedSidecarJson,
        appliedFile: installed, appliedSidecarJson: expectedSidecarJson,
        archiveRelativePath: claimed ? relative(review.root.path, archive) : null,
        implicitProfileGrant: false, projection: 'pending-engine-reload', compensation: 'not-needed' };
      check(); writeFileSync(join(archiveDir, 'prepared.json'), JSON.stringify({ ...receipt, outcome: 'prepared-before-sqlite-commit' }), { flag: 'wx', mode: 0o600 });
      return { measurable: false, beforeSnapshotJson: JSON.stringify({ generatedSkillPublication: receipt }) };
    }).immediate();
    committed = true;
    const committedFile = installed as FrozenFile | null;
    const archivedFile = claimed as FrozenFile | null;
    // The central caller persists this committed/pending receipt before invoking
    // the code-owned observer. It cannot be recreated from serialized input.
    return { ...result, confirmGeneratedSkillCatalog: async (applied, assertContext) => {
      const directory = homedir();
      try {
        assertContext();
        if (env.dbClient !== 'sqlite' || getDb() !== db || applied.id !== proposal.id || applied.status !== 'applied' ||
            applied.beforeSnapshotJson !== result.beforeSnapshotJson) conflict('pending publication receipt differs');
        // Derive from the actual approved raw row captured before target publication.
        // Only the real central terminalization fields and permitted passive outcome
        // rebase may differ. Unknown DB columns remain byte-for-byte constrained.
        const intendedPendingRaw = { ...durableRow, status: 'applied',
          decided_by_user_id: applied.decidedByUserId, before_snapshot_json: result.beforeSnapshotJson,
          change_json: proposal.changeJson, revision: applied.revision, updated_at: applied.updatedAt,
          outcome_status: applied.outcomeStatus ?? null };
        const intendedPendingModel = agentOrgProposalFromJson(Object.fromEntries(Object.entries(intendedPendingRaw).map(([key,value]) =>
          [key.replace(/_([a-z])/g, (_all,letter: string) => letter.toUpperCase()),value])));
        if (!Number.isSafeInteger(Number(durableRow.revision)) || !Number.isSafeInteger(applied.revision) || applied.revision <= Number(durableRow.revision) ||
            stable(agentOrgProposalToJson(applied)) !== stable(agentOrgProposalToJson(intendedPendingModel))) conflict('applied publication snapshot differs from the exact approved transition');
        const raw = db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(applied.id) as Record<string, unknown> | undefined;
        if (stable(raw) !== stable(intendedPendingRaw)) conflict('durable pending publication row differs from the exact approved transition');
        if (!raw || raw.status !== 'applied' || raw.revision !== applied.revision || raw.before_snapshot_json !== result.beforeSnapshotJson ||
            raw.owner_user_id !== proposal.ownerUserId || raw.decided_by_user_id !== applied.decidedByUserId ||
            raw.kind !== proposal.kind || raw.change_json !== proposal.changeJson || raw.provenance_json !== proposal.provenanceJson) {
          conflict('durable pending publication receipt differs');
        }
        const assertPostimage = () => {
          assertContext();
          if (env.dbClient !== 'sqlite' || getDb() !== db || homedir() !== directory || stable(rootNow()) !== stable(review.root)) conflict('publication observation context changed');
          if (stable(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(applied.id)) !== stable(raw)) conflict('publication row changed before catalog confirmation');
          sourceOwner(review.sourceSessionId, review.sourceOwnerUserId);
          if (targetSource) sourceOwner(targetSource, review.targetSource!.ownerUserId);
          assertParents(review.root.path, paths.source); assertParents(review.root.path, paths.managed);
          if (rawSidecar(review.skillName) !== expectedSidecarJson) conflict('committed metadata changed');
          if (body === null) {
            if (present(paths.source) || present(paths.managed) || stable(file(archive)) !== stable(archivedFile)) conflict('disabled source/archive changed');
          } else if (stable(file(paths.managed)) !== stable(committedFile) || paths.source !== paths.managed && present(paths.source)) {
            conflict('committed skill file changed');
          }
        };
        assertPostimage();
        const { opencodeClient } = await import('./opencode_engine');
        assertPostimage();
        if (!opencodeClient.hasOwnedEngine) return applied;
        const snapshot = await opencodeClient.reloadSkillsSnapshot(directory);
        assertPostimage();
        const assertEngineCurrent = () => {
          if (!opencodeClient.hasOwnedEngine || snapshot.generation !== opencodeClient.catalogGeneration || snapshot.directory !== directory) conflict('catalog belongs to a retired engine');
        };
        assertEngineCurrent();
        const matches = snapshot.skills.filter(row => row.name.toLowerCase() === review.skillName.toLowerCase());
        const committedText = committedFile ? Buffer.from(committedFile.bytesBase64, 'base64').toString('utf8') : null;
        const expectedBody = committedText === null ? null : stripFrontmatterBlock(committedText);
        const expectedDescription = committedText === null ? undefined : exactFrontmatter(committedText).description;
        if (body === null ? matches.length !== 0 : matches.length !== 1 || matches[0].name !== review.skillName ||
            matches[0].location !== paths.managed || matches[0].content !== expectedBody ||
            matches[0].description !== expectedDescription) conflict('engine catalog does not match the exact committed skill');
        const parsed = JSON.parse(result.beforeSnapshotJson!);
        const observation = { version: 1, generation: snapshot.generation, directory,
          observedAt: new Date().toISOString(), name: review.skillName,
          location: body === null ? null : paths.managed, contentSha256: expectedBody === null ? null : digest(Buffer.from(expectedBody)), absent: body === null };
        const beforeSnapshotJson = JSON.stringify({ ...parsed, generatedSkillPublication: {
          ...parsed.generatedSkillPublication, projection: 'engine-catalog-confirmed', catalog: observation } });
        const updatedAt = new Date().toISOString();
        const confirmed = db.transaction(() => {
          assertPostimage(); assertEngineCurrent();
          const expected = { ...raw, before_snapshot_json: beforeSnapshotJson, revision: applied.revision + 1, updated_at: updatedAt };
          const changed = db.prepare("UPDATE agent_org_proposals SET before_snapshot_json=?,revision=revision+1,updated_at=? WHERE id=? AND status='applied' AND revision=? AND before_snapshot_json=?")
            .run(beforeSnapshotJson, updatedAt, applied.id, applied.revision, result.beforeSnapshotJson);
          assertContext(); assertEngineCurrent();
          if (env.dbClient !== 'sqlite' || getDb() !== db || changed.changes !== 1 ||
              stable(db.prepare('SELECT * FROM agent_org_proposals WHERE id=?').get(applied.id)) !== stable(expected)) conflict('catalog receipt CAS changed');
          // Recheck target/source after SQL without requiring the prior receipt revision.
          sourceOwner(review.sourceSessionId, review.sourceOwnerUserId);
          if (targetSource) sourceOwner(targetSource, review.targetSource!.ownerUserId);
          assertParents(review.root.path, paths.source); assertParents(review.root.path, paths.managed);
          if (homedir() !== directory || stable(rootNow()) !== stable(review.root) || rawSidecar(review.skillName) !== expectedSidecarJson ||
              (body === null ? present(paths.source) !== null || present(paths.managed) !== null || stable(file(archive)) !== stable(archivedFile)
                : stable(file(paths.managed)) !== stable(committedFile) || paths.source !== paths.managed && present(paths.source) !== null)) conflict('catalog target changed at receipt commit');
          return { ...applied, beforeSnapshotJson, revision: applied.revision + 1, updatedAt };
        }).immediate();
        return confirmed;
      } catch (error) {
        // A transport/catalog mismatch leaves the already committed pending
        // receipt untouched. Permission failures remain observable to the caller.
        if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        return applied;
      }
    } };
  } catch (error) {
    // A changed durable sidecar can mean an ambiguous COMMIT: retain custody rather than undoing it.
    let compensatable = false;
    try { check(); compensatable = !committed && rawSidecar(review.skillName) === review.expectedSidecarJson; } catch { /* Retired authority performs no reads/cleanup through a replacement context. */ }
    if (compensatable) {
      // Claim-before-remove avoids deleting a later human replacement after a failed sidecar CAS.
      // The synchronous transaction callback assigns this; TS does not track its effects.
      const ownedInstalled = installed as FrozenFile | null;
      if (ownedInstalled && present(paths.managed)) {
        try {
          check();
          const failed = join(archiveDir, 'uncommitted-output.snapshot');
          renameSync(paths.managed, failed);
          let ownedOutput = false;
          try { const moved = file(failed); ownedOutput = !!moved && sameIdentity(moved, ownedInstalled) && moved.sha256 === ownedInstalled.sha256; } catch { /* An unverified replacement must be restored, not discarded. */ }
          if (!ownedOutput) {
            try { check(); linkSync(failed, paths.managed); } catch { /* Preserve both independent human custody paths. */ }
          }
        } catch { /* Retain all ambiguous bytes and truthful approved/failed state for explicit review. */ }
      }
      restoreClaim();
    }
    if (mutationStarted) {
      const unresolved = AppError.reconciliationRequired('Generated skill publication needs exact retained-custody review; no automatic retry or broad restore');
      Object.assign(unresolved, { generatedSkillPublicationRecovery: { version: 1, action: review.intent,
        outcome: 'unresolved-not-success', proposalId: proposal.id, proposalRevision: proposal.revision,
        skillName: review.skillName, sourceOwnerUserId: review.sourceOwnerUserId,
        sourceSessionId: review.sourceSessionId, targetSource: review.targetSource, priorFile: review.expectedFile,
        priorSidecarJson: review.expectedSidecarJson, attemptedPostimage: installed,
        archiveRelativePath: relative(review.root.path, archiveDir),
        compensation: compensatable ? 'attempted-exclusive-no-overwrite' : 'retained-context-or-commit-ambiguity' } });
      throw unresolved;
    }
    if (['EEXIST', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) conflict('filesystem changed before publication');
    throw error;
  }
}
