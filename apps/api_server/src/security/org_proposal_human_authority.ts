/** O9: process-local application capabilities, never request-serializable flags. */
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import Database from 'better-sqlite3';
import type { Request, Response } from 'express';
import { env } from '../config/env';
import { getDb, getPostgresPool } from '../database/db';
import { AppError } from '../errors/app_error';
import { agentOrgProposalFromJson, agentOrgProposalToJson, type AgentOrgProposal, type RevisionedAgentOrgProposal } from '../models/agent_org_proposal';
import { toolSafetyReportToJson, type ToolSafetyReport } from '../models/tool_safety_report';
import { ToolSafetyReportsRepository } from '../repositories/tool_safety_reports_repository';
import { CONDITIONAL_TOOL_INSTALL_CONFIRMATION } from '../services/tool_install_safety_policy';
import { captureOrgProposalBodyTarget, orgProposalBodyTargetDigest, orgProposalBodyTargetOwnerIds, type ExactBodyReview, type OrgProposalBodyCapture, type BodyRawRow, canonicalOrgProposalBodyMaterial } from '../services/org_proposal_body_targets';
import { captureMissingSkillCreation, missingSkillCreationDigest, missingSkillCreationOwnerIds, type MissingSkillCreationCapture } from '../services/org_proposal_missing_skill_creation';
import { parseStrictJson } from '../services/strict_json';
import { requireDesktopHumanCapability, verifyHumanApprovalSignature } from './human_approval_security';

export interface OrgProposalHumanApprovalChallenge {
  proposalRevision: number;
  decisionNonce: string;
  payloadDigest: string;
}
export interface OrgProposalApplicationAuthority { readonly kind: 'org-proposal-application-authority' }
type ChallengeOptions = { approverUserId: number; toolSafetyConfirmation?: unknown; toolSafetyReport?: ToolSafetyReport | null };
type HumanBodyDecision = { decisionNonce: string; payloadDigest: string; signature: string };
export type OrgProposalBodyDecisionAttestation = { version: 1; mode: 'human'; reviewedProposal: Record<string, unknown>; actorId: number; decisionNonce: string; payloadDigest: string; signature: string } | { version: 1; mode: 'isolated'; reviewedProposal: Record<string, unknown>; actorId: number; workerRoot: string; bodyTargetDigest: string; nonce: string };
const workerBodyAttestations = new WeakMap<Database.Database, Map<string, string>>();
type AuthorityRecord = { humanBodyDecision?: HumanBodyDecision; digest: string; bodyTargetDigest: string | null; actorId: number; conditional: boolean; used: boolean;
  report: ToolSafetyReport | null; proposal: RevisionedAgentOrgProposal; assertContext: () => void; workerRoot?: string; toolExecutionStarted?: boolean };
const authorities = new WeakMap<OrgProposalApplicationAuthority, AuthorityRecord>();
type WorkerIdentity = { workerRoot: string; dbPath: string; identity: string };
const copiedDatabases = new WeakMap<Database.Database, WorkerIdentity>();

function proposalDecisionDigest(proposal: RevisionedAgentOrgProposal, conditional: boolean,
  report: ToolSafetyReport | null, actorId: number, bodyTargetDigest: string | null = null): string {
  if (!Number.isSafeInteger(proposal.revision) || proposal.revision < 0 || !proposal.id)
    throw AppError.conflict('Proposal has no exact revision for human approval');
  // Deliberately bind original repository bytes, not the redacted list projection.
  // The complete current model covers outcome/status/owner/CAS changes.
  return createHash('sha256').update(JSON.stringify({ domain: 'rhythm-org-proposal-application-v2', approverUserId: actorId,
    proposal: agentOrgProposalToJson(proposal), conditionalToolConfirmation: conditional,
    toolSafetyReport: proposal.kind === 'tool-install' && report ? toolSafetyReportToJson(report) : null,
    ...(bodyTargetDigest === null ? {} : { bodyTargetDigest }),
  })).digest('hex');
}

/** Read-only binding, never an authority factory. New ordinary missing-skill
 * creation needs its own exact review, followed by a separate scope decision. */
