import type { AuthLoginResponse, AuthUser } from './auth';

// Server-owned user fields the shell reads. A restored desktop session carries the user as it was at
// sign-in, so these (artifactTabIds above all) must come from the server's current record.
const SERVER_FIELDS = ['name', 'email', 'role', 'isFacilitiesManager', 'photoUrl', 'emailNotificationsEnabled', 'artifactTabIds'] as const;

/**
 * The signed-in user as the server knows it now, via the same authenticated GET /auth/me. Any failure
 * (offline, timeout, non-2xx, malformed body, different identity) keeps the cached user: refreshing
 * must never sign anyone out or block the app from rendering.
 */
export async function refreshSessionUser(
  login: AuthLoginResponse,
  productionApiBase: string | undefined,
  fetcher: typeof fetch = fetch,
  timeoutMs = 3_000,
): Promise<AuthUser> {
  if (!productionApiBase) return login.user;
  try {
    const response = await fetcher(`${productionApiBase.replace(/\/$/, '')}/auth/me`, {
      headers: { authorization: `Bearer ${login.sessionToken}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return login.user;
    const fresh = ((await response.json()) as { user?: Partial<AuthUser> } | null)?.user;
    if (!fresh || fresh.id !== login.user.id) return login.user;
    const user: AuthUser = { ...login.user };
    for (const key of SERVER_FIELDS) if (fresh[key] !== undefined) (user as unknown as Record<string, unknown>)[key] = fresh[key];
    if (!Array.isArray(user.artifactTabIds) || user.artifactTabIds.some((id) => typeof id !== 'string')) user.artifactTabIds = login.user.artifactTabIds;
    return user;
  } catch {
    return login.user;
  }
}
