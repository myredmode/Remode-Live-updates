// In-memory session token store for Admin and OTP-verified Customer sessions.
// Tokens are kept strictly in JavaScript memory (never written to localStorage or sessionStorage)
// and paired with server-managed HttpOnly refresh cookies for reload and restart persistence.

export type AdminSessionExpiredReason =
  | 'inactivity'
  | 'absolute_expired'
  | 'token_invalidated'
  | 'revoked_other_device'
  | 'account_disabled';

export interface AdminSessionMeta {
  sessionId: string;
  keepSignedIn: boolean;
  accessTokenExpiresAt: number;
  inactivityTimeoutMs: number;
  inactivityExpiresAt: number;
  absoluteExpiresAt: number;
  lastActivityAt: number;
  warningWindowMs?: number;
}

export interface AdminSessionCheckResult {
  status: 'authenticated' | 'unauthorized' | 'network_error';
  token?: string;
  session?: AdminSessionMeta;
  user?: any;
  reason?: AdminSessionExpiredReason;
  message?: string;
}

export interface RememberedUsernamePreference {
  username: string;
  saved: boolean;
}

export type AdminAuthBroadcastEvent =
  | { type: 'session_refreshed'; session?: AdminSessionMeta; lastActivityAt?: number }
  | { type: 'activity'; timestamp: number }
  | { type: 'logout'; reason?: AdminSessionExpiredReason | 'manual' }
  | { type: 'remember_username'; preference: RememberedUsernamePreference };

const REMEMBERED_USERNAME_KEY = 'redmode_admin_remembered_username';
const KEEP_SIGNED_IN_PREF_KEY = 'redmode_admin_keep_signed_in_pref';
const LEGACY_CREDENTIALS_KEY = 'redmode_admin_credentials';
const AUTH_CHANNEL_NAME = 'redmode_admin_auth_channel';

let inMemoryAdminToken = '';
let inMemoryCustomerToken = '';
let inFlightRefreshPromise: Promise<AdminSessionCheckResult> | null = null;
let lastSuccessfulRefreshAt = 0;