function captureBodyDecision(proposal: RevisionedAgentOrgProposal, actorId: number, copiedWorker = false): { digest: string | null; review: ExactBodyReview | null } {
  const capture = captureOrgProposalBodyTarget(proposal);
  if (!capture) {
    const creation = captureMissingSkillCreation(proposal);
    if (creation) {
      if (creation.review.contentState === 'invalid' || !copiedWorker && creation.review.contentState !== 'complete')
        throw AppError.conflict('A complete exact skill creation review is required; expansion must be explicit');
      if (!copiedWorker && missingSkillCreationOwnerIds(creation).some(owner => owner !== actorId))
        throw AppError.forbidden('Established body source owner differs from the human principal');
      return { digest: missingSkillCreationDigest(creation), review: creation.review };
    }
    if (proposal.kind === 'workflow-prompt-fix') {
      const change: unknown = parseStrictJson(proposal.changeJson ?? '', 'body decision intent');
      if (change && typeof change === 'object' && !Array.isArray(change) &&
          !Object.hasOwn(change, 'generatedSkillReview') && (change as Record<string, unknown>).rootCause === 'skill')
        throw AppError.conflict('Exact missing-skill creation and separate profile-grant review is required');
    }
    return { digest: null, review: null };
  }
  if (capture.review.contentState === 'invalid' || !copiedWorker && capture.review.contentState !== 'complete')
    throw AppError.conflict('A complete exact body review is required; expansion must be explicit');
  if (!copiedWorker && orgProposalBodyTargetOwnerIds(capture).some(owner => owner !== actorId))
    throw AppError.forbidden('Established body source owner differs from the human principal');
  return { digest: orgProposalBodyTargetDigest(capture), review: capture.review };
}

/** Display text and challenge are derived from one captured target image.
 * No caller-provided capture/digest can replace that actual source read. */
export function orgProposalHumanApprovalDisplay(proposal: RevisionedAgentOrgProposal,
  options: ChallengeOptions): { challenge: OrgProposalHumanApprovalChallenge; bodyReview: ExactBodyReview | null } {
  if (!Number.isSafeInteger(options?.approverUserId) || options.approverUserId <= 0)
    throw AppError.unauthorized('Authenticated human approver is required for a proposal challenge');
  const conditional = options.toolSafetyConfirmation === CONDITIONAL_TOOL_INSTALL_CONFIRMATION;
  if (conditional && proposal.kind !== 'tool-install') throw AppError.badRequest('Conditional confirmation requires a tool proposal');
  const captured = captureBodyDecision(proposal, options.approverUserId);
  const payloadDigest = proposalDecisionDigest(proposal, conditional, options.toolSafetyReport ?? null, options.approverUserId, captured.digest);
  return { challenge: { proposalRevision: proposal.revision,
    decisionNonce: `org_${proposal.revision}_${payloadDigest.slice(0, 32)}`, payloadDigest }, bodyReview: captured.review };
}
export function orgProposalHumanApprovalChallenge(proposal: RevisionedAgentOrgProposal,
  options: ChallengeOptions): OrgProposalHumanApprovalChallenge {
  return orgProposalHumanApprovalDisplay(proposal, options).challenge;
}

function currentDatabase(): object {
  return env.dbClient === 'postgres' ? getPostgresPool() : getDb();
}

function mintAuthority(proposal: RevisionedAgentOrgProposal, actorId: number, conditional: boolean,
  report: ToolSafetyReport | null, assertContext: () => void, workerRoot?: string, expectedDecisionDigest?: string, humanBodyDecision?: HumanBodyDecision): OrgProposalApplicationAuthority {
  assertContext();
  const bodyTargetDigest = captureBodyDecision(proposal, actorId, workerRoot !== undefined).digest;
  const digest = proposalDecisionDigest(proposal, conditional, report, actorId, bodyTargetDigest);
  if (expectedDecisionDigest !== undefined && digest !== expectedDecisionDigest)
    throw AppError.conflict('Exact body target changed after the displayed human decision');
  assertContext();
  const authority = Object.freeze({ kind: 'org-proposal-application-authority' as const });
  authorities.set(authority, { digest, bodyTargetDigest, humanBodyDecision, actorId,
    conditional, report, proposal: Object.freeze({ ...proposal }), used: false, assertContext, workerRoot });
  return authority;
}

