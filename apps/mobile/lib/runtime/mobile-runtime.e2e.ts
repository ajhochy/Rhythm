import Constants from 'expo-constants';

import {
  RHYTHM_SESSION_SECURE_KEY,
  type RhythmUser,
} from '@/lib/auth/rhythm-session-store';
import {
  PAIRED_DEVICE_SECURE_KEY,
  PairedHostStore,
} from '@/lib/pairing/paired-host-store';
import {
  RhythmToolsService,
  type ToolRequestInit,
  type ToolTransport,
} from '@/providers/services/rhythm-tools-service';
import type { ActivityTransport } from '@/providers/services/activity-service';

import type { MobileRuntimeVariant } from './mobile-runtime-types';

const configuredServerUrl =
  typeof Constants.expoConfig?.extra?.e2eServerUrl === 'string'
    ? Constants.expoConfig.extra.e2eServerUrl.replace(/\/$/, '')
    : null;

type LiveM1Bridge = {
  userId: number;
  deviceToken: string;
  gatewayBaseUrl: string;
};

type QualificationBridge = LiveM1Bridge & {
  schemaVersion: 1;
  sourceRevision: string;
  fixtureId: string;
  hostId: string;
};

const qualificationMode = process.env.EXPO_PUBLIC_E2E_QUALIFICATION === '1';

function readQualificationBridge(): Readonly<QualificationBridge> | null {
  if (!qualificationMode) return null;
  // Metro enforces the development-only alias. Public flags/revision are
  // compiled into the browser bundle; EXPO_APP_VARIANT is build-time only.
  try {
    const revision = process.env.EXPO_PUBLIC_QUALIFICATION_REVISION;
    if (process.env.EXPO_PUBLIC_E2E_MODE !== '1' ||
      process.env.EXPO_PUBLIC_E2E_LIVE_M1 === '1' ||
      typeof revision !== 'string' || revision.length !== 40 ||
      /[^a-f0-9]/.test(revision)) throw new Error();

    const origin = new URL(configuredServerUrl ?? '');
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' ||
      !origin.port || ['4001', '4002', '4096'].includes(origin.port) ||
      configuredServerUrl !== origin.origin) throw new Error();

    // Static export evaluates this module without a browser fixture. It must
    // not inherit the ordinary fake identity or either credential.
    if (typeof window === 'undefined') return null;
    if (window.location.origin !== origin.origin) throw new Error();
    const value = (globalThis as typeof globalThis & {
      __RHYTHM_QUALIFICATION_BRIDGE__?: unknown;
    }).__RHYTHM_QUALIFICATION_BRIDGE__;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const fields = ['schemaVersion', 'sourceRevision', 'fixtureId', 'userId',
      'hostId', 'deviceToken', 'gatewayBaseUrl'];
    const keys = Reflect.ownKeys(value);
    if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) throw new Error();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (fields.some(key => !Object.hasOwn(descriptors[key], 'value'))) throw new Error();
    const { schemaVersion, sourceRevision, fixtureId, userId, hostId, deviceToken, gatewayBaseUrl } =
      value as Record<string, unknown>;
    if (schemaVersion !== 1 || typeof sourceRevision !== 'string' || sourceRevision !== revision ||
      typeof fixtureId !== 'string' || fixtureId.length !== 32 || /[^a-f0-9]/.test(fixtureId) ||
      typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0 ||
      typeof hostId !== 'string' || hostId.length < 1 || hostId.length > 128 || /[^A-Za-z0-9._:-]/.test(hostId) ||
      typeof deviceToken !== 'string' || deviceToken.length < 40 || deviceToken.length > 128 || /[^A-Za-z0-9_-]/.test(deviceToken) ||
      typeof gatewayBaseUrl !== 'string' || gatewayBaseUrl !== `${origin.origin}/relay`) throw new Error();
    // Copy the admitted primitive values: later mutation of the injected object
    // cannot change the owner, credential or destination of this runtime.
    return Object.freeze({ schemaVersion: 1 as const, sourceRevision, fixtureId, userId,
      hostId, deviceToken, gatewayBaseUrl });
  } catch {
    // URL/parser errors must not echo any injected credential or descriptor.
    throw new Error('The qualification runtime requires its admitted disposable fixture.');
  }
}

const qualificationBridge = readQualificationBridge();

// This module is selected only by the development E2E Metro alias. The live
// bridge additionally requires an explicit build flag and a Playwright-injected
// disposable Device fixture; production and ordinary fake-server E2E builds
// cannot pick it up.
const liveM1Bridge = (() => {
  if (process.env.EXPO_PUBLIC_E2E_LIVE_M1 !== '1') return null;
  // Expo's web export evaluates route modules in Node before Playwright can
  // install the browser fixture. Only the browser runtime consumes the bridge.
  if (typeof window === 'undefined') return null;
  const candidate = (globalThis as typeof globalThis & {
    __RHYTHM_LIVE_M1_BRIDGE__?: LiveM1Bridge;
  }).__RHYTHM_LIVE_M1_BRIDGE__;
  if (!candidate || !Number.isSafeInteger(candidate.userId) || candidate.userId <= 0 ||
    !/^[A-Za-z0-9_-]{40,128}$/.test(candidate.deviceToken)) {
    throw new Error('The live M1 E2E bridge requires a disposable Device fixture.');
  }
  const gateway = new URL(candidate.gatewayBaseUrl);
  if (gateway.protocol !== 'http:' || gateway.hostname !== '127.0.0.1' ||
    gateway.port !== '4099' || gateway.username || gateway.password ||
    gateway.pathname !== '/' || gateway.search || gateway.hash) {
    throw new Error('The live M1 E2E bridge requires an isolated loopback gateway.');
  }
  return candidate;
})();

