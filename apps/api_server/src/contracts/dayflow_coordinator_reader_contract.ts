import { createHash } from 'node:crypto';

import {
  parseDayflowWorkstreamReferenceV1,
  type DayflowWorkstreamReferenceV1,
} from './dayflow_workstream_reference_contract';

/**
 * Server-only qualification contracts for Dayflow activity.  These values are
 * deliberately metadata-only: a receipt cannot carry a journal path, title,
 * screenshot, summary, or any other observation body.
 */
export type DayflowReaderStatus = 'available' | 'not_configured' | 'unavailable';

export interface DayflowDeviceSourceProvenance {
  schemaVersion: 2;
  canonicalOwnerUserId: number;
  canonicalProjectId: string;
}

export interface DayflowQualificationCandidate {
  sourceProvenance?: DayflowDeviceSourceProvenance;
  namespace: string;
  sourceInstance: string;
  sourceId: string;
  exporterVersion: string;
  normalizerVersion: string;
  sourceRevision: string;
  sourceHash: string;
  canonicalId: string;
  canonicalVersion: string;
  configurationGeneration: string;
  observedStart: string;
  observedEnd: string;
  canonicalContentHash: string;
  /** Private vault/index source key. It is supplied only to the authenticated
   * qualification boundary and is never part of the public V1 reference. */
  canonicalSourceKey: string;
}

/** Returned only by the authenticated composition boundary, never by a client. */
export interface DayflowQualificationScope {
  /** Present only for an explicit persisted V2 device grant. Owner/project remain audit provenance. */
  deviceWide?: true;
  ownerUserId: number;
  projectId: string;
  namespace: string;
  sourceInstance: string;
  consentGeneration: string;
  configurationGeneration: string;
}

export interface DayflowQualifiedReceipt {
  schemaVersion: 1 | 2;
  sourceProvenance?: DayflowDeviceSourceProvenance;
  reference: DayflowWorkstreamReferenceV1;
  canonicalContentHash: string;
  /** Authority-attested private binding for the canonical vault note. */
  canonicalSourceKey: string;
  qualifiedAt: string;
}

/**
 * This interface is intentionally supplied by server composition.  The local
 * Dayflow config and loopback importer do not know the authenticated owner,
 * project, or consent generation and therefore may not manufacture receipts.
 */
export interface DayflowQualificationAuthority {
  qualify(candidate: DayflowQualificationCandidate): Promise<DayflowQualifiedReceipt | null>;
  current(input: {
    namespace: string;
    sourceInstance: string;
    configurationGeneration: string;
  }): Promise<DayflowQualificationScope | null>;
}

export interface DayflowQualifiedEvidenceCandidate {
  /** Private custody data; never projected as product/tool text or standalone authority. */
  sourceProvenance?: DayflowDeviceSourceProvenance;
  reference: DayflowWorkstreamReferenceV1;
  canonicalContentHash: string;
  contentHash: string;
  /** Private canonical vault source key; never projected into tool output. */
  canonicalSourceKey: string;
}

export interface DayflowQualifiedReferencePage {
  schemaVersion: 1;
  status: DayflowReaderStatus;
  references: DayflowWorkstreamReferenceV1[];
  nextCursor: string | null;
}

export interface DayflowQualifiedEvidencePage extends DayflowQualifiedReferencePage {
  candidates: DayflowQualifiedEvidenceCandidate[];
}

export interface DayflowActivityToolResponse {
  schemaVersion: 1;
  status: DayflowReaderStatus;
  text: string;
  blocked: boolean;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const HASH = /^[0-9a-f]{64}$/;
const CANONICAL_SOURCE_KEY = /^(?:memory\/)?[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/;

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid Dayflow qualification receipt');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some((key) => !(key in record))) {
    throw new Error('invalid Dayflow qualification receipt');
  }
  return record;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error('invalid Dayflow qualification receipt');
  return value;
}

function hash(value: unknown): string {
  if (typeof value !== 'string' || !HASH.test(value)) throw new Error('invalid Dayflow qualification receipt');
  return value;
}

function iso(value: unknown): string {
  if (typeof value !== 'string') throw new Error('invalid Dayflow qualification receipt');
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== value) {
    throw new Error('invalid Dayflow qualification receipt');
  }
  return value;
}

export function parseDayflowQualifiedReceipt(value: unknown): DayflowQualifiedReceipt {
  const version = value && typeof value === 'object' ? (value as {schemaVersion?:unknown}).schemaVersion : undefined;
  const raw = exactRecord(value, ['schemaVersion', 'reference', 'canonicalContentHash', 'canonicalSourceKey', 'qualifiedAt', ...(version === 2 ? ['sourceProvenance'] : [])]);
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) throw new Error('invalid Dayflow qualification receipt');
  const reference = parseDayflowWorkstreamReferenceV1(raw.reference);
  const canonicalContentHash = hash(raw.canonicalContentHash);
  const canonicalSourceKey = parseDayflowCanonicalSourceKey(raw.canonicalSourceKey);
  const qualifiedAt = iso(raw.qualifiedAt);
  if (Date.parse(reference.expiresAt) <= Date.parse(qualifiedAt)) {
    throw new Error('invalid Dayflow qualification receipt');
  }
  return { schemaVersion: raw.schemaVersion, reference, canonicalContentHash, canonicalSourceKey, qualifiedAt, ...(raw.schemaVersion === 2 ? { sourceProvenance: parseDayflowDeviceSourceProvenance(raw.sourceProvenance) } : {}) };
}

