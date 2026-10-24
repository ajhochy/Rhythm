export interface HermesPreflightObservation {
  keyMetadata: {
    present: boolean;
    isSet: boolean;
    provider: string;
    providerLabel: string;
    category: string;
  };
  [key: string]: unknown;
}

export function inspectHermesPreflight(input: {
  desktop: unknown;
  manifest: Record<string, any>;
  grant: Record<string, unknown>;
  expected: {
    fixtureManifestSha256: string;
    actorOwnerUserId: number;
    rhythmSourceRevision: string;
    rhythmProductRevision: string;
    hermesSourceRevision: string;
    hermesHome: string;
    provider: string;
    model: string;
  };
  receiptPath: string;
}): Promise<{
  receiptPath: string;
  receiptSha256: string;
  observation: HermesPreflightObservation;
}>;