if (!configuredServerUrl) {
  throw new Error('The E2E runtime requires EXPO_PUBLIC_E2E_SERVER_URL.');
}

function serverUrl(): string {
  return configuredServerUrl!;
}

const credentials = new Map<string, string>([
  ...(qualificationMode ? [] : [[RHYTHM_SESSION_SECURE_KEY, 'e2e-cloud-session'] as const]),
  ...(qualificationBridge || liveM1Bridge
    ? [[PAIRED_DEVICE_SECURE_KEY, (qualificationBridge ?? liveM1Bridge)!.deviceToken] as const] : []),
]);

const accountUser: RhythmUser | null = qualificationMode && !qualificationBridge ? null : {
  id: qualificationBridge?.userId ?? liveM1Bridge?.userId ?? 7,
  email: 'mobile-e2e@example.com',
  name: 'Mobile E2E',
  photoUrl: null,
};

function createPairedHostStore(): PairedHostStore {
  if (qualificationMode) {
    return new PairedHostStore({
      getCredential: async (key) => credentials.get(key) ?? null,
      setCredential: async (key, value) => { credentials.set(key, value); },
      deleteCredential: async (key) => { credentials.delete(key); },
      resolveGatewayUrl: () => {
        if (!qualificationBridge) throw new Error('The qualification browser fixture is unavailable.');
        return qualificationBridge.gatewayBaseUrl;
      },
    });
  }
  const storageFailures = async () => {
    const response = await fetch(
      `${serverUrl()}/__control/mobile-storage-failure`,
    );
    if (!response.ok) return { write: false, cleanup: false };
    const value = (await response.json()) as {
      enabled?: boolean;
      write?: boolean;
      cleanup?: boolean;
    };
    return {
      write: value.write ?? value.enabled === true,
      cleanup: value.cleanup ?? value.enabled === true,
    };
  };

  return new PairedHostStore({
    getCredential: async (key) => credentials.get(key) ?? null,
    setCredential: async (key, value) => {
      const failures = await storageFailures();
      if (
        key === PAIRED_DEVICE_SECURE_KEY &&
        (value ? failures.write : failures.cleanup)
      ) {
        throw new Error('E2E secure storage write failure');
      }
      credentials.set(key, value);
    },
    deleteCredential: async (key) => {
      const failures = await storageFailures();
      if (key === PAIRED_DEVICE_SECURE_KEY && failures.cleanup) {
        throw new Error('E2E secure storage delete failure');
      }
      credentials.delete(key);
    },
    resolveGatewayUrl: (gatewayUrl) => liveM1Bridge?.gatewayBaseUrl ??
      `${serverUrl()}/__mobile/${new URL(gatewayUrl).hostname}`,
  });
}

function createActivityTransport(): ActivityTransport | null {
  if (qualificationMode) return null;
  return {
    async request<T>(
      path: string,
      init: Omit<RequestInit, 'headers'> & {
        headers?: Record<string, string>;
      },
    ): Promise<T> {
      const response = await fetch(`${serverUrl()}${path}`, init);
      if (!response.ok) {
        const error = new Error(
          `Activity request failed (${response.status})`,
        ) as Error & { status: number };
        error.status = response.status;
        throw error;
      }
      return (await response.json()) as T;
    },
  };
}

function createToolTransport(): ToolTransport {
  if (qualificationMode) {
    return {
      async request<T>(): Promise<T> {
        throw new Error('Tools are outside this qualification fixture.');
      },
    };
  }
  return {
    async request<T>(path: string, init: ToolRequestInit): Promise<T> {
      const response = await fetch(`${serverUrl()}${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...init.headers,
        },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => undefined) as
          | {
              error?: string | { code?: string; message?: string };
              message?: string;
            }
          | undefined;
        const message =
          typeof payload?.error === 'string'
            ? payload.error
            : payload?.error?.message ?? payload?.message;
        const error = new Error(
          message ?? `Request failed (${response.status})`,
        ) as Error & { code?: string; status: number };
        if (typeof payload?.error === 'object') {
          error.code = payload.error.code;
        }
        error.status = response.status;
        throw error;
      }
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    },
  };
}

export const mobileRuntimeVariant: MobileRuntimeVariant = {
  enabled: true,
  serverUrl: configuredServerUrl!,
  accountUser,
  cacheScope: qualificationMode
    ? qualificationBridge ? `qualification-${qualificationBridge.sourceRevision}-${qualificationBridge.fixtureId}-${qualificationBridge.userId}-${qualificationBridge.hostId}` : null
    : liveM1Bridge ? `e2e-live-user-${liveM1Bridge.userId}` : 'e2e-user',
  simulatedPairingTestId: qualificationMode ? null : 'pair-simulate-qr',
  createPairedHostStore,
  createActivityTransport,
  createRhythmToolsService: () => {
    const transport = createToolTransport();
    return new RhythmToolsService({
      cloud: transport,
      paired: transport,
      projectId: qualificationMode ? null : 'project-demo',
    });
  },
  simulatedPairingPayload: (hasExistingHost) => qualificationMode || liveM1Bridge ? null :
    JSON.stringify({
      gatewayUrl: hasExistingHost
        ? 'https://other-mac.tail1234.ts.net'
        : 'https://rhythm-mac.tail1234.ts.net',
      pairingCode: hasExistingHost ? 'b'.repeat(43) : 'a'.repeat(43),
    }),
};
