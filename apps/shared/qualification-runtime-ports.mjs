// Qualification startup authority is validated by the caller before using this map.
// A normal launch never takes port overrides from the environment or renderer.
export const QUALIFICATION_SANDBOX_PORTS = Object.freeze({ api: 4098, engine: 4097, gateway: 4099, relay: 4100 });

/**
 * @param {any} manifest Validated private, exact-build qualification manifest.
 * @returns {Readonly<{api: number, engine: number, gateway: number, relay: number}> | null}
 */
export function qualificationRuntimePorts(manifest) {
  if (manifest?.sandboxPorts === undefined) return null;
  const ports = manifest.sandboxPorts;
  if (!manifest.syntheticActor || !ports || typeof ports !== 'object' || Array.isArray(ports)
    || Object.keys(ports).length !== Object.keys(QUALIFICATION_SANDBOX_PORTS).length
    || Object.entries(QUALIFICATION_SANDBOX_PORTS).some(([key, value]) => ports[key] !== value)) {
    throw new Error('Qualification sandbox ports require a synthetic actor and the exact isolated port map');
  }
  return QUALIFICATION_SANDBOX_PORTS;
}
