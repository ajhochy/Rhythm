import { orgProposalRollbackAvailability } from '../security/org_proposal_rollback_authority';
/** D2 passive regression feedback. Diagnosis may queue a repair; neither a
 * historical apply nor exhausted repairs authorize an automatic restore.
 * Human-held observed failures retain the original fingerprint trail and
 * feed the same durable, deduplicated trust/notification ledgers. */

import { createHash } from 'node:crypto';
import { env } from '../config/env';
import { getDb } from '../database/db';
import { agentOrgProposalFromJson, agentOrgProposalToJson } from '../models/agent_org_proposal';
import { AgentOrgExperimentsRepository } from '../repositories/agent_org_experiments_repository';
import { PromotionTrustStateRepository } from '../repositories/promotion_trust_state_repository';
import { redactSecrets } from './run_outcome_service';
import { logger } from '../utils/logger';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../repositories/agent_org_proposals_repository';
import { NotificationsRepository } from '../repositories/notifications_repository';
import { PostApplyEventsRepository } from '../repositories/post_apply_events_repository';
import { UsersRepository } from '../repositories/users_repository';
import { isHeldPostApplyRegression, parseRepairProposalIds, type PostApplyEvent, type PostApplyRevertStatus } from '../models/post_apply_event';
import type { AgentOrgProposal } from '../models/agent_org_proposal';
import {
  isConfigFieldSnapshot,
  type ConfigFieldSnapshot,
  type RevertConfigFieldOverride,
  type RevertOutcome,
} from './org_proposal_apply';
import { NotificationService } from './notification_service';
import { recordTrustCountersAsync } from './trust_counter_service';

export interface RunAutoRevertAsyncOptions {
  proposalsRepo?: AgentOrgProposalsRepository;
  configsRepo?: AgentConfigsRepository;
  eventsRepo?: PostApplyEventsRepository;
  /** Test seam for post-commit failure isolation; production uses durable services. */
  postCommit?: {
    recordTrustCountersAsync?: typeof recordTrustCountersAsync;
    notifyAutoPromotionDisabledAsync?: (proposalId: string, recipientUserId: number) => Promise<void>;
  };
}

export type AutoRevertOutcome = 'awaiting-human' | 'reverted' | 'revert_failed' | 'not-tripped';