// Safe browser storage wrappers (handle private mode / restricted iframe SecurityError gracefully)
export function safeLocalGet(key: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeLocalSet(key: string, value: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeLocalRemove(key: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(key);
  } catch {}
}

export function safeSessionGet(key: string): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSessionSet(key: string, value: string): boolean {
  try {
    if (typeof sessionStorage === 'undefined') return false;
    sessionStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeSessionRemove(key: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(key);
  } catch {}
}

// Clean up any legacy tokens previously saved in browser storage
function purgeLegacyStorageTokens(): void {
  safeSessionRemove('redmode_admin_token');
  safeSessionRemove('redmode_customer_token');
  safeLocalRemove('redmode_admin_token');
  safeLocalRemove('redmode_customer_token');
}

purgeLegacyStorageTokens();

// Device-specific "Keep me signed in" checkbox preference (non-secret UI preference, defaults to true)
export function readKeepSignedInPreference(): boolean {
  const raw = safeLocalGet(KEEP_SIGNED_IN_PREF_KEY);
  if (raw === 'false') return false;
  return true;
}

export function writeKeepSignedInPreference(keepSignedIn: boolean): boolean {
  safeLocalSet(KEEP_SIGNED_IN_PREF_KEY, keepSignedIn ? 'true' : 'false');
  return keepSignedIn;
}

// Device-specific "Remember username on this device" preference (strictly username only — never password or tokens)
export function readRememberedAdminUsername(): RememberedUsernamePreference {
  const current = safeLocalGet(REMEMBERED_USERNAME_KEY);
  if (current) {
    try {
      const parsed = JSON.parse(current);
      const username = typeof parsed?.username === 'string' ? parsed.username.trim() : '';
      const saved = Boolean(parsed?.saved);
      if (saved) {
        return { username, saved: true };
      }
    } catch {}
  }

  // Migrate cleanly from legacy key while stripping any legacy password field
  const legacy = safeLocalGet(LEGACY_CREDENTIALS_KEY);
  if (legacy) {
    try {
      const parsed = JSON.parse(legacy);
      const username = typeof parsed?.username === 'string' ? parsed.username.trim() : '';
      const saved = Boolean(parsed?.saved && username);
      safeLocalRemove(LEGACY_CREDENTIALS_KEY);
      if (saved) {
        safeLocalSet(REMEMBERED_USERNAME_KEY, JSON.stringify({ username, saved: true }));
        return { username, saved: true };
      }
    } catch {
      safeLocalRemove(LEGACY_CREDENTIALS_KEY);
    }
  }

  return { username: '', saved: false };
}

export function writeRememberedAdminUsername(
  username: string,
  remember: boolean
): RememberedUsernamePreference {
  safeLocalRemove(LEGACY_CREDENTIALS_KEY);
  const cleanUsername = String(username || '').trim();
  if (remember) {
    const pref: RememberedUsernamePreference = { username: cleanUsername, saved: true };
    safeLocalSet(REMEMBERED_USERNAME_KEY, JSON.stringify(pref));
    broadcastAdminAuthEvent({ type: 'remember_username', preference: pref });
    return pref;
  }
  safeLocalRemove(REMEMBERED_USERNAME_KEY);
  const cleared: RememberedUsernamePreference = { username: '', saved: false };
  broadcastAdminAuthEvent({ type: 'remember_username', preference: cleared });
  return cleared;
}

export function getAdminSessionToken(): string {
  return inMemoryAdminToken;
}

export function setAdminSessionToken(token: string): void {
  inMemoryAdminToken = String(token || '').trim();
  purgeLegacyStorageTokens();
}

export function clearAdminSessionToken(): void {
  inMemoryAdminToken = '';
  purgeLegacyStorageTokens();
}

export function getAdminAuthHeaders(includeJsonContentType = true): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'RedMode-Client',
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (inMemoryAdminToken) {
    headers.Authorization = `Bearer ${inMemoryAdminToken}`;
  }
  return headers;
}

export function getCustomerSessionToken(): string {
  return inMemoryCustomerToken;
}

export function setCustomerSessionToken(token: string): void {
  inMemoryCustomerToken = String(token || '').trim();
}

export function clearCustomerSessionToken(): void {
  inMemoryCustomerToken = '';
}

export function getCustomerAuthHeaders(includeJsonContentType = true): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'RedMode-Client',
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (inMemoryCustomerToken) {
    headers.Authorization = `Bearer ${inMemoryCustomerToken}`;
  }
  return headers;
}

// Cross-tab BroadcastChannel for clean multi-tab coordination (no false logouts)
export function broadcastAdminAuthEvent(event: AdminAuthBroadcastEvent): void {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(AUTH_CHANNEL_NAME);
      ch.postMessage(event);
      ch.close();
    }
  } catch {}
}

export function subscribeAdminAuthChannel(
  handler: (event: AdminAuthBroadcastEvent) => void
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  try {
    const ch = new BroadcastChannel(AUTH_CHANNEL_NAME);
    const onMessage = (e: MessageEvent<AdminAuthBroadcastEvent>) => {
      if (e?.data && typeof e.data === 'object' && e.data.type) {
        handler(e.data);
      }
    };
    ch.addEventListener('message', onMessage);
    return () => {
      ch.removeEventListener('message', onMessage);
      ch.close();
    };
  } catch {
    return () => {};
  }
}

function normalizeExpiredReason(raw?: string): AdminSessionExpiredReason {
  switch (raw) {
    case 'inactivity':
    case 'absolute_expired':
    case 'revoked_other_device':
    case 'account_disabled':
    case 'token_invalidated':
      return raw;
    default:
      return 'token_invalidated';
  }
}

/**
 * Single-flight Admin Refresh Session call:
 * Exchanges the HttpOnly refresh cookie for a fresh short-lived access token
 * (and rotates the refresh token server-side with multi-tab grace protection).
 * Distinguishes genuine 401/403 session expiration from transient network/5xx errors.
 */
