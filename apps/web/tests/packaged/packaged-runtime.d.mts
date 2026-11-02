import type { QualificationManifest } from '../../../../tools/testing/qualification_fixture.mjs';

export function packagedRuntimeConfiguration(manifest?: QualificationManifest, sandboxMode?: boolean): Readonly<{
  apiPort: number;
  enginePort: number;
  gatewayPort: number;
  api: string;
  engine: string;
  gateway: string;
  runtimePorts: readonly number[];
  launchPorts: readonly number[];
}>;
