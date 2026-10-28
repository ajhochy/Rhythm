import { humanApprovalCapability } from '../security/humanApprovalSigner';
import type { GatewayMode } from '.';

// Canonical desktop access states — apps/api_server/src/services/tailscale_serve_service.ts:8-13.
// Never a display string: the page must switch on `state`, not on `message`.
export type MobileAccessState = 'missing' | 'loggedOut' | 'wrongTarget' | 'healthy';

// apps/api_server/src/services/tailscale_serve_service.ts:15-19; returned verbatim by
// GET /mobile-gateway/access and POST /mobile-gateway/access/enable
// (apps/api_server/src/routes/mobile_gateway_routes.ts:158-181).
export interface MobileAccessDiagnostic {
  state: MobileAccessState;
  gatewayUrl: string | null;
  message: string;
  canConfigure: boolean;
}

// apps/api_server/src/services/mobile_pairing_service.ts:68-94 (createPairingCode); `relayUrl` is
// appended by apps/api_server/src/controllers/mobile_gateway_controller.ts:41-55 only when
// env.relayPublicUrl is set. The QR payload is {gatewayUrl, pairingCode, relayUrl?}
// when Tailscale is available, or {pairingCode, relayUrl} for relay-only pairing.
// gatewayUrl comes from the access diagnostic, never from this offer response.
export interface MobilePairingOffer {
  id: string;
  hostId: string;
  pairingCode: string;
  expiresAt: string;
  relayUrl?: string;
}

// MobileDevice = Omit<MobileDeviceRecord, 'tokenVerifier'> —
// apps/api_server/src/services/mobile_pairing_service.ts:41-46; field shapes from
// apps/api_server/src/repositories/mobile_devices_repository.ts:13-21. Returned by
// GET /mobile-gateway/devices (apps/api_server/src/routes/mobile_gateway_routes.ts:107-113).
export interface MobilePairedDevice {
  id: string;
  hostId: string;
  userId: number;
  name: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface MobileAccessGateway {
  readonly mode: GatewayMode;
  diagnose(capability?: string): Promise<MobileAccessDiagnostic>;
  enable(capability?: string): Promise<MobileAccessDiagnostic>;
  createPairingCode(capability?: string): Promise<MobilePairingOffer>;
  listDevices(capability?: string): Promise<MobilePairedDevice[]>;
  revokeDevice(deviceId: string, capability?: string): Promise<void>;
}

export class MobileAccessGatewayError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const failureText = (status: number): string => ({
  0: 'Mobile access service unavailable',
  401: 'Authentication required',
  403: 'Desktop approval is required',
  404: 'Paired device not found',
} as Record<number, string>)[status] ?? `Mobile access request failed (${status})`;

async function response<T>(pending: Promise<Response>): Promise<T> {
  try {
    const result = await pending;
    if (!result.ok) throw new MobileAccessGatewayError(result.status, failureText(result.status));
    return result.status === 204 ? undefined as T : await result.json() as T;
  } catch (error) {
    if (error instanceof MobileAccessGatewayError) throw error;
    throw new MobileAccessGatewayError(0, failureText(0));
  }
}

export function createFixtureMobileAccessGateway(): MobileAccessGateway {
  const unsupported = async (): Promise<never> => {
    throw new MobileAccessGatewayError(0, 'Fixture mobile access gateway is unsupported');
  };
  return {
    mode: 'fixture',
    diagnose: unsupported,
    enable: unsupported,
    createPairingCode: unsupported,
    listDevices: unsupported,
    revokeDevice: unsupported,
  };
}

export function createLiveMobileAccessGateway(apiBase: string, token: string | undefined, fetcher: typeof fetch = fetch, nativeCapability: () => Promise<string> = humanApprovalCapability): MobileAccessGateway {
  if (!token?.trim()) throw new Error('Live configuration error: an explicit live token is required');
  // requireDesktopHumanCapability (apps/api_server/src/security/human_approval_security.ts:89-125)
  // gates every one of these routes behind the signed desktop app's Keychain capability digest. Like
  // approvals.ts, an explicit caller capability wins; otherwise the native bridge supplies it. If the
  // bridge is unavailable the call goes without it, legitimately 403s, and the page shows a bounded error.
  const request = async (path: string, init: RequestInit = {}, explicit?: string) => {
    const capability = explicit ?? await nativeCapability().catch(() => undefined);
    return fetcher(`${apiBase}/mobile-gateway${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(capability ? { 'X-Rhythm-Human-Approval': capability } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
  };
  return {
    mode: 'live',
    diagnose: (capability) => response<MobileAccessDiagnostic>(request('/access', {}, capability)),
    enable: (capability) => response<MobileAccessDiagnostic>(request('/access/enable', { method: 'POST' }, capability)),
    createPairingCode: (capability) => response<MobilePairingOffer>(request('/pairing-codes', { method: 'POST' }, capability)),
    listDevices: (capability) => response<MobilePairedDevice[]>(request('/devices', {}, capability)),
    revokeDevice: (deviceId, capability) => response<void>(request(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }, capability)),
  };
}
