/**
 * AgentOrgProposal — a single proposed change from the org self-optimizer.
 *
 * Foundation store every optimizer generator and the human review queue write
 * to (see docs/ai/decisions/2026-06-29-org-self-optimizer-cron.md §5 for the
 * full design). Dual-engine (proposals-parity fix, #1113 sibling): also
 * present in postgres_bootstrap.ts. The decision doc's original "local SQLite
 * only, never synced to production" call predates #1111/#1113, which made
 * the org-optimizer's own seed run against a Postgres-backed deployment
 * (gated on the deployment ROLE, not the DB engine — see
 * org_optimizer_seed.ts) — so the optimizer, and every proposal it writes,
 * now genuinely runs there too. See AgentOrgProposalsRepository's dual-engine
 * branch for the read/write paths.
 *
 * Lifecycle/revert mechanics mirror the `agent_skills` sidecar
 * (see models/agent_skill.ts): `before_snapshot_json` plays the role
 * `agent_skill_versions` plays for skills — the exact prior state to restore
 * on revert.
 *
 * Status state machine. AgentOrgProposalsRepository.updateStatusAsync enforces
 * the generic edges; the revision handoff is an exclusive atomic transition in
 * OrgProposalRevisionRepository so it cannot strand a retired proposal without
 * its durable request record:
 *
 *   proposed  -> approved | rejected | applied | failed | sandbox-running
 *   proposed  -> revision-requested  (OrgProposalRevisionRepository only)
 *   sandbox-running -> sandbox-vetted | rejected | pending  (D1.4 tool-install only)
 *   sandbox-vetted -> approved | rejected                     (D1.4 tool-install only)
 *   approved  -> applied
 *   applied   -> measuring
 *   measuring -> active | reverted
 *   active    -> reverted   (#857 — human-triggered undo of an already-kept proposal)
 *   failed    -> applied | failed   (#1056 — retryable: a re-approve re-runs
 *                                    the same apply step)
 *
 * Scope projection compensation additionally permits `applied -> approved`
 * only through the revision-bound atomic target+proposal primitive. The
 * generic status updater deliberately does not expose that transition.
 *
 * `proposed -> applied` (skipping `approved`) is the auto-apply lane for
 * low-risk, reversible proposals per the maintainer's full-autonomy-with-
 * rollback policy (2026-07-02) — only new-agent and external-adoption kinds
 * are human-gated in practice, but that gating is a caller-side policy
 * decision made before calling updateStatusAsync, not something the state
 * machine itself enforces.
 */
import type { ProposalOutcomeStatus } from './agent_org_experiment';

export interface AgentOrgProposal {
  id: string;
  /** Groups proposals from one optimizer run. Null for ad hoc/manual proposals. */
  auditRunId: string | null;
  /**
   * create-agent|grant-delegation|expand-delegation|broaden-scope|
   * tighten-scope|prune-scope|create-recipe|refine-recipe|refine-skill|
   * consolidate-skill|external-adoption|webhook-wiring|refine-config|
   * refine-scope|workflow-prompt-fix|refine-task|publish-skill-to-org
   */
  kind: string;
  /** 'low' | 'high' — from classifyProposalRisk. */
  risk: string;
  /** 1 for external-adoption (extra vetting gate); 0 otherwise. */
  external: number;
  /**
   * proposed|sandbox-running|sandbox-vetted|pending|approved|rejected|applied|measuring|active|reverted|failed|revision-requested.
   * See the state machine documented above.
   */
  status: string;
  title: string;
  /** Human-readable why + the signal it cites. */
  rationale: string | null;
  /** Pointer/JSON to the evidence (gap id, session ids, counts). */
  signalRef: string | null;
  /** What it touches (agent_config_id, skill name, recipe id, server id). */
  targetRef: string | null;
  /** The proposed change payload (apply input). Opaque TEXT — not parsed here. */
  changeJson: string | null;
  /** Rollback payload captured at apply time. Opaque TEXT — not parsed here. */
  beforeSnapshotJson: string | null;
  /**
   * external-adoption: source/stars/downloads/last-updated/maintainer/license/
   * install-cmd; webhook-wiring: security note. Opaque TEXT — not parsed here.
   */
  provenanceJson: string | null;
  /** Stable hash for idempotency (kind+target+change). */
  dedupKey: string | null;
  baselineScore: number | null;
  postScore: number | null;
  measureReason: string | null;
  /**
   * Why proposal/target/projection coherence could not be proved. Kept
   * separate from `measureReason` on purpose: measurement prose and an
   * unresolved-operation record must never be mistaken for one another.
   */
  reconciliationReason?: string | null;
  decidedByUserId: number | null;
  /**
   * #1175 — nullable per-user ownership (Mobile Activity projection). NULL
   * means organization/system-global. The column has existed on
   * `agent_org_proposals` since #1175 (`migrations.ts`/`postgres_bootstrap.ts`)
   * but was never exposed on this model until C6 (repair item 2), which
   * reads it as the durable source of a calibration observation's owner
   * scope — never inferred from request input.
   */
  ownerUserId: number | null;
  /**
   * C6 (repair item 3) — a truthful [0,1] confidence, converted ONCE at
   * proposal creation from the generator's own high/medium/low diagnosis
   * verdict through a named, versioned mapping (see
   * DIAGNOSIS_CONFIDENCE_MAPPING_VERSION in org_diagnosis_types.ts). Null
   * when the generator recorded no diagnosis confidence (e.g. a manually
   * created proposal, or a diagnosis shape that predates this field) —
   * NEVER inferred or backfilled. This is the ONLY durable source
   * proposal_evidence_builder.ts may read `initialConfidence` from; when
   * null, the builder fails closed rather than inventing a number.
   */
  diagnosisConfidence: number | null;
  /** The named/versioned mapping that produced {@link diagnosisConfidence}, or null alongside it. */
  diagnosisConfidenceVersion: string | null;
  /**
   * W6-c8 — OUTCOME authority, deliberately separate from `status`, which
   * remains the DEPLOYMENT field. A proposal can be simultaneously
   * status='active' (deployed) and outcome_status='inconclusive' (nothing was
   * proven about it). `inconclusive` is NOT a proposal status and the status
   * state machine is not extended by W6.
   *
   * `unproven` (default) | `inconclusive` | `verified` | `regressed`. Only the
   * experiment service may write `verified` or `regressed`; the body/rerun
   * measure path may write `inconclusive` and nothing stronger.
   */
  outcomeStatus?: ProposalOutcomeStatus;
  /** Monotonic lifecycle CAS token. Incremented exactly once per mutation. */
  revision?: number;
  createdAt: string;
  updatedAt: string;
}

