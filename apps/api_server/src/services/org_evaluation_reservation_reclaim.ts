import { OrgEvaluationRepository } from '../repositories/org_evaluation_repository';

// Matches the bounded provider request timeout in org_evaluation_provider_gate.ts.
const PROVIDER_CALL_CEILING_MS = 60_000;
const INTERRUPTED_RESERVATION_FAILURE = 'Provider token usage unavailable';

export async function reclaimInterruptedOrgEvaluationReservationsAsync(deps: {
  repository?: OrgEvaluationRepository;
  now?: () => Date;
} = {}): Promise<{ reclaimedReservations: number; closedBudgetRootIds: string[] }> {
  const reclaimedAt = (deps.now ?? (() => new Date()))();
  if (!(reclaimedAt instanceof Date) || Number.isNaN(reclaimedAt.valueOf())) throw new Error('Invalid reclaim clock');
  // This entry point is for server startup: every prior-process in-memory worker
  // is gone, including a reservation younger than the provider request ceiling.
  return (deps.repository ?? new OrgEvaluationRepository()).reclaimInterruptedReservationsAsync({
    createdBefore: new Date(reclaimedAt.valueOf() - PROVIDER_CALL_CEILING_MS).toISOString(),
    reclaimedAt: reclaimedAt.toISOString(),
    reclaimActiveReservations: true,
    failureReason: INTERRUPTED_RESERVATION_FAILURE,
  });
}
