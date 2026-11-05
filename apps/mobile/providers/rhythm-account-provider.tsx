/**
 * RhythmAccountProvider
 *
 * React context provider for Rhythm Cloud account state.
 *
 * Wraps RhythmSessionStore and exposes useRhythmAccount() to the component
 * tree. The token-bearing client is injected here so the store itself remains
 * test-friendly with no React dependency.
 *
 * State machine:
 *   signedOut | signingIn | signedIn | refreshing | expired | offline
 *
 * Ownership model (per AGENTS.md):
 *   - Provider owns session state, hydration, signIn/signOut/refresh
 *   - Components own only presentation state
 *   - Token lives in SecureStore; metadata in AsyncStorage (secret-free)
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { Platform } from 'react-native';

import {
  HostedMobileOAuthError,
  startHostedMobileOAuth,
} from '@/lib/auth/hosted-mobile-oauth';
import {
  classifyRhythmAccountError,
  RhythmSessionStore,
  RHYTHM_SESSION_SECURE_KEY,
  type RhythmAccountError,
  type RhythmAccountState,
  type RhythmSessionResult,
  type RhythmUser,
} from '@/lib/auth/rhythm-session-store';
import { RhythmCloudClient } from '@/lib/transport/rhythm-cloud-client';
import { getItemAsync } from 'expo-secure-store';
import { mobileRuntimeVariant } from '@rhythm/mobile-runtime';

// ---------------------------------------------------------------------------
// Public surface produced by this provider
// ---------------------------------------------------------------------------

export interface RhythmAccountContextValue {
  /** Current state of the account session machine. */
  state: RhythmAccountState;
  /** Authenticated user data; null when not signed in. */
  user: RhythmUser | null;
  /** Token-bearing transport; resolves the current SecureStore token per call. */
  client: RhythmCloudClient;
  error: RhythmAccountError | undefined;
  isRestoring: boolean;
  /**
   * Exchange a Google auth code for a Rhythm Cloud session.
   * Resolves when sign-in succeeds; throws on failure.
   */
  signIn: () => Promise<void>;
  cancelSignIn: () => void;
  /** Sign out and clear the stored session. */
  signOut: () => Promise<void>;
  /**
   * Re-validate the stored token via /auth/me.
   * Useful when returning from background.
   */
  refresh: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const RhythmAccountContext = createContext<RhythmAccountContextValue | null>(null);

// ---------------------------------------------------------------------------
// Cloud client factory
// ---------------------------------------------------------------------------

const RHYTHM_CLOUD_BASE_URL =
  process.env.EXPO_PUBLIC_RHYTHM_CLOUD_URL ?? 'https://api.vcrcapps.com';
function buildCloudClient(): RhythmCloudClient {
  return new RhythmCloudClient({
    baseUrl: RHYTHM_CLOUD_BASE_URL,
    getToken: async () => {
      const token = await getItemAsync(RHYTHM_SESSION_SECURE_KEY);
      if (!token) throw new Error('No session token available');
      return token;
    },
  });
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function RhythmAccountProvider({ children }: PropsWithChildren) {
  const e2eMode = mobileRuntimeVariant.enabled;
  const e2eUser = mobileRuntimeVariant.accountUser;
  // The static export does not have a browser fixture identity. Start both
  // web renders in the existing restoring state and adopt the user after mount.
  const restoreWebTestAccount = e2eMode && Platform.OS === 'web';
  const [state, setState] = useState<RhythmAccountState>(
    e2eMode && !restoreWebTestAccount ? 'signedIn' : 'signedOut',
  );
  const [user, setUser] = useState<RhythmUser | null>(restoreWebTestAccount ? null : e2eUser);
  const [error, setError] = useState<RhythmAccountError>();
  const [isRestoring, setIsRestoring] = useState(!e2eMode || restoreWebTestAccount);
  const operationRef = useRef(0);
  const [client] = useState<RhythmCloudClient>(() => buildCloudClient());

  // Stable store instance — created once per provider mount
  const [store] = useState<RhythmSessionStore>(
    () => new RhythmSessionStore({ client }),
  );

  const applyResult = useCallback((result: RhythmSessionResult) => {
    setState(result.state);
    setUser(result.user);
    setError(result.error);
  }, []);

  // Hydrate on mount
  useEffect(() => {
    if (e2eMode) {
      if (restoreWebTestAccount) {
        setState(e2eUser ? 'signedIn' : 'signedOut');
        setUser(e2eUser);
        setIsRestoring(false);
      }
      return;
    }
    let cancelled = false;
    const operation = ++operationRef.current;

    store.restore().then((result) => {
      if (!cancelled && operation === operationRef.current) applyResult(result);
    }).catch((cause) => {
      if (!cancelled && operation === operationRef.current) {
        setState('error');
        setError(classifyRhythmAccountError(cause));
      }
    }).finally(() => {
      if (!cancelled && operation === operationRef.current) setIsRestoring(false);
    });

    return () => {
      cancelled = true;
      operationRef.current += 1;
      store.cancelPending();
    };
  }, [applyResult, e2eMode, e2eUser, restoreWebTestAccount, store]);

  const signIn = useCallback(async (): Promise<void> => {
    const operation = ++operationRef.current;
    const previous = { state, user, error };
    setState('signingIn');
    setError(undefined);
    try {
      const oauthParams = await startHostedMobileOAuth();
      if (operation !== operationRef.current) return;
      const result = await store.signIn(oauthParams);
      if (operation === operationRef.current) applyResult(result);
    } catch (cause) {
      if (operation === operationRef.current) {
        if (cause instanceof HostedMobileOAuthError && cause.cancelled) {
          setState(previous.state);
          setUser(previous.user);
          setError({
            kind: 'authentication',
            message: cause.message,
            retryable: true,
          });
          return;
        }
        const accountError = cause && typeof cause === 'object' && 'accountError' in cause
          ? (cause as { accountError: RhythmAccountError }).accountError
          : classifyRhythmAccountError(cause);
        setState(accountError.kind === 'offline' ? 'offline' : 'error');
        setError(accountError);
      }
      throw cause;
    }
  }, [applyResult, error, state, store, user]);

  const cancelSignIn = useCallback(() => {
    operationRef.current += 1;
    store.cancelPending();
    setState('signedOut');
    setError(undefined);
  }, [store]);

  const signOut = useCallback(async (): Promise<void> => {
    const operation = ++operationRef.current;
    const result = await store.signOut();
    if (operation === operationRef.current) applyResult(result);
  }, [applyResult, store]);

  const refresh = useCallback(async (): Promise<void> => {
    const operation = ++operationRef.current;
    setState('refreshing');
    setError(undefined);
    const result = await store.refresh();
    if (operation === operationRef.current) applyResult(result);
  }, [applyResult, store]);

  return (
    <RhythmAccountContext.Provider
      value={{ state, user, client, error, isRestoring, signIn, cancelSignIn, signOut, refresh }}>
      {children}
    </RhythmAccountContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * Access the Rhythm Cloud account session.
 *
 * Throws if used outside of a <RhythmAccountProvider>.
 */
export function useRhythmAccount(): RhythmAccountContextValue {
  const ctx = useContext(RhythmAccountContext);
  if (!ctx) {
    throw new Error('useRhythmAccount must be used within a RhythmAccountProvider');
  }
  return ctx;
}
