import { qualificationRuntimePorts } from '../../../shared/qualification-runtime-ports.mjs';

// Explicit legacy control for ordinary packaged smoke/discovery; sandbox mode never falls back here.
const NORMAL_PORTS = Object.freeze({ api: 4001, engine: 4096, gateway: 4002 });

/** The caller validates private manifest authority before resolving any launch address. */
export function packagedRuntimeConfiguration(manifest, sandboxMode = false) {
  const sandbox = qualificationRuntimePorts(manifest);
  if (sandboxMode && !sandbox) throw new Error('Packaged sandbox requires an explicit synthetic fixture with sandbox ports');
  const ports = sandbox ?? NORMAL_PORTS;
  return Object.freeze({
    apiPort: ports.api, enginePort: ports.engine, gatewayPort: ports.gateway,
    api: `http://127.0.0.1:${ports.api}`,
    engine: `http://127.0.0.1:${ports.engine}`,
    gateway: `http://127.0.0.1:${ports.gateway}`,
    runtimePorts: Object.freeze([ports.api, ports.engine, ports.gateway]),
    launchPorts: Object.freeze(sandbox ? [ports.api, ports.engine, ports.gateway, sandbox.relay] : [ports.api, ports.engine, ports.gateway]),
  });
}
