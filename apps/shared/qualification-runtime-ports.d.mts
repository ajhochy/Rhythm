export const QUALIFICATION_SANDBOX_PORTS: Readonly<{
  api: 4098;
  engine: 4097;
  gateway: 4099;
  relay: 4100;
}>;

export function qualificationRuntimePorts(manifest: unknown): typeof QUALIFICATION_SANDBOX_PORTS | null;