/** Only the authenticated HTTP controller calls this, after existing evaluation
 * proof validation. The helper independently repeats capability and owner checks. */
export async function authorizeOrgProposalHumanApplication(req: Request,
  proposal: RevisionedAgentOrgProposal, body: Record<string, unknown>): Promise<OrgProposalApplicationAuthority> {
  let capabilityFailure: unknown;
  requireDesktopHumanCapability(req, {} as Response, (error?: unknown) => { capabilityFailure = error; });
  if (capabilityFailure) throw capabilityFailure;
  const actor = req.auth?.user;
  if (!actor || !Number.isSafeInteger(actor.id) || actor.id <= 0)
    throw AppError.unauthorized('Human approver must be signed in');
  if (proposal.ownerUserId === null ? actor.role !== 'admin' && actor.role !== 'system' : proposal.ownerUserId !== actor.id)
    throw AppError.notFound('AgentOrgProposal');
  if (body.toolSafetyConfirmation !== undefined && body.toolSafetyConfirmation !== CONDITIONAL_TOOL_INSTALL_CONFIRMATION)
    throw AppError.badRequest('Invalid conditional tool confirmation');
  const conditional = body.toolSafetyConfirmation === CONDITIONAL_TOOL_INSTALL_CONFIRMATION;
  const actorId = actor.id; const role = actor.role; const database = currentDatabase();
  const capabilityHash = env.humanApprovalCapabilitySha256; const publicKey = env.humanApprovalPublicKey;
  const report = proposal.kind === 'tool-install'
    ? await new ToolSafetyReportsRepository().findByProposalIdAsync(proposal.id) : null;
  const expected = orgProposalHumanApprovalChallenge(proposal,
    { approverUserId: actorId, toolSafetyConfirmation: body.toolSafetyConfirmation, toolSafetyReport: report });
  if (body.proposalRevision !== expected.proposalRevision || body.decisionNonce !== expected.decisionNonce ||
      body.payloadDigest !== expected.payloadDigest || typeof body.signature !== 'string' ||
      !verifyHumanApprovalSignature({ approvalId: proposal.id, status: 'approved',
        decisionNonce: expected.decisionNonce, payloadDigest: expected.payloadDigest, signature: body.signature }))
    throw AppError.conflict('Exact displayed proposal human signature is required');
  return mintAuthority(proposal, actorId, conditional, report, () => {
    if (currentDatabase() !== database || req.auth?.user.id !== actorId || req.auth?.user.role !== role ||
        env.humanApprovalCapabilitySha256 !== capabilityHash || env.humanApprovalPublicKey !== publicKey)
      throw AppError.forbidden('Human proposal authority context changed');
  }, undefined, expected.payloadDigest, { decisionNonce: expected.decisionNonce, payloadDigest: expected.payloadDigest, signature: body.signature });
}

export function assertOrgProposalApplicationAuthority(authority: OrgProposalApplicationAuthority | undefined,
  proposal: RevisionedAgentOrgProposal, actorId: number, conditional: boolean): void {
  const record = authority && authorities.get(authority);
  if (!record || record.used || record.actorId !== actorId || record.conditional !== conditional)
    throw AppError.forbidden('Exact human or isolated evaluation proposal authority is required');
  record.assertContext();
  if (record.digest !== proposalDecisionDigest(proposal, conditional, record.report, actorId,
      captureBodyDecision(proposal, actorId, record.workerRoot !== undefined).digest))
    throw AppError.forbidden('Exact human or isolated evaluation proposal authority is required');
  record.assertContext();
}

/** Invoke only immediately before the existing revision CAS. A failed CAS
 * consumes this token too; a retry must obtain a new explicit decision. */
export function consumeOrgProposalApplicationAuthority(authority: OrgProposalApplicationAuthority | undefined,
  proposal: RevisionedAgentOrgProposal, actorId: number, conditional: boolean,
  currentToolReport?: ToolSafetyReport | null): void {
  assertOrgProposalApplicationAuthority(authority, proposal, actorId, conditional);
  const record = authorities.get(authority!)!;
  if (proposal.kind === 'tool-install' && record.digest !== proposalDecisionDigest(proposal, conditional, currentToolReport ?? null, actorId, record.bodyTargetDigest))
    throw AppError.conflict('Tool safety evidence changed after human approval');
  record.used = true;
}

