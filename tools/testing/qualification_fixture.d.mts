export interface QualificationModelLoan {
  decisionPath?: string;
  decisionSha256?: string;
  issuedAt?: number;
  stopAt?: number;
  expires?: number;
  [key: string]: unknown;
}

export interface QualificationSyntheticActor {
  tokenPath: string;
  expiresAt: string;
  approvalSigner?: Record<string, string>;
  hermesRuntime?: Record<string, string>;
  hermesIntentSessions?: {
    ownedSessionId?: string;
    foreignSessionId?: string;
    staleSessionId?: string;
  };
  // Loan schemas vary by provider and are validated by the runtime helper before use.
  modelLoan?: any;
  colonyImportDialog?: boolean;
  [key: string]: unknown;
}

export interface QualificationManifest {
  schemaVersion: number;
  sourceRevision: string;
  fixtureRoot: string;
  dbPath: string;
  ownerId: string;
  ownerUserId: number;
  tokenSha256: string;
  profileSeedPath?: string;
  publicUserSeed: {
    id: number;
    name: string;
    email: string;
    googleSub: string;
    timezone: string;
  };
  syntheticActor: QualificationSyntheticActor;
  sandboxPorts?: Readonly<{ api: number; engine: number; gateway: number; relay: number }>;
  relayLoopback?: { url: string; bearer: string };
  [key: string]: unknown;
}

export interface QualificationFixture {
  manifest: QualificationManifest;
  userDataPath: string;
}

export function readQualificationFixture(manifestPath: string, expectedRevision: string | undefined): QualificationFixture;

export function createQualificationFixture(
  sourceRevision: string,
  options?: {
    hermesRuntimeRoot?: string | null;
    hermesBackendArtifactRoot?: string | null;
  },
): string;

export function provisionQualificationFixtureModelLoan(options: Record<string, unknown>): unknown;
export function provisionQualificationFixtureAnthropicModelLoan(options: Record<string, unknown>): unknown;
