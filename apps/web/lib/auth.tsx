'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import {
  apiGet,
  apiPost,
  refreshOnce,
  setAccessToken,
  setAuthLostHandler,
  setProfileHandler,
  getAccessToken,
} from './api';

export interface SessionUser {
  id: string;
  username: string;
  roleKey: string;
  /** OWNER or ADMIN, else null. */
  systemRole?: 'OWNER' | 'ADMIN' | null;
  employeeId: string | null;
  fullName: string;
  outletIds: string[];
  scope: 'ALL_OUTLETS' | 'OWN_OUTLET';
  /**
   * The keys this account can use, resolved by the server from its positions,
   * overrides and outlet access. Navigation only; the API checks every request.
   */
  permissions: Record<string, 'A' | 'O' | 'S'>;
}

/** "Owner", "Admin", or empty: positions are not shown to the account itself. */
export function accountLabel(user: SessionUser): string {
  if (user.systemRole === 'OWNER') return 'Owner';
  if (user.systemRole === 'ADMIN') return 'Admin';
  return '';
}

/**
 * Where a signed-in person starts. An employee whose role has no dashboard (a
 * cook, for example) starts on their own attendance page instead of a screen that
 * would tell them "Not allowed". A shared dashboard account has no employee record,
 * so it is unaffected and lands where it always did.
 */
export function homePath(user: SessionUser): string {
  const hasDashboard = Object.hasOwn(user.permissions, 'analytics.dashboard.read');
  return user.employeeId && !hasDashboard ? '/attendance' : '/dashboard';
}

interface SessionValue {
  user: SessionUser | null;
  loading: boolean;
  mustReset: boolean;
  login(identifier: string, password: string): Promise<void>;
  logout(): Promise<void>;
  changePassword(currentPassword: string, newPassword: string): Promise<void>;
}

interface TokenResponse {
  accessToken: string;
  expiresIn: number;
  mustReset: boolean;
  user?: SessionUser;
}

interface AccessClaims {
  sub: string;
  roleKey: string;
  employeeId: string | null;
  outletIds: string[];
  scope: 'ALL_OUTLETS' | 'OWN_OUTLET';
  mustReset: boolean;
}

// Display names only. The access token stays in memory so an XSS payload has
// nothing to read; a name and a username are already on every screen.
const NAME_CACHE = 'bm.profile';

function readClaims(token: string): AccessClaims | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const c = JSON.parse(json) as Partial<AccessClaims>;
    if (typeof c.sub !== 'string' || typeof c.roleKey !== 'string') return null;
    return {
      sub: c.sub,
      roleKey: c.roleKey,
      employeeId: c.employeeId ?? null,
      outletIds: c.outletIds ?? [],
      scope: c.scope === 'ALL_OUTLETS' ? 'ALL_OUTLETS' : 'OWN_OUTLET',
      mustReset: c.mustReset === true,
    };
  } catch {
    return null;
  }
}

function cacheNames(user: SessionUser): void {
  try {
    sessionStorage.setItem(
      NAME_CACHE,
      JSON.stringify({ id: user.id, username: user.username, fullName: user.fullName }),
    );
  } catch {
    // Private mode with storage disabled. The name falls back, nothing breaks.
  }
}

function cachedNames(id: string): { username: string; fullName: string } | null {
  try {
    const raw = sessionStorage.getItem(NAME_CACHE);
    if (!raw) return null;
    const v = JSON.parse(raw) as { id?: string; username?: string; fullName?: string };
    if (v.id !== id || !v.username) return null;
    return { username: v.username, fullName: v.fullName ?? v.username };
  } catch {
    return null;
  }
}

/**
 * A first, permission-less session from the token, so the shell can render at
 * once. Permissions are never derived in the browser: they come from /auth/me
 * right after, which the server resolves from positions, overrides and outlet
 * access.
 */
function userFromToken(token: string): SessionUser | null {
  const c = readClaims(token);
  if (!c) return null;
  const names = cachedNames(c.sub);
  return {
    id: c.sub,
    username: names?.username ?? '',
    roleKey: c.roleKey,
    employeeId: c.employeeId,
    fullName: names?.fullName ?? names?.username ?? 'Signed in',
    outletIds: c.outletIds,
    scope: c.scope,
    permissions: {},
  };
}

/** The server-resolved profile. Null when it cannot be read; the token session stays. */
async function loadProfile(): Promise<SessionUser | null> {
  try {
    return await apiGet<SessionUser>('/auth/me');
  } catch {
    return null;
  }
}

const SessionContext = createContext<SessionValue | null>(null);

export function AuthProvider(props: { children: ReactNode }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [user, setUser] = useState<SessionUser | null>(null);
  const [mustReset, setMustReset] = useState(false);
  const [loading, setLoading] = useState(true);
  const booted = useRef(false);
  // Set when a refresh response carried the profile, so boot can skip /auth/me.
  const refreshedProfile = useRef<SessionUser | null>(null);

  const clear = useCallback(() => {
    setAccessToken(null);
    setUser(null);
    setMustReset(false);
    queryClient.clear();
    try {
      sessionStorage.removeItem(NAME_CACHE);
    } catch {
      // Nothing to clean up when storage is unavailable.
    }
  }, [queryClient]);

  useEffect(() => {
    setAuthLostHandler(() => {
      clear();
      router.replace('/login?reason=expired');
    });
  }, [clear, router]);

  useEffect(() => {
    setProfileHandler((profile) => {
      const next = profile as SessionUser;
      refreshedProfile.current = next;
      cacheNames(next);
      setUser(next);
    });
  }, []);

  useEffect(() => {
    // Strict mode mounts twice in development; a second boot refresh would
    // rotate the token for no reason.
    if (booted.current) return;
    booted.current = true;
    void (async () => {
      const ok = await refreshOnce();
      const token = getAccessToken();
      if (ok && token) {
        setMustReset(readClaims(token)?.mustReset ?? false);
        // The refresh response normally carries the profile (handler above).
        // Only an older API without it costs the extra /auth/me round trip.
        if (!refreshedProfile.current) {
          const profile = await loadProfile();
          if (profile) cacheNames(profile);
          setUser(profile ?? userFromToken(token));
        }
      }
      setLoading(false);
    })();
  }, []);

  const login = useCallback(async (identifier: string, password: string) => {
    const res = await apiPost<TokenResponse>('/auth/login', { identifier, password });
    setAccessToken(res.accessToken);
    const next = res.user ?? userFromToken(res.accessToken);
    if (next) {
      cacheNames(next);
      setUser(next);
    }
    setMustReset(res.mustReset);
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiPost<void>('/auth/logout');
    } finally {
      clear();
      router.replace('/login');
    }
  }, [clear, router]);

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    const res = await apiPost<TokenResponse>('/auth/change-password', {
      currentPassword,
      newPassword,
    });
    setAccessToken(res.accessToken);
    setMustReset(res.mustReset);
    const profile = await loadProfile();
    if (profile) setUser(profile);
  }, []);

  const value = useMemo<SessionValue>(
    () => ({ user, loading, mustReset, login, logout, changePassword }),
    [user, loading, mustReset, login, logout, changePassword],
  );

  return <SessionContext.Provider value={value}>{props.children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside AuthProvider');
  return ctx;
}

/**
 * Hides controls the user cannot use. This is a courtesy, not security: the
 * API checks the same key on every request and logs the attempt.
 */
export function useCan(): (key: string) => boolean {
  const { user } = useSession();
  return useCallback((key: string) => (user ? Object.hasOwn(user.permissions, key) : false), [user]);
}