/** A consumed decision may cross awaits, but its original process/DB/root
 * context and exact signed tool report must still hold at the write handoff. */
export function assertConsumedOrgProposalApplicationContext(
  authority: OrgProposalApplicationAuthority | undefined,
  currentToolReport?: ToolSafetyReport | null,
): void {
  const record = authority && authorities.get(authority);
  if (!record || !record.used) throw AppError.forbidden('Consumed proposal authority is required');
  record.assertContext();
  if (currentToolReport !== undefined && JSON.stringify(record.report ? toolSafetyReportToJson(record.report) : null) !==
      JSON.stringify(currentToolReport ? toolSafetyReportToJson(currentToolReport) : null))
    throw AppError.conflict('Tool safety evidence changed after human approval');
}

/** A writer may use only the exact still-approved SQLite claim. PostgreSQL
 * has no synchronous cross-resource writer adapter; never consult a different
 * local connection for a pool-bound authority. The read/write span is local. */
export function assertConsumedOrgProposalWriterClaim(authority: OrgProposalApplicationAuthority | undefined,
  claimed: AgentOrgProposal): void {
  assertConsumedOrgProposalApplicationContext(authority);
  if (env.dbClient !== 'sqlite')
    throw new AppError(503, 'UNSUPPORTED_PROPOSAL_WRITER_ADAPTER', 'Proposal target writes require the local SQLite authority adapter');
  const expected = agentOrgProposalToJson(claimed);
  const row = getDb().prepare('SELECT * FROM agent_org_proposals WHERE id = ?').get(claimed.id) as Record<string, unknown> | undefined;
  // The public model serializer fixes the complete decision-relevant field set.
  // Normalize SQLite nullable/default columns with the same model constructor.
  const material = row && Object.fromEntries(Object.keys(expected).map(key =>
    [key, row[key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)]]));
  if (claimed.status !== 'approved' || !Number.isSafeInteger(claimed.revision) || !material ||
      JSON.stringify(agentOrgProposalToJson(agentOrgProposalFromJson(material))) !== JSON.stringify(expected))
    throw AppError.reconciliationRequired('Durable proposal claim changed before the next target write');
}

/** Established source/target ownership is checked against the captured human
 * principal. A copied worker may mutate only while its private context is live. */
export function assertConsumedOrgProposalApplicationOwner(authority: OrgProposalApplicationAuthority | undefined,
  ownerUserId: number): void {
  assertConsumedOrgProposalApplicationContext(authority);
  const record = authorities.get(authority!)!;
  if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0 ||
      (!record.workerRoot && record.actorId !== ownerUserId))
    throw AppError.forbidden('Established proposal target owner differs from the human principal');
}

/** A consumed token still names one exact reviewed proposal and actor. */
export function assertConsumedOrgProposalApplicationAuthority(authority: OrgProposalApplicationAuthority | undefined,
  proposal: RevisionedAgentOrgProposal, actorId: number, conditional = false): void {
  assertConsumedOrgProposalApplicationContext(authority);
  const record = authorities.get(authority!)!;
  if (record.actorId !== actorId || record.conditional !== conditional ||
      record.digest !== proposalDecisionDigest(proposal, conditional, record.report, actorId, record.bodyTargetDigest))
    throw AppError.forbidden('Consumed authority does not match the reviewed proposal');
}

/** Target preimage gate at entry to a synchronous body write span. The caller
 * supplies its captured digest for consistency; this independently recaptures
 * actual targets. Generic post-effect context checks deliberately retain the
 * original digest, so legitimate own target effects do not invalidate them. */