/** Input shape for {@link AgentOrgProposalsRepository.createAsync}. */
export interface AgentOrgProposalInput {
  id?: string;
  auditRunId?: string | null;
  kind: string;
  risk: string;
  external?: number;
  status?: string;
  title: string;
  rationale?: string | null;
  signalRef?: string | null;
  targetRef?: string | null;
  changeJson?: string | null;
  beforeSnapshotJson?: string | null;
  provenanceJson?: string | null;
  dedupKey?: string | null;
  baselineScore?: number | null;
  postScore?: number | null;
  measureReason?: string | null;
  reconciliationReason?: string | null;
  decidedByUserId?: number | null;
  /** #1175 nullable ownership — see {@link AgentOrgProposal.ownerUserId}. */
  ownerUserId?: number | null;
  /** See {@link AgentOrgProposal.diagnosisConfidence}. */
  diagnosisConfidence?: number | null;
  /** See {@link AgentOrgProposal.diagnosisConfidenceVersion}. */
  diagnosisConfidenceVersion?: string | null;
}

/** Repository-backed proposal row with the migration-guaranteed CAS token. */
export type RevisionedAgentOrgProposal = AgentOrgProposal & { revision: number };

/**
 * Build an {@link AgentOrgProposal} from a plain JSON object (camelCase keys).
 * Round-trips losslessly with {@link agentOrgProposalToJson}.
 */
export function agentOrgProposalFromJson(json: Record<string, unknown>): RevisionedAgentOrgProposal {
  return {
    id: json.id as string,
    auditRunId: (json.auditRunId as string | null) ?? null,
    kind: json.kind as string,
    risk: json.risk as string,
    external: (json.external as number) ?? 0,
    status: json.status as string,
    title: json.title as string,
    rationale: (json.rationale as string | null) ?? null,
    signalRef: (json.signalRef as string | null) ?? null,
    targetRef: (json.targetRef as string | null) ?? null,
    changeJson: (json.changeJson as string | null) ?? null,
    beforeSnapshotJson: (json.beforeSnapshotJson as string | null) ?? null,
    provenanceJson: (json.provenanceJson as string | null) ?? null,
    dedupKey: (json.dedupKey as string | null) ?? null,
    baselineScore: (json.baselineScore as number | null) ?? null,
    postScore: (json.postScore as number | null) ?? null,
    measureReason: (json.measureReason as string | null) ?? null,
    reconciliationReason: (json.reconciliationReason as string | null) ?? null,
    decidedByUserId: (json.decidedByUserId as number | null) ?? null,
    ownerUserId: (json.ownerUserId as number | null) ?? null,
    diagnosisConfidence: (json.diagnosisConfidence as number | null) ?? null,
    diagnosisConfidenceVersion: (json.diagnosisConfidenceVersion as string | null) ?? null,
    outcomeStatus: (json.outcomeStatus as ProposalOutcomeStatus) ?? 'unproven',
    revision: (json.revision as number) ?? 0,
    createdAt: json.createdAt as string,
    updatedAt: json.updatedAt as string,
  };
}

/** Serialize an {@link AgentOrgProposal} to a plain JSON object (camelCase keys). */
export function agentOrgProposalToJson(proposal: AgentOrgProposal): Record<string, unknown> {
  return {
    id: proposal.id,
    auditRunId: proposal.auditRunId,
    kind: proposal.kind,
    risk: proposal.risk,
    external: proposal.external,
    status: proposal.status,
    title: proposal.title,
    rationale: proposal.rationale,
    signalRef: proposal.signalRef,
    targetRef: proposal.targetRef,
    changeJson: proposal.changeJson,
    beforeSnapshotJson: proposal.beforeSnapshotJson,
    provenanceJson: proposal.provenanceJson,
    dedupKey: proposal.dedupKey,
    baselineScore: proposal.baselineScore,
    postScore: proposal.postScore,
    measureReason: proposal.measureReason,
    reconciliationReason: proposal.reconciliationReason,
    decidedByUserId: proposal.decidedByUserId,
    ownerUserId: proposal.ownerUserId,
    diagnosisConfidence: proposal.diagnosisConfidence,
    diagnosisConfidenceVersion: proposal.diagnosisConfidenceVersion,
    outcomeStatus: proposal.outcomeStatus,
    revision: proposal.revision,
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
  };
}
