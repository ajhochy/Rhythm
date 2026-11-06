// Automated --smoke has no backend/credential authority. Displayed bridge URLs remain metadata.
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SMOKE_NETWORK_PROBE_URL = 'http://127.0.0.1:65534/rhythm-unit-smoke-probe';

/**
 * The caller is the existing code-owned isSmoke startup branch, not renderer input.
 * No filter means Electron observes all supported URLs, including WebSocket and net.fetch.
 * @param {{ electronSession: Pick<Electron.Session, 'webRequest'>, assetRoot: string,
 *   artifactFrame?: boolean }} options
 */
export function installSmokeNetworkIsolation({ electronSession, assetRoot, artifactFrame = false }) {
  const root = resolve(assetRoot);
  let count = 0;
  let probeBlocked = false;
  /** @param {string} input */
  const allowed = (input) => {
    try {
      const url = new URL(input);
      if (url.username || url.password) return false;
      // The existing owned protocol independently validates every method/host/path and returns403.
      if (url.protocol === 'rhythm:') return true;
      if (url.protocol === 'rhythm-artifact:') return artifactFrame
        && url.href === 'rhythm-artifact://app/00000000-0000-4000-8000-000000000801';
      if (url.protocol === 'file:' && !url.hostname && !url.search && !url.hash) {
        const path = relative(root, fileURLToPath(url));
        return !!path && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
      }
      return url.href === 'about:blank' || url.protocol === 'data:' || input.startsWith('blob:rhythm://app/');
    } catch { return false; }
  };
  electronSession.webRequest.onBeforeRequest((details, callback) => {
    const cancel = !allowed(details.url);
    if (cancel) { count++; if (details.url === SMOKE_NETWORK_PROBE_URL) probeBlocked = true; }
    callback({ cancel });
  });
  // Node's undici fetch does not use Electron's session. Refuse before inspecting input/transport.
  /** @type {typeof globalThis.fetch} */
  const fetch = async () => { throw new Error('smoke_network_unavailable'); };
  return Object.freeze({ fetch, blocked: () => count, probeBlocked: () => probeBlocked });
}