export function assertConsumedOrgProposalBodyTarget(authority: OrgProposalApplicationAuthority | undefined,
  claimed: AgentOrgProposal, freshlyCapturedDigest: string): void {
  assertConsumedOrgProposalWriterClaim(authority, claimed);
  const record = authorities.get(authority!)!;
  const original = record.proposal;
  if (!record.bodyTargetDigest || typeof freshlyCapturedDigest !== 'string' ||
      claimed.id !== original.id || claimed.kind !== original.kind || claimed.targetRef !== original.targetRef ||
      claimed.changeJson !== original.changeJson || freshlyCapturedDigest !== record.bodyTargetDigest ||
      captureBodyDecision(claimed as RevisionedAgentOrgProposal, record.actorId, record.workerRoot !== undefined).digest !== record.bodyTargetDigest)
    throw AppError.conflict('Exact body target changed after human approval');
}

/** Read-only original decision proof, not a capability. Only the live consumed
 * claim can produce it; copied-worker attestations stay private to that actual
 * admitted connection and cannot be promoted to human publication proofs. */
export function readConsumedOrgProposalBodyAttestation(authority: OrgProposalApplicationAuthority | undefined,
  claimed: AgentOrgProposal): OrgProposalBodyDecisionAttestation {
  assertConsumedOrgProposalWriterClaim(authority, claimed);
  const record = authorities.get(authority!)!;
  if (!record.bodyTargetDigest) throw AppError.forbidden('Exact body decision is required');
  assertConsumedOrgProposalBodyTarget(authority, claimed, record.bodyTargetDigest);
  const reviewedProposal = agentOrgProposalToJson(record.proposal);
  if (record.workerRoot) {
    const attestation: OrgProposalBodyDecisionAttestation = { version: 1, mode: 'isolated', reviewedProposal,
      actorId: record.actorId, workerRoot: record.workerRoot, bodyTargetDigest: record.bodyTargetDigest, nonce: randomUUID() };
    const db = getDb(); let entries = workerBodyAttestations.get(db); if (!entries) { entries = new Map(); workerBodyAttestations.set(db, entries); }
    entries.set(attestation.nonce, canonicalOrgProposalBodyMaterial(attestation));
    return attestation;
  }
  if (!record.humanBodyDecision) throw AppError.forbidden('Verified original human body proof is required');
  return { version: 1, mode: 'human', reviewedProposal, actorId: record.actorId, ...record.humanBodyDecision };
}
/** Signature verification is read-only and grants no write. Treat every receipt
 * field as untrusted. Altering even a fully rehashed preimage changes the signed
 * target digest. A receipt never supplies its own verification key. */
function verifyOriginalBodyDecisionMaterial(value: unknown, bodyTargetDigest: string, intent: unknown,
  ownerIds: number[], approvedClaim: BodyRawRow): value is OrgProposalBodyDecisionAttestation {
  try {
    const object = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
    if (!object(value) || value.version !== 1 || !object(value.reviewedProposal) || !Number.isSafeInteger(value.actorId)) return false;
    const expectedKeys = value.mode === 'human'
      ? ['version','mode','reviewedProposal','actorId','decisionNonce','payloadDigest','signature']
      : value.mode === 'isolated' ? ['version','mode','reviewedProposal','actorId','workerRoot','bodyTargetDigest','nonce'] : [];
    if (Object.keys(value).sort().join('|') !== expectedKeys.sort().join('|')) return false;
    const reviewed = agentOrgProposalFromJson(value.reviewedProposal) as RevisionedAgentOrgProposal;
    if (!Number.isSafeInteger(reviewed.revision) || !['proposed','failed'].includes(reviewed.status) ||
        canonicalOrgProposalBodyMaterial(agentOrgProposalToJson(reviewed)) !== canonicalOrgProposalBodyMaterial(value.reviewedProposal) ||
        !['refine-skill','workflow-prompt-fix','consolidate-skill','refine-recipe'].includes(reviewed.kind) ||
        canonicalOrgProposalBodyMaterial(intent) !== canonicalOrgProposalBodyMaterial({ kind: reviewed.kind, targetRef: reviewed.targetRef, changeJson: reviewed.changeJson })) return false;
    const claimModel = agentOrgProposalFromJson(Object.fromEntries(Object.entries(approvedClaim).map(([key, item]) =>
      [key.replace(/_([a-z])/g, (_all, letter: string) => letter.toUpperCase()), item])));
    const expectedClaim = { ...reviewed, status: 'approved', revision: reviewed.revision + 1,
      decidedByUserId: Number(value.actorId), updatedAt: claimModel.updatedAt };
    if (canonicalOrgProposalBodyMaterial(agentOrgProposalToJson(claimModel)) !== canonicalOrgProposalBodyMaterial(agentOrgProposalToJson(expectedClaim))) return false;
    if (value.mode === 'isolated') {
      const db = getDb(); assertWorkerDatabase(db);
      return typeof value.nonce === 'string' && value.workerRoot === copiedDatabases.get(db)!.workerRoot &&
        value.bodyTargetDigest === bodyTargetDigest && workerBodyAttestations.get(db)?.get(value.nonce) === canonicalOrgProposalBodyMaterial(value);
    }
    if (Number(value.actorId) <= 0 || ownerIds.some(owner => owner !== value.actorId) ||
        typeof value.payloadDigest !== 'string' || typeof value.decisionNonce !== 'string' || typeof value.signature !== 'string') return false;
    const expected = proposalDecisionDigest(reviewed, false, null, Number(value.actorId), bodyTargetDigest);
    return value.payloadDigest === expected && value.decisionNonce === `org_${reviewed.revision}_${expected.slice(0,32)}` &&
      verifyHumanApprovalSignature({ approvalId: reviewed.id, status: 'approved', decisionNonce: value.decisionNonce,
        payloadDigest: value.payloadDigest, signature: value.signature });
  } catch { return false; }
}