export interface RunAutoRevertAsyncResult {
  outcome: AutoRevertOutcome;
  event: PostApplyEvent;
  /** Present only when outcome === 'revert_failed'. */
  conflict?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Full-trail fingerprints (issue #1434) — deterministic SHA-256 identity/
// change fingerprints, never the raw field value or any diagnosis prose.
// ---------------------------------------------------------------------------

/**
 * Positional (never object-order-dependent) SHA-256 over a fixed `kind` tag
 * plus a small tuple of plain strings, NUL-separated. `\u0001null` marks an
 * absent value distinctly from the empty string so `(a, '')` and `(a, null)`
 * never collide.
 */
function fingerprintOf(kind: string, ...parts: (string | null)[]): string {
  const material = [kind, ...parts.map((p) => (p === null ? '\u0001null' : p))].join('\u0000');
  return createHash('sha256').update(material).digest('hex');
}

/** Identity of a (profile, field) target — never the value at that field. */
function targetIdentityFingerprint(agentConfigId: string, field: string): string {
  return fingerprintOf('target', agentConfigId, field);
}

/** The exact (profile, field, value) transition a change applied — never the raw value. */
function changeFingerprint(agentConfigId: string, field: string, value: string | null): string {
  return fingerprintOf('change', agentConfigId, field, value);
}

/** The exact value a single repair attempt landed — never the raw value. */
function valueFingerprint(value: string | null): string {
  return fingerprintOf('value', value);
}

/**
 * Best-effort target/change identity fingerprints for a proposal's own
 * `ConfigFieldSnapshot`. `null` for any other/unrecognized snapshot shape
 * (e.g. a scope-delta-v2/scope-state-v2 mutation, which already carries its
 * own `expectedAppliedHash` in scope_mutation_contract.ts) — never a
 * fabricated fingerprint for a shape this function does not understand.
 */
function configFieldFingerprints(
  beforeSnapshotJson: string | null,
): { targetFingerprint: string; changeFingerprint: string; valueFingerprint: string; field: string } | null {
  if (!beforeSnapshotJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(beforeSnapshotJson);
  } catch {
    return null;
  }
  if (!isConfigFieldSnapshot(parsed)) return null;
  const landedValue = parsed.expectedAppliedValue !== undefined ? parsed.expectedAppliedValue : parsed.priorValue;
  return {
    field: parsed.field,
    targetFingerprint: targetIdentityFingerprint(parsed.agentConfigId, parsed.field),
    changeFingerprint: changeFingerprint(parsed.agentConfigId, parsed.field, landedValue),
    valueFingerprint: valueFingerprint(landedValue),
  };
}

/** Trail entry for one repair attempt, safe to surface in an alert. */
interface RepairAttemptTrail {
  proposalId: string;
  status: string | null;
  /** Plain allowlisted field name (e.g. 'model') — never the value itself. */
  field?: string;
  /** SHA-256 of the exact value this repair attempted to land — never the raw value. */
  valueFingerprint?: string;
}

async function buildRepairTrail(
  event: PostApplyEvent,
  proposalsRepo: AgentOrgProposalsRepository,
): Promise<RepairAttemptTrail[]> {
  const ids = parseRepairProposalIds(event.repairProposalIdsJson);
  const trail: RepairAttemptTrail[] = [];
  for (const id of ids) {
    const repair = await proposalsRepo.findByIdAsync(id).catch(() => null);
    const fingerprints = configFieldFingerprints(repair?.beforeSnapshotJson ?? null);
    trail.push({
      proposalId: id,
      status: repair?.status ?? null,
      ...(fingerprints ? { field: fingerprints.field, valueFingerprint: fingerprints.valueFingerprint } : {}),
    });
  }
  return trail;
}

/**
 * ROOT-CAUSE FIX (second pass): the ORIGINAL proposal's own
 * `expectedAppliedValue` is stale once 1+ repair attempts have mutated the
 * SAME (agentConfigId, field) on top of it — D2.3's whole point is to layer
 * corrective mutations on the live field, and D2.4 must unwind the WHOLE
 * chain, not just the original apply. CAS-ing the final revert against the
 * ORIGINAL's own snapshot would treat every one of this system's OWN prior
 * repair writes as if it were an unrelated concurrent edit and refuse the
 * revert every time repairs actually ran. Walk the repair chain LAST-to-first
 * for the most recent attempt that ALSO targeted this exact field — its own
 * `expectedAppliedValue` is the correct "what should currently be live"
 * anchor. Returns `undefined` (no override — use the original's own value)
 * when no repair ever touched this exact field, so a genuine concurrent
 * human/other-automation edit is still detected exactly as before.
 */
async function resolveEffectiveAppliedValue(
  event: PostApplyEvent,
  original: ConfigFieldSnapshot,
  proposalsRepo: AgentOrgProposalsRepository,
): Promise<string | null | undefined> {
  const ids = parseRepairProposalIds(event.repairProposalIdsJson);
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const repair = await proposalsRepo.findByIdAsync(ids[i]).catch(() => null);
    if (!repair?.beforeSnapshotJson) continue;
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(repair.beforeSnapshotJson);
    } catch {
      continue;
    }
    if (
      isConfigFieldSnapshot(snapshot) &&
      snapshot.agentConfigId === original.agentConfigId &&
      snapshot.field === original.field
    ) {
      return snapshot.expectedAppliedValue;
    }
  }
  return undefined;
}