export function parseDayflowDeviceSourceProvenance(value: unknown): DayflowDeviceSourceProvenance {
  const raw = exactRecord(value, ['schemaVersion', 'canonicalOwnerUserId', 'canonicalProjectId']);
  if (raw.schemaVersion !== 2 || !Number.isSafeInteger(raw.canonicalOwnerUserId) || Number(raw.canonicalOwnerUserId) <= 0) throw new Error('invalid Dayflow source provenance');
  return { schemaVersion: 2, canonicalOwnerUserId: Number(raw.canonicalOwnerUserId), canonicalProjectId: id(raw.canonicalProjectId) };
}

export function parseDayflowQualificationScope(value: unknown): DayflowQualificationScope {
  const device = !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'deviceWide');
  const raw = exactRecord(value, [
    'ownerUserId', 'projectId', 'namespace', 'sourceInstance', 'consentGeneration', 'configurationGeneration', ...(device ? ['deviceWide'] : []),
  ]);
  if (device && raw.deviceWide !== true) throw new Error('invalid Dayflow qualification scope');
  if (!Number.isSafeInteger(raw.ownerUserId) || (raw.ownerUserId as number) <= 0) {
    throw new Error('invalid Dayflow qualification scope');
  }
  return {
    ...(device ? { deviceWide: true as const } : {}),
    ownerUserId: raw.ownerUserId as number,
    projectId: id(raw.projectId),
    namespace: id(raw.namespace),
    sourceInstance: id(raw.sourceInstance),
    consentGeneration: id(raw.consentGeneration),
    configurationGeneration: id(raw.configurationGeneration),
  };
}

/** The receipt must bind every source-controlled field before it is persisted. */
export function receiptMatchesCandidate(
  receipt: DayflowQualifiedReceipt,
  candidate: DayflowQualificationCandidate,
): boolean {
  const reference = receipt.reference;
  return reference.eligibility === 'active' &&
    reference.namespace === candidate.namespace &&
    reference.sourceInstance === candidate.sourceInstance &&
    reference.sourceId === candidate.sourceId &&
    reference.exporterVersion === candidate.exporterVersion &&
    reference.normalizerVersion === candidate.normalizerVersion &&
    reference.sourceRevision === candidate.sourceRevision &&
    reference.sourceHash === candidate.sourceHash &&
    reference.canonicalId === candidate.canonicalId &&
    reference.canonicalVersion === candidate.canonicalVersion &&
    reference.configurationGeneration === candidate.configurationGeneration &&
    reference.observedStart === candidate.observedStart &&
    reference.observedEnd === candidate.observedEnd &&
    receipt.canonicalContentHash === candidate.canonicalContentHash &&
    receipt.canonicalSourceKey === candidate.canonicalSourceKey &&
    JSON.stringify(receipt.sourceProvenance) === JSON.stringify(candidate.sourceProvenance);
}

/** The opaque V1 canonical version always commits to the raw note hash. */
export function dayflowCanonicalVersion(canonicalContentHash: string): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(canonicalContentHash)).digest('hex')}`;
}

/** Stable identity comparison for retained receiving-context dependencies.
 * The private canonical source key is intentionally included: a public V1
 * reference alone cannot prove which owner-scoped vault note was admitted. */
export function sameDayflowQualifiedEvidenceCandidate(
  left: DayflowQualifiedEvidenceCandidate,
  right: DayflowQualifiedEvidenceCandidate,
): boolean {
  return left.canonicalContentHash === right.canonicalContentHash &&
    left.contentHash === right.contentHash &&
    left.canonicalSourceKey === right.canonicalSourceKey &&
    JSON.stringify(left.sourceProvenance) === JSON.stringify(right.sourceProvenance) &&
    JSON.stringify(left.reference) === JSON.stringify(right.reference);
}

/**
 * Retained-history revalidation only: scheduler renewal re-attests the identical
 * canonical note and scope and advances nothing but `expiresAt`. Callers must
 * compare against a current (unexpired, active) page; exposure identity stays exact.
 */
export function sameDayflowQualifiedEvidenceRenewal(
  retained: DayflowQualifiedEvidenceCandidate,
  current: DayflowQualifiedEvidenceCandidate,
): boolean {
  return sameDayflowQualifiedEvidenceCandidate(
    { ...retained, reference: { ...retained.reference, expiresAt: current.reference.expiresAt } },
    current,
  );
}

export function parseDayflowCanonicalSourceKey(value: unknown): string {
  if (typeof value !== 'string' || !CANONICAL_SOURCE_KEY.test(value) || value.includes('..') || value.includes('//')) {
    throw new Error('invalid Dayflow qualification receipt');
  }
  return value;
}

/** Opaque server cursor binding; it never contains scope or receipt metadata. */
export function dayflowReaderBinding(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

export function unavailableDayflowActivity(): DayflowActivityToolResponse {
  return { schemaVersion: 1, status: 'unavailable', text: '', blocked: false };
}

export function notConfiguredDayflowActivity(): DayflowActivityToolResponse {
  return { schemaVersion: 1, status: 'not_configured', text: '', blocked: false };
}