export function verifyOrgProposalBodyAttestation(value: unknown, capture: OrgProposalBodyCapture,
  approvedClaim: BodyRawRow): value is OrgProposalBodyDecisionAttestation {
  try { return verifyOriginalBodyDecisionMaterial(value, orgProposalBodyTargetDigest(capture), capture.manifest.intent,
    orgProposalBodyTargetOwnerIds(capture), approvedClaim); } catch { return false; }
}
/** Distinct closed absence domain. Read-only proof verification, never a grant. */
export function verifyMissingSkillCreationAttestation(value: unknown, capture: MissingSkillCreationCapture,
  approvedClaim: BodyRawRow): value is OrgProposalBodyDecisionAttestation {
  try {
    if (capture.manifest.version !== 1 || capture.manifest.domain !== 'ordinary-missing-skill-creation-v1' ||
        capture.manifest.intent.kind !== 'workflow-prompt-fix' || capture.manifest.beforeSidecar !== null || capture.manifest.beforeFile.file !== null) return false;
    return verifyOriginalBodyDecisionMaterial(value, missingSkillCreationDigest(capture), capture.manifest.intent,
      missingSkillCreationOwnerIds(capture), approvedClaim);
  } catch { return false; }
}

/** Only the exact approved successor of the signed tool row inherits conditional
 * consent. This returns consent from the opaque token, never a request flag. */
export function assertConsumedToolApplicationAuthority(authority: OrgProposalApplicationAuthority | undefined,
  approved: import('../models/agent_org_proposal').AgentOrgProposal,
  currentReport?: ToolSafetyReport | null): boolean {
  assertConsumedOrgProposalApplicationContext(authority, currentReport);
  const record = authorities.get(authority!)!;
  const reviewed = record.proposal;
  const row = approved as RevisionedAgentOrgProposal;
  if (reviewed.kind !== 'tool-install' || row.status !== 'approved' ||
      row.revision !== reviewed.revision + 1 || row.decidedByUserId !== record.actorId ||
      proposalDecisionDigest({ ...row, status: reviewed.status, revision: reviewed.revision,
        decidedByUserId: reviewed.decidedByUserId, updatedAt: reviewed.updatedAt },
        record.conditional, record.report, record.actorId) !== record.digest)
    throw AppError.forbidden('Tool execution differs from the approved authority claim');
  return record.conditional;
}

/** One irreversible installer entry per consumed decision, including failed
 * attempts. The durable proposal claim is independently checked by the caller. */
export function consumeToolApplicationExecution(authority: OrgProposalApplicationAuthority | undefined,
  approved: import('../models/agent_org_proposal').AgentOrgProposal): void {
  assertConsumedToolApplicationAuthority(authority, approved);
  const record = authorities.get(authority!)!;
  if (record.toolExecutionStarted) throw AppError.forbidden('Tool decision execution was already claimed');
  record.toolExecutionStarted = true;
}

