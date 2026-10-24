export interface HermesBackendManifest {
  schemaVersion: number;
  product: string;
  sourceCommit: string;
  arch: string;
  pythonVersion: string;
  distributionCount: number;
  licenseCount: number;
  uvLockSha256: string;
  files: Record<string, unknown>;
  native: string[];
  [key: string]: unknown;
}

export interface HermesBackendArtifact {
  root: string;
  backendExecutablePath: string;
  manifest: HermesBackendManifest;
}

export const HERMES_BACKEND_DISTRIBUTIONS_BY_ARCH: Readonly<{ arm64: number; x64: number }>;

export function resolveHermesBackendArtifact(
  artifactRoot: string,
  options?: { allowResignedNative?: boolean },
): HermesBackendArtifact;

export function refreshHermesBackendArtifactIntegrity(artifactRoot: string): HermesBackendArtifact;
export function resolveOptionalHermesBackendArtifact(resourcesRoot: string): HermesBackendArtifact | undefined;