function buildAlertPayload(
  event: PostApplyEvent,
  originalProposal: AgentOrgProposal | null,
  repairTrail: RepairAttemptTrail[],
  revert: { outcome: 'reverted' | 'revert_failed'; conflict?: Record<string, unknown> },
): string {
  const originalFingerprints = configFieldFingerprints(originalProposal?.beforeSnapshotJson ?? null);
  return JSON.stringify({
    proposalId: event.proposalId,
    profileId: event.profileId,
    changeType: event.changeType,
    originalChange: originalProposal
      ? {
          kind: originalProposal.kind,
          // Deterministic SHA-256 identity/change fingerprints (issue #1434
          // full-trail requirement) — omitted (not fabricated) when the
          // original's snapshot isn't a recognized ConfigFieldSnapshot
          // (e.g. a scope-delta-v2/scope-state-v2 mutation).
          ...(originalFingerprints
            ? {
                targetFingerprint: originalFingerprints.targetFingerprint,
                changeFingerprint: originalFingerprints.changeFingerprint,
              }
            : {}),
        }
      : null,
    repairAttempts: repairTrail,
    revert,
    generatedAt: new Date().toISOString(),
    observedRegression: { version: 1, source: 'post-apply-guardrail', eventId: event.id, proposalId: event.proposalId, profileId: event.profileId },
  });
}

/** Captured before the first asynchronous lookup. All writes below bind the
 * same SQLite connection and exact durable material, never a latest-ID rebase. */
function capturePostApplyFeedbackContext(event: PostApplyEvent) {
  if (env.dbClient !== 'sqlite') throw new Error('post-apply-feedback-local-only');
  const db = getDb();
  const read = (table: string, id: string) => db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  let eventRaw = read('agent_org_post_apply_events', event.id);
  const proposalRaw = read('agent_org_proposals', event.proposalId);
  const targetRaw = read('agent_configs', event.profileId);
  const repairs = parseRepairProposalIds(event.repairProposalIdsJson).map(id => [id, read('agent_org_proposals', id)] as const);
  const stable = (value: unknown) => JSON.stringify(value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
  const same = (a: unknown, b: unknown) => stable(a) === stable(b);
  const camel = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key,value]) => [key.replace(/_([a-z])/g, (_all, c: string) => c.toUpperCase()), value]));
  if (!eventRaw || !proposalRaw || !targetRaw || !same(camel(eventRaw), event)) throw new Error('post-apply-feedback-stale-input');
  const original = agentOrgProposalFromJson(camel(proposalRaw));
  const assertCurrent = () => {
    if (env.dbClient !== 'sqlite' || getDb() !== db || !same(read('agent_org_post_apply_events', event.id), eventRaw) ||
      !same(read('agent_org_proposals', event.proposalId), proposalRaw) || !same(read('agent_configs', event.profileId), targetRaw) ||
      repairs.some(([id,row]) => !same(read('agent_org_proposals', id), row))) throw new Error('post-apply-feedback-context-retired');
  };
  return { db, original, assertCurrent,
    recordHeld(alert: string) {
      const next = { ...eventRaw!, revert_status: 'revert_failed', alert_payload_json: redactSecrets(alert), updated_at: new Date().toISOString() };
      db.transaction(() => {
        assertCurrent();
        db.prepare('UPDATE agent_org_post_apply_events SET revert_status=?,alert_payload_json=?,updated_at=? WHERE id=?')
          .run(next.revert_status, next.alert_payload_json, next.updated_at, event.id);
        const before = eventRaw; eventRaw = next;
        try { assertCurrent(); } catch (error) { eventRaw = before; throw error; }
      })();
    },
  };
}

/**
 * D4.6: a successful D2 revert is a durable regression outcome in its own
 * right. The original fixed-horizon experiment decision is never edited.
 * This runs only after the event has been terminally recorded. Its work is
 * deliberately derived from the durable ledgers, so any failure remains
 * discoverably incomplete for a later bounded D2 sweep; it never changes or
 * reruns the target revert.
 */
async function resolveRegressionRecipientAsync(
  proposal: AgentOrgProposal,
  users = new UsersRepository(),
): Promise<number | null> {
  const candidates = [proposal.ownerUserId, proposal.decidedByUserId];
  for (const candidate of candidates) {
    if (candidate === null || !Number.isSafeInteger(candidate) || candidate <= 0) continue;
    try {
      const user = await users.findByIdAsync(candidate);
      if (user.id > 0) return user.id;
    } catch {
      // A stale proposal owner/decider is not a notification recipient.
    }
  }

  const fallback = (await users.findAllAsync()).find(
    (user) => user.id > 0 && (user.role === 'admin' || user.role === 'system'),
  );
  return fallback?.id ?? null;
}