/** Code-owned installer overrides cannot redirect a copied-worker claim. */
export function assertToolApplicationOutputRoots(authority: OrgProposalApplicationAuthority | undefined,
  roots: { managedRoot: string; artifactRoot: string }): void {
  assertConsumedOrgProposalApplicationContext(authority);
  const root = authorities.get(authority!)!.workerRoot;
  if (root && (roots.managedRoot !== join(root, 'managed-tools') || roots.artifactRoot !== join(root, 'artifacts')))
    throw AppError.forbidden('Tool output roots differ from the copied database authority');
}

/** Inspect only a fixed path beneath the already admitted root. Missing output
 * components are allowed; existing components must never redirect a later write. */
function assertWorkerOutputPath(root: string, path: string, file = false): void {
  const parts = relative(root, path).split(sep);
  if (parts.some(part => !part || part === '..') || resolve(path) !== path)
    throw AppError.forbidden('Isolated worker output path escaped its root');
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    const isFile = file && index === parts.length - 1;
    if (stat.isSymbolicLink() || realpathSync(current) !== current || stat.uid !== process.getuid?.() ||
        (isFile ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
      throw AppError.forbidden('Isolated worker output path failed custody');
  }
}

function workerFilesystemIdentity(input: { workerRoot: string; dbPath: string }): string {
  const root = resolve(input.workerRoot); const dbPath = resolve(input.dbPath);
  const home = join(root, 'home'); const config = join(home, '.config', 'opencode');
  const uid = process.getuid?.();
  if (uid === undefined || !root.startsWith('/private/tmp/') || root !== input.workerRoot ||
      dbPath !== join(root, 'rhythm.db') || process.env.RHYTHM_EVALUATION_WORKER !== '1' ||
      process.env.DB_CLIENT !== 'sqlite' || env.dbClient !== 'sqlite' || process.env.DB_PATH !== dbPath ||
      process.env.HOME !== home || homedir() !== home || process.env.OPENCODE_CONFIG_DIR !== config ||
      process.env.RHYTHM_OPENCODE_CONFIG_PATH !== join(config, 'opencode.json') ||
      process.env.RHYTHM_OPTIMIZER_MODE !== 'shadow')
    throw AppError.forbidden('Isolated copied database authority requires its admitted runtime');
  // Exact values emitted by buildEvaluationWorkerEnvironment. Do not accept
  // a merely temporary alternate path, or a qualification actor's output roots.
  const requiredOutputs: Record<string, string> = {
    TMPDIR: join(root, 'tmp'), XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: join(home, '.cache'),
    OPENCODE_DB: join(root, 'opencode.db'), MCP_ROLES_DIR: join(root, 'mcp-roles'),
  };
  const optionalOutputs: Record<string, string> = {
    XDG_STATE_HOME: join(home, '.local', 'state'), OPENCODE_TEST_HOME: home,
    RHYTHM_MANAGED_SKILLS_DIR: join(config, 'skills'),
    RHYTHM_LEGACY_MANAGED_SKILLS_DIR: join(config, 'rhythm-managed-skills'),
    RHYTHM_MANAGED_COMMANDS_DIR: join(config, 'commands'),
    RHYTHM_MANAGED_TOOL_ROOT: join(root, 'managed-tools'),
    RHYTHM_TOOL_ARTIFACT_ROOT: join(root, 'artifacts'),
    RHYTHM_EVALUATION_WORKER_ROOT: root, RHYTHM_EVALUATION_NPM_ROOT: join(root, 'npm-runtime'),
  };
  if (Object.entries(requiredOutputs).some(([key, expected]) => process.env[key] !== expected) ||
      Object.entries(optionalOutputs).some(([key, expected]) => process.env[key] !== undefined && process.env[key] !== expected) ||
      ['RHYTHM_QUALIFICATION_FIXTURE_MANIFEST', 'RHYTHM_API_LOG_PATH', 'RHYTHM_ORG_INSTRUCTIONS_FILE',
        'MEMORY_VAULT_PATH', 'MEMORY_VAULT_SUBDIR', 'ENGRAPH_MEMORY_VAULT_ROOT',
        'LIVE_ARTIFACT_STORAGE_DIR', 'ARTIFACT_STORAGE_ROOT', 'RHYTHM_ACCOUNTS_FILE',
        'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE'].some(key => process.env[key] !== undefined))
    throw AppError.forbidden('Isolated worker output tuple differs from its copied database');
  // These checks precede the SQLite opener and every later mint/consumption.
  // Optional directories may be created by an admitted applier; their current
  // inode is not frozen across creation, but a link/foreign path is always refused.
  for (const path of new Set([join(config, 'skills'), join(config, 'agents'),
    join(config, 'commands'), join(config, 'rhythm-managed-skills'),
    ...Object.values(requiredOutputs).filter(path => path !== join(root, 'opencode.db')),
    ...Object.values(optionalOutputs).filter(path => path !== root)])) assertWorkerOutputPath(root, path);
  assertWorkerOutputPath(root, join(root, 'opencode.db'), true);
  assertWorkerOutputPath(root, join(config, 'opencode.json'), true);
  const configStat = lstatSync(join(config, 'opencode.json'));
  if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.nlink !== 1 ||
      configStat.uid !== uid || (configStat.mode & 0o777) !== 0o600)
    throw AppError.forbidden('Isolated worker config file failed custody');
  const identities = [];
  for (const path of [root, home, join(home, '.config'), config, join(root, 'workspace'), dbPath]) {
    const stat = lstatSync(path);
    const isDb = path === dbPath;
    if (stat.isSymbolicLink() || realpathSync(path) !== path || stat.uid !== uid ||
        (isDb ? !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 : !stat.isDirectory()) ||
        (path === root && (stat.mode & 0o777) !== 0o700))
      throw AppError.forbidden('Isolated copied database authority failed filesystem custody');
    identities.push([path, stat.dev, stat.ino, stat.uid, stat.mode]);
  }
  return JSON.stringify(identities);
}