export async function refreshAdminSession(options?: {
  active?: boolean;
  timeoutMs?: number;
}): Promise<AdminSessionCheckResult> {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  const run = async (): Promise<AdminSessionCheckResult> => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), options?.timeoutMs ?? 12000)
      : null;

    try {
      const res = await fetch('/api/admin/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'RedMode-Client',
        },
        credentials: 'include',
        body: JSON.stringify({ active: options?.active !== false }),
        signal: controller?.signal,
      });

      if (res.status === 401 || res.status === 403) {
        const data = await res.json().catch(() => null);
        clearAdminSessionToken();
        return {
          status: 'unauthorized',
          reason: normalizeExpiredReason(data?.reason),
          message: data?.message || 'Admin session expired or invalid.',
        };
      }

      if (!res.ok) {
        // 5xx or temporary proxy error: do NOT invalidate a valid session
        return {
          status: 'network_error',
          message: `Temporary server error (${res.status}).`,
        };
      }

      const data = await res.json().catch(() => null);
      if (data?.authenticated && data?.token) {
        setAdminSessionToken(String(data.token));
        lastSuccessfulRefreshAt = Date.now();
        if (data.session) {
          broadcastAdminAuthEvent({
            type: 'session_refreshed',
            session: data.session,
            lastActivityAt: data.session.lastActivityAt,
          });
        }
        return {
          status: 'authenticated',
          token: String(data.token),
          session: data.session,
          user: data.user,
        };
      }

      return {
        status: 'network_error',
        message: 'Unexpected response while refreshing session.',
      };
    } catch {
      return {
        status: 'network_error',
        message: 'Temporary network interruption while contacting server.',
      };
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      inFlightRefreshPromise = null;
    }
  };

  inFlightRefreshPromise = run();
  return inFlightRefreshPromise;
}

/**
 * Passive session verification (GET /api/admin/verify-session).
 * Does NOT reset server inactivity timer and NEVER treats temporary 5xx/network errors as logout.
 */
export async function verifyAdminSession(timeoutMs = 12000): Promise<AdminSessionCheckResult> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const res = await fetch('/api/admin/verify-session', {
      method: 'GET',
      headers: getAdminAuthHeaders(false),
      credentials: 'include',
      signal: controller?.signal,
    });

    if (res.status === 401 || res.status === 403) {
      const data = await res.json().catch(() => null);
      clearAdminSessionToken();
      return {
        status: 'unauthorized',
        reason: normalizeExpiredReason(data?.reason),
        message: data?.message || 'Admin session expired or invalid.',
      };
    }

    if (!res.ok) {
      return {
        status: 'network_error',
        message: `Temporary server error (${res.status}).`,
      };
    }

    const data = await res.json().catch(() => null);
    if (data?.authenticated && data?.user) {
      if (data.token) {
        setAdminSessionToken(String(data.token));
      }
      return {
        status: 'authenticated',
        token: data.token ? String(data.token) : getAdminSessionToken(),
        session: data.session,
        user: data.user,
      };
    }

    return {
      status: 'network_error',
      message: 'Unexpected session verification response.',
    };
  } catch {
    return {
      status: 'network_error',
      message: 'Unable to reach server temporarily.',
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export function getLastSuccessfulRefreshAt(): number {
  return lastSuccessfulRefreshAt;
}

/**
 * Authenticated admin fetch wrapper:
 * Automatically includes credentials + Bearer access token, and on 401 attempts ONE
 * single-flight refresh via HttpOnly refresh cookie before retrying the request.
 */
export async function adminFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const isJsonBody = typeof init.body === 'string';
  const mergedHeaders: Record<string, string> = {
    ...getAdminAuthHeaders(isJsonBody),
    ...((init.headers as Record<string, string>) || {}),
  };

  let res = await fetch(input, {
    ...init,
    credentials: 'include',
    headers: mergedHeaders,
  });

  if (res.status === 401) {
    const refreshed = await refreshAdminSession({ active: true });
    if (refreshed.status === 'authenticated') {
      const retryHeaders: Record<string, string> = {
        ...getAdminAuthHeaders(isJsonBody),
        ...((init.headers as Record<string, string>) || {}),
      };
      if (refreshed.token) {
        retryHeaders.Authorization = `Bearer ${refreshed.token}`;
      }
      res = await fetch(input, {
        ...init,
        credentials: 'include',
        headers: retryHeaders,
      });
    }
  }

  return res;
}
