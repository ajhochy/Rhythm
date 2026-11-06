/**
 * Legacy autonomous skill entries, retired by the 2026-11-05 human policy.
 * applyToEngineSkill/applyAndMeasure return human-approval-required before
 * discovery, writing, reload or grading. Exact signed human publication uses
 * its separate owner/preimage adapter; these helpers cannot be re-enabled by
 * an injected writer, historical actor, confidence or model verdict.
 * Pure name/hash helpers and type compatibility remain available.
 */

import { createHash } from 'crypto';
import { logger } from '../utils/logger';
import { env } from '../config/env';
import { AgentSkillsRepository } from '../repositories/agent_skills_repository';
import {
  writeManagedSkill,
  snapshotManagedSkillBytes,
  isManagedLocation,
  InvalidSkillNameError,
  ContextInjectionBlockedError,
} from './rhythm_managed_skills';
import { opencodeClient } from './opencode_engine';
import type { AgentSkill } from '../models/agent_skill';

/** Mirrors opencode_agent_writer.ts isTestEnv() VERBATIM. */
function isTestEnv(): boolean {
  return process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
}

/** The extractor confidence floor — a candidate below this is never applied. */
export const CONFIDENCE_FLOOR = 0.6;

/** A live engine skill as reported by the unified read (GET /opencode/skills). */
export interface LiveEngineSkill {
  name: string;
  description?: string;
  location: string;
}

/** The revised skill ready to apply to a live engine skill of the same `name`. */
export interface ApplyCandidate {
  /** Engine skill `name` (SKILL.md frontmatter) this revision targets. */
  name: string;
  /** The full revised SKILL.md body to write. */
  body: string;
  /** Optional one-line description for the written SKILL.md frontmatter. */
  description?: string | null;
  /** Candidate confidence — must clear the floor AND >= the existing confidence. */
  confidence: number;
  /** Provenance label written to the sidecar row's `source`. */
  source: string;
}

export type ApplyOutcome =
  | 'human-approval-required'
  | 'applied-managed'
  | 'applied-external-fork'
  | 'skipped-gate'
  | 'skipped-duplicate'
  | 'no-target'
  | 'skipped';

export interface ApplyDeps {
  /** Injectable repo (defaults to a fresh AgentSkillsRepository). */
  repo?: AgentSkillsRepository;
  /** Injectable live-set reader (defaults to opencodeClient.listSkills). */
  listSkills?: () => Promise<LiveEngineSkill[]>;
  /** Injectable managed write (defaults to writeManagedSkill). Returns location. */
  writeSkill?: (name: string, description: string | undefined, body: string) => string;
  /** Injectable re-scan (defaults to opencodeClient.reloadSkills). */
  reloadSkills?: () => Promise<unknown>;
  /**
   * Injectable reader for a live skill's current on-disk body, used to snapshot
   * the pre-apply bytes for revert. Defaults to a guarded `fs.readFileSync` of
   * the live `location` (which is a SKILL.md path). Returns null if unreadable.
   */
  readOriginal?: (location: string) => string | NodeJS.ArrayBufferView | null;
  /**
   * Injectable exact-byte snapshot writer for a managed target. Defaults to
   * `snapshotManagedSkillBytes` only for the real managed-file writer; callers
   * that inject a fake writer can inject a matching snapshot fake if needed.
   */
  snapshot?: (name: string, contents: string | NodeJS.ArrayBufferView) => string;
}

/** Stable hash of a candidate body, used by the duplicate-apply guard. */
export function hashBody(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

function contentsToUtf8(contents: string | NodeJS.ArrayBufferView | null): string | null {
  if (contents == null || typeof contents === 'string') return contents;
  return Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength).toString('utf8');
}

/** Default reader: read the live skill file off disk. Guarded; never throws. */
function defaultReadOriginal(location: string): Buffer | null {
  try {
    // Lazy require so the fs import never lands in a test bundle's hot path.
    // (Under isTestEnv this is never reached — apply() short-circuits first.)
    const { readFileSync } = require('fs') as typeof import('fs');
    return readFileSync(location);
  } catch (err) {
    logger.warn(`[skill-apply] could not read original at ${location} (non-fatal): ${String(err)}`);
    return null;
  }
}

/**
 * Resolve the apply target among the LIVE engine skills by exact (case-insensitive)
 * `name`. Relevance-based same-skill matching is the refiner's job (it already
 * resolves the candidate `name` from getRelevantSkills/findByName before calling
 * here); this is the final exact-name confirmation against the live set so we
 * never apply to a name the engine does not actually have.
 */
export function resolveLiveTarget(
  name: string,
  live: LiveEngineSkill[],
): LiveEngineSkill | null {
  const want = name.trim().toLowerCase();
  if (!want) return null;
  return live.find((s) => (s.name ?? '').trim().toLowerCase() === want) ?? null;
}

/**
 * Apply a revision to a live engine skill. Returns an {@link ApplyOutcome}.
 * NEVER throws.
 */
export async function applyToEngineSkill(
  _candidate: ApplyCandidate,
  _deps: ApplyDeps = {},
): Promise<ApplyOutcome> {
  // Retired autonomous entry. Human publication uses the exact signed adapter,
  // not this legacy helper or an injected writer/numeric actor.
  return 'human-approval-required';
}

/**
 * #794 + #795 wiring — apply a revision AND immediately measure it in the SAME
 * fire-and-forget pass. `applyToEngineSkill` leaves the sidecar row at
 * `status='measuring'`; without this chain the row would stay `measuring`
 * forever (never measured, never auto-reverted). Here we hand the just-applied
 * `measuring` row to #795's `measureAppliedSkill`, which scores baseline vs.
 * post and either KEEPS it (→ active) or AUTO-REVERTS it (→ reverted).
 *
 * Operational envelope is preserved end-to-end:
 *   • NEVER throws — the loop callers are fire-and-forget.
 *   • Under isTestEnv / VITEST with no injected `writeSkill`, `applyToEngineSkill`
 *     short-circuits to 'skipped' BEFORE any apply, so measure is never reached
 *     (zero LLM calls / zero writes).
 *   • Postgres is a no-op via the same short-circuit in `applyToEngineSkill`.
 *   • The measure step is itself never-throws and fail-closed.
 *
 * Only an outcome that actually moved a row to `measuring`
 * (`applied-managed` / `applied-external-fork`) triggers a measure; every other
 * outcome (gate/duplicate/no-target/skipped) is returned untouched.
 *
 * `skill_measurement` is imported lazily to avoid an eval-time circular import
 * (skill_apply → skill_measurement → skill_refiner → skill_apply), mirroring the
 * lazy-import pattern used elsewhere in the loop.
 */
export async function applyAndMeasure(
  _candidate: ApplyCandidate,
  _deps: ApplyDeps & { measure?: MeasureFn } = {},
): Promise<ApplyOutcome> {
  return 'human-approval-required';
}

/** Injectable measure hook (defaults to #795's measureAppliedSkill). */
export type MeasureFn = (skill: AgentSkill) => Promise<unknown>;

/** Re-exported for the refiner so a single AgentSkill maps to an apply target. */
export type { AgentSkill };