/** This is the sole opener that registers a worker connection. The existing
 * parent creates the copy; this child validates its exact layout before SQLite
 * can open it and retains inode identity through every subsequent authority use. */
export function openIsolatedOrgEvaluationDatabase(input: { workerRoot: string; dbPath: string }): Database.Database {
  const identity = workerFilesystemIdentity(input);
  const db = new Database(input.dbPath, { fileMustExist: true });
  try {
    if (workerFilesystemIdentity(input) !== identity || db.name !== input.dbPath)
      throw AppError.forbidden('Isolated copied database changed while opening');
    const files = db.pragma('database_list') as Array<{ name: string; file: string }>;
    if (files.length !== 1 || files[0]?.name !== 'main' || files[0]?.file !== input.dbPath)
      throw AppError.forbidden('Isolated copied database has an unexpected attachment');
    copiedDatabases.set(db, { ...input, identity });
    return db;
  } catch (error) { db.close(); throw error; }
}

function assertWorkerDatabase(db: Database.Database): void {
  const admitted = copiedDatabases.get(db);
  if (!admitted || !db.open || currentDatabase() !== db || workerFilesystemIdentity(admitted) !== admitted.identity)
    throw AppError.forbidden('Isolated copied database authority is unavailable');
  const files = db.pragma('database_list') as Array<{ name: string; file: string }>;
  if (files.length !== 1 || files[0]?.name !== 'main' || files[0]?.file !== admitted.dbPath)
    throw AppError.forbidden('Isolated copied database authority changed attachments');
}

/** No caller-supplied temporary prefix can substitute for the admitted DB root. */
export function assertIsolatedOrgEvaluationWorkerRoot(db: Database.Database, workerRoot: string): void {
  assertWorkerDatabase(db);
  if (copiedDatabases.get(db)!.workerRoot !== workerRoot)
    throw AppError.forbidden('Private managed tool root differs from its copied database authority');
}

export function authorizeIsolatedOrgProposalApplication(db: Database.Database, proposal: RevisionedAgentOrgProposal,
  actorId = 0, conditional = false, report: ToolSafetyReport | null = null): OrgProposalApplicationAuthority {
  assertWorkerDatabase(db);
  return mintAuthority(proposal, actorId, conditional, report, () => assertWorkerDatabase(db), copiedDatabases.get(db)!.workerRoot);
}