async function reconcileFeedbackAfterSuccessfulAutoRevert(
  proposal: AgentOrgProposal | null,
  proposalId: string,
  options: RunAutoRevertAsyncOptions,
  context: ReturnType<typeof capturePostApplyFeedbackContext>,
): Promise<void> {
  let trustState;
  try {
    context.assertCurrent();
    trustState = await (options.postCommit?.recordTrustCountersAsync ?? recordTrustCountersAsync)({
      experimentsRepo: new AgentOrgExperimentsRepository(context.db), trustStateRepo: new PromotionTrustStateRepository(context.db),
      assertCurrent: context.assertCurrent });
    context.assertCurrent();
  } catch {
    logger.warn(`[auto-revert] trust refresh failed for proposal '${proposalId}'`);
    return;
  }

  // The canonical count includes the just-committed D2 event. Do not emit a
  // misleading "disabled" notice if a future ledger/schema defect returns
  // zero instead.
  if (trustState.totalRegressions <= 0) return;
  if (!proposal) {
    logger.warn(`[auto-revert] regression alert deferred for proposal '${proposalId}' outcome=proposal-missing`);
    return;
  }
  context.assertCurrent();
  const recipientUserId = await resolveRegressionRecipientAsync(proposal);
  context.assertCurrent();
  if (recipientUserId === null) {
    logger.warn(`[auto-revert] regression alert deferred for proposal '${proposalId}' outcome=no-recipient`);
    return;
  }

  try {
    const notify =
      options.postCommit?.notifyAutoPromotionDisabledAsync ??
      ((proposalId: string, userId: number) =>
        new NotificationService(new NotificationsRepository()).notifyAutoPromotionDisabledDueToRegressionAsync(
          proposalId,
          userId,
          context.assertCurrent,
        ));
    context.assertCurrent();
    await notify(proposalId, recipientUserId);
    context.assertCurrent();
  } catch {
    // D2 post-commit semantics: delivery is best-effort and safe to retry;
    // never include an underlying error string because it can contain data.
    logger.warn(`[auto-revert] regression alert failed for proposal '${proposalId}'`);
  }
}

/**
 * Revert the profile targeted by a `tripped` PostApplyEvent to its
 * pre-change state, after D2.3's repair loop has exhausted all attempts. A
 * no-op when the event isn't currently tripped.
 */
export async function runAutoRevertAsync(
  event: PostApplyEvent,
  options: RunAutoRevertAsyncOptions = {},
): Promise<RunAutoRevertAsyncResult> {
  if (event.guardrailStatus !== 'tripped' || event.revertStatus === 'not_needed') return { outcome: 'not-tripped', event };
  const context = capturePostApplyFeedbackContext(event);
  const proposals = options.proposalsRepo ?? new AgentOrgProposalsRepository(context.db);
  const originalProposal = await proposals.findByIdAsync(event.proposalId);
  context.assertCurrent();
  if (!originalProposal || JSON.stringify(agentOrgProposalToJson(originalProposal)) !== JSON.stringify(agentOrgProposalToJson(context.original)))
    throw new Error('post-apply-feedback-proposal-mismatch');
  if (event.revertStatus === 'reverted' || isHeldPostApplyRegression(event)) {
    await reconcileFeedbackAfterSuccessfulAutoRevert(originalProposal, event.proposalId, options, context);
    return { outcome: 'not-tripped', event };
  }
  const repairTrail = await buildRepairTrail(event, proposals); context.assertCurrent();
  const availability = orgProposalRollbackAvailability(originalProposal);
  const conflict = { reason: 'human-approval-required', adapterReason: availability.reason, proposalId: event.proposalId };
  const alertPayloadJson = buildAlertPayload(event, originalProposal, repairTrail, { outcome: 'revert_failed', conflict });
  context.recordHeld(alertPayloadJson);
  const updated = await new PostApplyEventsRepository(context.db).findByProposalIdAsync(event.proposalId);
  context.assertCurrent();
  if (!updated || !isHeldPostApplyRegression(updated)) throw new Error('post-apply-feedback-record-missing');
  await reconcileFeedbackAfterSuccessfulAutoRevert(originalProposal, event.proposalId, options, context);
  return { outcome: 'awaiting-human', event: updated, conflict };
}
